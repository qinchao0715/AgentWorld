#!/usr/bin/env bash
# 从模板克隆任务 VM：qcow2 overlay 秒级创建 + 独立 MAC/hostname/machine-id/静态 IP
# 用法: clone-vm.sh <名称> [IP] [内存MiB] [--force]
#   --force  接管同名残留（域/覆盖盘/种子/IP 占位），用于上次失败后的重跑
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

require_root

FORCE=0
POS=()
for a in "$@"; do
  case "$a" in
    --force) FORCE=1 ;;
    -*) die "未知参数 $a（可用: --force）" ;;
    *) POS+=("$a") ;;
  esac
done
[ "${#POS[@]}" -ge 1 ] || die "用法: clone-vm.sh <名称> [IP] [内存MiB] [--force]"
NAME=${POS[0]}
IP=${POS[1]:-}
MEM=${POS[2]:-2048}

[[ "$NAME" =~ ^[a-z0-9][a-z0-9-]{0,30}$ ]] || die "名称只允许小写字母/数字/连字符"
[[ "$MEM" =~ ^[0-9]+$ ]] || die "内存必须是数字（MiB）"
[ "$MEM" -ge 512 ] || die "内存至少 512 MiB"
[ -f "$GOLDEN" ] || die "模板盘不存在，请先执行 make-golden.sh"
[ -f "$SSH_KEY" ] || die "找不到 SSH 私钥 $SSH_KEY"
[ -f "$SSH_KEY.pub" ] || die "找不到 SSH 公钥 $SSH_KEY.pub"
check_dhcp_pool || log "继续执行，但静态 IP 段可能被 DHCP 租出（建议先收缩 DHCP 池）"

mkdir -p "$IMGDIR/alloc"
DISK=$IMGDIR/aw-task-$NAME.qcow2
SEED=$IMGDIR/aw-seed-$NAME.iso

SUCCESS=0
MANAGED=0
LOCKED=0
TMPSEED=""
TMPXML=""
cleanup() {
  local rc=$?
  [ -n "$TMPSEED" ] && rm -rf "$TMPSEED"
  [ -n "$TMPXML" ] && rm -f "$TMPXML"
  if [ "$LOCKED" = 1 ]; then flock -u 9 2>/dev/null || true; exec 9>&- 2>/dev/null || true; fi
  # 只回收「本次已接管」的资源：重名/参数校验这类早退不能碰别人已有的克隆
  if [ "$SUCCESS" != 1 ] && [ "$MANAGED" = 1 ]; then
    log "失败清理：回收 $NAME 的域/覆盖盘/种子/IP 占位"
    virsh destroy "$NAME" >/dev/null 2>&1 || true
    domain_exists "$NAME" && { virsh undefine "$NAME" --nvram >/dev/null 2>&1 || virsh undefine "$NAME" >/dev/null 2>&1 || true; }
    rm -f "$DISK" "$SEED"
    [ -n "$IP" ] && release_ip "$IP"
  fi
  true
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# 选 IP → 建盘 → define 必须在锁内完成，避免并发克隆撞 IP/MAC/名称
exec 9>"$IMGDIR/clone.lock"
flock -w 600 9 || die "等待克隆锁超时（$IMGDIR/clone.lock）"
LOCKED=1

if [ "$FORCE" = 1 ]; then
  if domain_exists "$NAME"; then
    log "--force：清理已存在的域 $NAME"
    virsh destroy "$NAME" >/dev/null 2>&1 || true
    virsh undefine "$NAME" --nvram >/dev/null 2>&1 || virsh undefine "$NAME" >/dev/null 2>&1 || true
  fi
  rm -f "$DISK" "$SEED"
  grep -l " $NAME\$" "$IMGDIR"/alloc/* >/dev/null 2>&1 && rm -f $(grep -l " $NAME\$" "$IMGDIR"/alloc/*)
else
  domain_exists "$NAME" && die "域 $NAME 已存在（可加 --force 接管）"
  [ -f "$DISK" ] && die "$DISK 已存在（可加 --force 接管）"
  [ -f "$SEED" ] && die "$SEED 已存在（可加 --force 接管）"
fi
MANAGED=1

if [ -z "$IP" ]; then
  IP=$(pick_ip) || die "192.168.122.$STATIC_START-$STATIC_END 无空闲地址"
else
  [[ "$IP" =~ ^192\.168\.122\.([0-9]{1,3})$ ]] || die "IP 必须是 192.168.122.x"
  oct=${BASH_REMATCH[1]}
  [ "$oct" -ge "$STATIC_START" ] && [ "$oct" -le "$STATIC_END" ] || die "指定 IP 必须落在静态段 .$STATIC_START-.$STATIC_END"
  ip_in_use "$IP" && die "$IP 已被占用（占位文件/租约/域地址/ICMP 任一命中）"
fi
reserve_ip "$IP" "$NAME"
MAC=$(pick_mac "$NAME") || die "无法为 $NAME 派生不冲突的 MAC"
log "分配结果：$NAME → IP=$IP MAC=$MAC"

log "创建覆盖盘 $DISK（backing=模板，秒级）"
qemu-img create -f qcow2 -F qcow2 -b "$GOLDEN" "$DISK" >/dev/null
chown libvirt-qemu:kvm "$DISK"
chmod 660 "$DISK"

TMPSEED=$(mktemp -d)
PUBKEY=$(cat "$SSH_KEY.pub")

# 默认只放公钥、禁口令登录；确需口令时用 AW_CLONE_PASSWORD=1 显式开启并随机生成
PWAUTH=false
LOCKPW=true
PWLINE=""
if [ "${AW_CLONE_PASSWORD:-0}" = "1" ]; then
  PW=$(openssl rand -base64 24 | tr -dc 'A-Za-z0-9' | cut -c1-20)
  PWAUTH=true
  LOCKPW=false
  PWLINE="    plain_text_passwd: \"$PW\""
  log "已生成随机口令（仅本次打印，请立即取用）：agent/$PW"
fi

cat > "$TMPSEED/meta-data" <<EOF
instance-id: aw-task-$NAME-$(date +%s)
local-hostname: aw-$NAME
EOF
cat > "$TMPSEED/user-data" <<EOF
#cloud-config
preserve_hostname: false
hostname: aw-$NAME
manage_etc_hosts: true
ssh_pwauth: $PWAUTH
disable_root: true
users:
  - name: agent
    sudo: ALL=(ALL) NOPASSWD:ALL
    shell: /bin/bash
    lock_passwd: $LOCKPW
$PWLINE
    groups: [adm, sudo]
    ssh_authorized_keys:
      - $PUBKEY
runcmd:
  - [ bash, -c, "rm -f /etc/machine-id && systemd-machine-id-setup" ]
  - [ bash, -c, "netplan apply" ]
  - [ bash, -c, "rm -f /etc/ssh/ssh_host_* && ssh-keygen -A && systemctl restart ssh" ]
EOF
cat > "$TMPSEED/network-config" <<EOF
version: 2
ethernets:
  enp1s0:
    dhcp4: false
    addresses: [$IP/24]
    routes:
      - to: default
        via: 192.168.122.1
    nameservers:
      addresses: [192.168.122.1, 223.5.5.5]
EOF
cloud-localds --network-config="$TMPSEED/network-config" "$SEED" "$TMPSEED/user-data" "$TMPSEED/meta-data" >/dev/null
chown libvirt-qemu:kvm "$SEED"
chmod 660 "$SEED"

MEM_KIB=$((MEM * 1024))
VCPUS=${AW_CLONE_VCPUS:-2}
TMPXML=$(mktemp)
sed -e "s|@NAME@|$NAME|g" \
    -e "s|@MEM@|$MEM_KIB|g" \
    -e "s|@VCPUS@|$VCPUS|g" \
    -e "s|@DISK@|$DISK|g" \
    -e "s|@SEED@|$SEED|g" \
    -e "s|@MAC@|$MAC|g" \
    "$TPL_DIR/domain-template.xml" > "$TMPXML"

log "定义并启动域 $NAME（MAC=$MAC IP=$IP MEM=${MEM}MiB）"
virsh define "$TMPXML" >/dev/null
rm -f "$TMPXML"; TMPXML=""
virsh start "$NAME" >/dev/null

# 分配已落盘（域已定义、盘已建），锁可以放了，后面的等 SSH 不占锁
flock -u 9; exec 9>&-; LOCKED=0

if wait_ssh "$IP" 420; then
  log "SSH 已通，等 cloud-init 收尾"
  ssh_retry "$IP" 'timeout 120 cloud-init status --wait >/dev/null 2>&1 || true' >/dev/null || log "cloud-init 等待超时（继续）"
  # 身份已应用，把种子 ISO 卸下，避免带口令/公钥的种子长期挂在运行中的 guest 上
  virsh change-media "$NAME" sda --eject --live --config >/dev/null 2>&1 || log "seed 卸载失败（可忽略，销毁时一并删除）"
  log "hostname=$(ssh_retry "$IP" hostname || echo '?') machine-id=$(ssh_retry "$IP" cut -c1-8 /etc/machine-id || echo '?')"
  log "ip=$(ssh_retry "$IP" ip -4 -o addr show enp1s0 || echo '?')"
else
  die "克隆 $NAME 启动失败（IP $IP 不可达）；现场已自动回收，确认原因后可加 --force 重跑"
fi

SUCCESS=1
printf 'CLONE_OK name=%s ip=%s mac=%s vnc=%s disk=%s\n' "$NAME" "$IP" "$MAC" "$(virsh vncdisplay "$NAME" 2>/dev/null)" "$DISK"
