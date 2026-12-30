#!/usr/bin/env bash
# AgentWorld VM 模板链路公共定义
set -euo pipefail

IMGDIR=/var/lib/libvirt/images/agentworld
GOLDEN=$IMGDIR/aw-golden.qcow2
MAIN_DOMAIN=agentworld-guest
MAIN_IP=192.168.122.50
NET=default
GUEST_USER=agent
TPL_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)

# sudo 下 HOME 会变成 /root，这里按真实调用者解析 ssh key
RUN_USER=${SUDO_USER:-$(id -un)}
if [ "$RUN_USER" = "root" ]; then
  RUN_HOME=/root
else
  RUN_HOME=$(getent passwd "$RUN_USER" | cut -d: -f6)
fi
SSH_KEY=${AW_SSH_KEY:-$RUN_HOME/.ssh/id_ed25519_aw}
SSH_OPTS=(-o BatchMode=yes -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o ConnectTimeout=4 -o ServerAliveInterval=15 -o ServerAliveCountMax=4 -o LogLevel=ERROR)

log() { printf '[%s] %s\n' "$(date +%H:%M:%S)" "$*" >&2; }
die() { log "ERROR: $*"; exit 1; }

require_root() {
  [ "$(id -u)" -eq 0 ] || die "需要 root 运行（sudo）"
  command -v virsh >/dev/null 2>&1 || die "找不到 virsh"
  virsh list >/dev/null 2>&1 || die "virsh 无法连接 libvirt（检查 LIBVIRT_DEFAULT_URI / libvirtd）"
}

domain_exists() { virsh dominfo "$1" >/dev/null 2>&1; }

# 打印域上唯一的磁盘路径（--details 中 device=disk 且 source 非空的条目）
# 多于一个或读不到时返回 1，供调用方做「是不是我们建的盘」断言
only_disk_of() {
  local name=$1 out
  out=$(virsh domblklist "$name" --details 2>/dev/null) || return 1
  printf '%s\n' "$out" | awk 'NR>2 && $2=="disk" && $4!="-" {print $4}'
}

# 镜像是否仍被 QEMU 占用：不带 -U 的 qemu-img info 拿不到锁就会失败
assert_unlocked() {
  local path=$1
  [ -f "$path" ] || return 0
  qemu-img info "$path" >/dev/null 2>&1 || return 1
  return 0
}

# 等域关机。返回：0=已关机 1=超时仍在运行 2=域不存在 3=状态查询失败
# 注意：查不到域**不能**当成已关机，否则会在 QEMU 仍在写盘时继续动镜像
wait_domain_off() {
  local name=$1 timeout=${2:-120} i=0 st
  while :; do
    if st=$(virsh domstate "$name" 2>&1 | head -1); then
      [ -z "$st" ] && { log "$name 状态为空，无法确认已关机"; return 3; }
      [ "$st" = "shut off" ] && return 0
    else
      if ! domain_exists "$name"; then
        log "域 $name 不存在，无法确认关机"
        return 2
      fi
      log "查询 $name 状态失败：$st"
      return 3
    fi
    i=$((i + 1))
    [ "$i" -gt "$timeout" ] && return 1
    sleep 1
  done
}

guest_agent_ok() {
  virsh qemu-agent-command "$1" '{"execute":"guest-ping"}' >/dev/null 2>&1
}

# 取域的 IPv4（优先 guest agent，其次租约，最后 ARP）；排除回环，取不到时输出空
domain_ip() {
  local d=$1 ip=""
  ip=$(virsh domifaddr "$d" --source agent 2>/dev/null | awk '/ipv4/{split($4,a,"/"); if (a[1] !~ /^127\./) print a[1]}' | head -1)
  [ -z "$ip" ] && ip=$(virsh domifaddr "$d" --source lease 2>/dev/null | awk '/ipv4/{split($4,a,"/"); if (a[1] !~ /^127\./) print a[1]}' | head -1)
  [ -z "$ip" ] && ip=$(virsh domifaddr "$d" 2>/dev/null | awk '/ipv4/{split($4,a,"/"); if (a[1] !~ /^127\./) print a[1]}' | head -1)
  printf '%s' "$ip"
}

# 优雅关机：优先 guest agent（guest 内 systemd 直接 poweroff，不会被 GUI 确认框卡住），
# 否则走 ACPI；返回值语义同 wait_domain_off
graceful_shutdown() {
  local name=$1 timeout=${2:-120} rc=0
  if guest_agent_ok "$name"; then
    log "$name 通过 guest agent 关机"
    virsh shutdown "$name" --mode agent >/dev/null 2>&1 || virsh shutdown "$name" >/dev/null 2>&1 || true
  else
    log "$name 无 guest agent，走 ACPI 关机"
    virsh shutdown "$name" >/dev/null 2>&1 || true
  fi
  wait_domain_off "$name" "$timeout" || rc=$?
  return "$rc"
}

wait_ssh() {
  local ip=$1 timeout=${2:-180} i=0
  while ! ssh -i "$SSH_KEY" "${SSH_OPTS[@]}" "$GUEST_USER@$ip" true >/dev/null 2>&1; do
    i=$((i + 1))
    [ "$i" -gt "$timeout" ] && return 1
    sleep 1
  done
  return 0
}

ssh_run() {
  local ip=$1
  shift
  ssh -i "$SSH_KEY" "${SSH_OPTS[@]}" "$GUEST_USER@$ip" "$@"
}

# sshd 重启/cloud-init 收尾期间会有瞬时连接重置：失败重试几次，避免误判
ssh_retry() {
  local ip=$1
  shift
  local i=0 out
  while :; do
    if out=$(ssh_run "$ip" "$@" 2>&1); then
      printf '%s\n' "$out"
      return 0
    fi
    i=$((i + 1))
    if [ "$i" -ge 6 ]; then
      printf '%s\n' "$out" >&2
      return 1
    fi
    sleep 3
  done
}

# ---- IP / MAC 分配 ----
# 约定：DHCP 池 .60-.99（default 网络），静态任务段 .101-.199，.50 是主 guest 的租约保留
STATIC_START=101
STATIC_END=199
DHCP_START=60
DHCP_END=99

all_domains() { virsh list --all --name 2>/dev/null | sed '/^$/d'; }

# 地址是否已被占用：占位文件、DHCP 租约、所有域的接口地址、ICMP 任一命中即算占用
# （关机中的 VM 不回 ICMP，所以不能只靠 ping）
ip_in_use() {
  local ip=$1 d
  [ -e "$IMGDIR/alloc/$ip" ] && return 0
  virsh net-dhcp-leases "$NET" 2>/dev/null | awk '{print $5}' | cut -d/ -f1 | grep -qx "$ip" && return 0
  for d in $(all_domains); do
    virsh domifaddr "$d" --source agent 2>/dev/null | grep -q " $ip/" && return 0
    virsh domifaddr "$d" 2>/dev/null | grep -q " $ip/" && return 0
  done
  ping -c1 -W1 "$ip" >/dev/null 2>&1 && return 0
  return 1
}

pick_ip() {
  local i ip
  for i in $(seq "$STATIC_START" "$STATIC_END"); do
    ip=192.168.122.$i
    if ! ip_in_use "$ip"; then
      echo "$ip"
      return 0
    fi
  done
  return 1
}

reserve_ip() { mkdir -p "$IMGDIR/alloc"; printf '%s\n' "$(date -Is) $2" > "$IMGDIR/alloc/$1"; }
release_ip() { rm -f "$IMGDIR/alloc/$1"; }

mac_in_use() {
  local mac=$1 d
  for d in $(all_domains); do
    virsh dumpxml --inactive "$d" 2>/dev/null | grep -qi "mac address='$mac'" && return 0
  done
  return 1
}

# 由名称派生 MAC（同名必得同 MAC，便于复算/幂等），冲突时加盐重试
pick_mac() {
  local name=$1 i=0 h mac
  while [ "$i" -lt 16 ]; do
    h=$(printf '%s' "$name:$i" | sha1sum | cut -c1-6)
    mac="52:54:00:${h:0:2}:${h:2:2}:${h:4:2}"
    if ! mac_in_use "$mac"; then
      echo "$mac"
      return 0
    fi
    i=$((i + 1))
  done
  return 1
}

# 检查 default 网络的 DHCP 池有没有盖住静态段；盖住就要求先收缩（否则静态 IP 可能被租出去）
check_dhcp_pool() {
  local range
  range=$(virsh net-dumpxml "$NET" 2>/dev/null | awk -F"'" '/<range start=/{print $2" "$4; exit}')
  [ -n "$range" ] || { log "警告：读不到 $NET 的 DHCP 池范围"; return 1; }
  local start end
  start=${range% *}; end=${range#* }
  local s=${start##*.} e=${end##*.}
  if [ "$e" -ge "$STATIC_START" ] && [ "$s" -le "$STATIC_END" ]; then
    log "警告：$NET 的 DHCP 池 $start-$end 与静态段 .$STATIC_START-.$STATIC_END 重叠"
    return 1
  fi
  return 0
}

