#!/usr/bin/env bash
# 模板/克隆链路自检：模板校验和、主 guest 在线、动态发现的克隆身份唯一/互相隔离
# 设计原则：不假设克隆名称与 IP（它们由 pick_ip 动态分配、用完即销毁），按磁盘特征发现
set -uo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
set +e

FAIL=0
ok()   { printf 'PASS  %s\n' "$*"; }
bad()  { printf 'FAIL  %s\n' "$*"; FAIL=1; }
skip() { printf 'SKIP  %s\n' "$*"; }

PROBE=""
cleanup() {
  [ -n "$PROBE" ] && [ -n "${PROBE_HOST:-}" ] && ssh_run "$PROBE_HOST" rm -f "$PROBE" >/dev/null 2>&1
}
trap cleanup EXIT

printf '== 主 guest ==\n'
if virsh domstate "$MAIN_DOMAIN" 2>/dev/null | grep -q running; then
  ok "域 $MAIN_DOMAIN running"
else
  bad "域 $MAIN_DOMAIN 非 running"
fi
MAIN_HOST=$(ssh_run "$MAIN_IP" hostname 2>/dev/null)
[ -n "$MAIN_HOST" ] && ok "主 guest SSH 可达（hostname=$MAIN_HOST）" || bad "主 guest SSH 不可达（$MAIN_IP）"

printf '\n== 模板盘 ==\n'
if [ -f "$GOLDEN" ]; then
  mode=$(stat -c %a "$GOLDEN")
  [ "$mode" = "444" ] && ok "模板盘只读 (mode=$mode)" || bad "模板盘 mode=$mode（期望 444）"
  if [ -f "$IMGDIR/aw-golden.sha256" ]; then
    expect=$(tr -d ' \n' < "$IMGDIR/aw-golden.sha256")
    actual=$(sha256sum "$GOLDEN" | awk '{print $1}')
    if [ "$expect" = "$actual" ]; then
      ok "模板 sha256 与基准一致（${actual:0:16}…）"
    else
      bad "模板 sha256 不一致：基准 ${expect:0:16}… 实际 ${actual:0:16}…"
    fi
  else
    bad "缺少校验和基准 $IMGDIR/aw-golden.sha256（应在 make-golden 时生成）"
  fi
  qemu-img info -U "$GOLDEN" >/dev/null 2>&1 && ok "模板可被 qemu-img 读取" || bad "模板不可读"
else
  bad "模板盘不存在 $GOLDEN"
fi

printf '\n== 克隆发现（按 aw-task-<name>.* 前缀判定，兼容快照 overlay）==\n'
CLONES=()
for d in $(all_domains); do
  [ "$d" = "$MAIN_DOMAIN" ] && continue
  src=$(only_disk_of "$d" 2>/dev/null)
  # 活动盘可能是裸覆盖盘，也可能是快照派生的 overlay（aw-task-<name>.<后缀>）
  case "$src" in
    "$IMGDIR/aw-task-$d".*) CLONES+=("$d") ;;
  esac
done
if [ "${#CLONES[@]}" -eq 0 ]; then
  skip "当前没有克隆域（模板与主 guest 检查已覆盖）；需要隔离验证时先 clone 两台"
else
  echo "发现 ${#CLONES[@]} 台克隆：${CLONES[*]}"

  declare -A SEEN_MID=()
  declare -A SEEN_IP=()
  CLONE_IPS=()
  for d in "${CLONES[@]}"; do
    st=$(virsh domstate "$d" 2>/dev/null | head -1)
    ip=$(domain_ip "$d")
    echo "--- $d  state=$st ip=${ip:-?}"
    if [ -z "$ip" ]; then
      bad "$d 取不到 IP（可能仍在引导）"
      continue
    fi
    [ "${SEEN_IP[$ip]:-}" ] && bad "IP 冲突：$d 与 ${SEEN_IP[$ip]} 都在用 $ip" || SEEN_IP[$ip]=$d
    CLONE_IPS+=("$d $ip")

    host=$(ssh_run "$ip" hostname 2>/dev/null)
    mid=$(ssh_run "$ip" cat /etc/machine-id 2>/dev/null)
    echo "    hostname=$host machine-id=${mid:0:8}"
    [ -n "$host" ] && ok "$d SSH 可达（$host）" || bad "$d SSH 不可达"
    [ "$host" = "aw-$d" ] && ok "$d hostname 正确" || bad "$d hostname=$host（期望 aw-$d）"
    if [ -n "$mid" ] && [ -n "${SEEN_MID[$mid]:-}" ]; then
      bad "machine-id 重复：$d 与 ${SEEN_MID[$mid]}"
    elif [ -n "$mid" ]; then
      SEEN_MID[$mid]=$d
    fi
  done
  [ "${#SEEN_MID[@]}" -eq "${#CLONES[@]}" ] && ok "machine-id 全部唯一（${#SEEN_MID[@]} 台）"

  printf '\n== 隔离 ==\n'
  if [ "${#CLONE_IPS[@]}" -lt 2 ]; then
    skip "克隆少于 2 台，无法做互不可见验证"
  else
    read -r A A_IP <<< "${CLONE_IPS[0]}"
    read -r B B_IP <<< "${CLONE_IPS[1]}"
    PROBE="/home/agent/aw-probe-$RANDOM-$RANDOM.txt"
    PROBE_HOST=$A_IP
    if ssh_run "$A_IP" "echo probe > $PROBE" >/dev/null 2>&1; then
      ok "$A 写入探针 $PROBE"
    else
      bad "$A 写探针失败"
    fi
    ssh_run "$B_IP" test -f "$PROBE" >/dev/null 2>&1 && bad "$B 看到了 $A 的文件" || ok "$B 看不到 $A 的文件"
    ssh_run "$MAIN_IP" test -f "$PROBE" >/dev/null 2>&1 && bad "主 guest 看到了克隆文件" || ok "主 guest 看不到克隆文件"
    ssh_run "$A_IP" rm -f "$PROBE" >/dev/null 2>&1
    ssh_run "$A_IP" test -f "$PROBE" >/dev/null 2>&1 && bad "探针未清理" || ok "$A 探针已清理"
    PROBE=""
  fi
fi

printf '\n== 磁盘占用 ==\n'
ls -lh "$IMGDIR" 2>/dev/null | sed 's/^/  /'

printf '\n'
if [ "$FAIL" -eq 0 ]; then echo 'SELFTEST: PASS'; else echo 'SELFTEST: FAIL'; fi
exit "$FAIL"
