#!/usr/bin/env bash
# 快照自动化（libvirt 的 disk-only 对 qcow2 文件盘是**外部快照**：每层新增一个 overlay）
# 用法: snapshot.sh <域> <create|list|revert|delete> [快照名] [--no-backup]
#   revert 默认先建 pre-revert-<时间戳> 快照再回滚；--no-backup 关闭
#   delete 只能从最新一层开始删（有子节点时 libvirt 拒绝）
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

[ $# -ge 2 ] || die "用法: snapshot.sh <域> <create|list|revert|delete> [快照名] [--no-backup]"
DOM=$1
OP=$2
SNAP=${3:-snap-$(date +%Y%m%d-%H%M%S)}
BACKUP=1
for a in "$@"; do [ "$a" = "--no-backup" ] && BACKUP=0; done
case "$SNAP" in --*) die "第三个参数必须是快照名";; esac

virsh dominfo "$DOM" >/dev/null 2>&1 || die "域 $DOM 不存在"

is_pflash() { virsh dumpxml --inactive "$DOM" 2>/dev/null | grep -q "type=.pflash"; }

snap_exists() { virsh snapshot-info "$DOM" "$1" >/dev/null 2>&1; }

# 回滚后等 SSH：回滚成功 ≠ 环境可用（实测离线回滚后约 50 秒才就绪）
# 克隆是静态 IP、不走 DHCP，刚启动时既没有租约也没有 agent 应答，必须轮询取地址
wait_after_revert() {
  local ip="" i=0
  while [ "$i" -lt 150 ]; do
    ip=$(domain_ip "$DOM")
    [ -n "$ip" ] && break
    i=$((i + 1))
    sleep 1
  done
  if [ -z "$ip" ]; then
    log "启动后 150s 仍取不到 $DOM 的 IP"
    return 1
  fi
  log "等 $DOM（$ip）SSH 就绪"
  wait_ssh "$ip" 180
}

case "$OP" in
  create)
    log "创建快照 $DOM/$SNAP"
    if is_pflash; then
      log "UEFI(pflash) 域：libvirt 不支持含内存快照，直接创建 disk-only（外部快照，新增一层 overlay）"
      virsh snapshot-create-as "$DOM" "$SNAP" "aw:disk-only:revert=offline" --disk-only --atomic >/dev/null
    elif virsh snapshot-create-as "$DOM" "$SNAP" "aw:memory" --atomic >/dev/null 2>&1; then
      log "已创建（含内存状态）"
    else
      log "含内存创建失败（非 pflash 域），退化为 disk-only"
      virsh snapshot-create-as "$DOM" "$SNAP" "aw:disk-only:revert=offline" --disk-only --atomic >/dev/null
    fi
    virsh snapshot-list "$DOM" | sed 's/^/  /'
    ;;

  list)
    virsh snapshot-list "$DOM"
    ;;

  revert)
    [ $# -ge 3 ] || die "revert 需要快照名"
    snap_exists "$SNAP" || die "快照 $SNAP 不存在（可用 snapshot.sh $DOM list 查看）"
    log "回滚 $DOM -> $SNAP"

    if [ "$BACKUP" = 1 ]; then
      bak=pre-revert-$(date +%Y%m%d-%H%M%S)
      log "先建安全快照 $bak（回滚后如需反悔可用；--no-backup 可关闭）"
      virsh snapshot-create-as "$DOM" "$bak" "aw:pre-revert" --disk-only --atomic >/dev/null \
        || log "警告：安全快照创建失败，继续回滚（本次不可反悔）"
    fi

    # disk-only 快照（本链路的常态）在运行态回滚会出现「返回成功但网络失联」，一律离线回滚
    st=$(virsh domstate "$DOM" 2>/dev/null | head -1)
    if [ "$st" != "shut off" ]; then
      log "离线回滚：优雅关机"
      rc=0
      graceful_shutdown "$DOM" 120 || rc=$?
      if [ "$rc" -eq 1 ]; then
        virsh destroy "$DOM" >/dev/null 2>&1 || true
        wait_domain_off "$DOM" 30 || die "关机失败，无法回滚"
      elif [ "$rc" -ne 0 ]; then
        die "无法确认 $DOM 已关机（rc=$rc），未回滚"
      fi
    fi

    if ! virsh snapshot-revert "$DOM" "$SNAP" >/dev/null; then
      log "回滚失败，把域重新启动回去"
      virsh start "$DOM" >/dev/null 2>&1 || true
      die "snapshot-revert $DOM/$SNAP 失败（域已尝试恢复启动）"
    fi
    virsh start "$DOM" >/dev/null 2>&1 || true
    log "已回滚并重新启动"

    if wait_after_revert; then
      log "回滚完成且 SSH 就绪"
    else
      die "已回滚但 SSH 未就绪（域状态：$(virsh domstate "$DOM" | head -1)）"
    fi
    ;;

  delete)
    [ $# -ge 3 ] || die "delete 需要快照名"
    snap_exists "$SNAP" || die "快照 $SNAP 不存在"
    virsh snapshot-delete "$DOM" "$SNAP" >/dev/null \
      || die "删除快照失败：外部快照有子节点时必须从最新的一层开始删（先 list 看 Parent/Children）"
    log "已删除快照 $DOM/$SNAP"
    ;;

  *)
    die "未知操作 $OP（create|list|revert|delete）"
    ;;
esac
