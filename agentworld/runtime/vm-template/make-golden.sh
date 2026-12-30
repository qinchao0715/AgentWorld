#!/usr/bin/env bash
# 把现有 aw-guest.qcow2 变成只读模板盘，并给主 guest 换成 overlay（同名，域定义不用改）
# 只执行一次；重复执行会因 aw-golden.qcow2 已存在而中止。
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

require_root
[ -f "$GOLDEN" ] && die "$GOLDEN 已存在，模板已制作；如需重建请先手工确认"
[ -f "$IMGDIR/aw-guest.qcow2" ] || die "缺少 $IMGDIR/aw-guest.qcow2"

# 失败回滚：mv 之后任何一步出错，都要把主 guest 的盘放回去，否则域定义指向不存在的文件
STAGE=pre
rollback() {
  local rc=$?
  [ "$rc" -eq 0 ] && return 0
  case "$STAGE" in
    moving|overlay)
      if [ -f "$GOLDEN" ]; then
        log "回滚：删除未完成的 overlay，并把模板盘改回 aw-guest.qcow2"
        rm -f "$IMGDIR/aw-guest.qcow2"
        mv "$GOLDEN" "$IMGDIR/aw-guest.qcow2"
        chown libvirt-qemu:kvm "$IMGDIR/aw-guest.qcow2"
        chmod 660 "$IMGDIR/aw-guest.qcow2"
      fi
      ;;
    started)
      log "警告：overlay 已创建且主 guest 已尝试启动，未自动回滚；请手工核对 $IMGDIR/aw-guest.qcow2"
      ;;
  esac
}

# 先确认域确实存在、且只以 aw-guest.qcow2 为唯一磁盘，否则后续 mv 动错盘不可恢复
domain_exists "$MAIN_DOMAIN" || die "域 $MAIN_DOMAIN 不存在（检查名称/LIBVIRT_DEFAULT_URI）"
mapfile -t DISKS < <(only_disk_of "$MAIN_DOMAIN" || true)
[ "${#DISKS[@]}" -eq 1 ] || die "$MAIN_DOMAIN 的磁盘数为 ${#DISKS[@]}（期望 1），拒绝继续：${DISKS[*]:-无}"
[ "${DISKS[0]}" = "$IMGDIR/aw-guest.qcow2" ] || die "$MAIN_DOMAIN 的磁盘是 ${DISKS[0]}，不是 $IMGDIR/aw-guest.qcow2，拒绝继续"

log "关闭 $MAIN_DOMAIN"
rc=0
graceful_shutdown "$MAIN_DOMAIN" 120 || rc=$?
if [ "$rc" -eq 1 ]; then
  log "graceful 关机超时，强制关机（后续请关注 guest 文件系统一致性）"
  guest_agent_ok "$MAIN_DOMAIN" && virsh domfsfreeze "$MAIN_DOMAIN" >/dev/null 2>&1 || true
  virsh destroy "$MAIN_DOMAIN" >/dev/null 2>&1 || true
  wait_domain_off "$MAIN_DOMAIN" 30 || die "无法关闭 $MAIN_DOMAIN"
elif [ "$rc" -ne 0 ]; then
  die "无法确认 $MAIN_DOMAIN 已关机（rc=$rc），拒绝继续动镜像"
fi

# 关机之外的兜底：镜像不能被任何进程持有，否则 mv/chmod 会把写入中的盘变成模板
assert_unlocked "$IMGDIR/aw-guest.qcow2" || die "$IMGDIR/aw-guest.qcow2 仍被进程占用，拒绝继续"
st=$(virsh domstate "$MAIN_DOMAIN" 2>/dev/null | head -1)
[ "$st" = "shut off" ] || die "$MAIN_DOMAIN 状态为「$st」，不是 shut off，拒绝继续"
log "已关机且镜像未被占用"

log "改名模板盘 aw-guest.qcow2 -> aw-golden.qcow2"
STAGE=moving
trap rollback EXIT
mv "$IMGDIR/aw-guest.qcow2" "$GOLDEN"
chown root:root "$GOLDEN"
chmod 444 "$GOLDEN"

# 一致性检查 + 校验和基准：模板是所有克隆的唯一上游，损坏必须当场发现
if ! out=$(qemu-img check -r none "$GOLDEN" 2>&1); then
  log "qemu-img check 报告问题："
  printf '%s\n' "$out" | sed 's/^/  /' >&2
  die "模板盘一致性检查失败，已回滚"
fi
sha256sum "$GOLDEN" | awk '{print $1}' > "$IMGDIR/aw-golden.sha256"
chmod 444 "$IMGDIR/aw-golden.sha256"
log "模板校验和已写入 $IMGDIR/aw-golden.sha256（selftest 会比对）"

log "为主 guest 创建 overlay（backing=模板）"
STAGE=overlay
qemu-img create -f qcow2 -F qcow2 -b "$GOLDEN" "$IMGDIR/aw-guest.qcow2" >/dev/null
chown libvirt-qemu:kvm "$IMGDIR/aw-guest.qcow2"
chmod 660 "$IMGDIR/aw-guest.qcow2"

log "启动主 guest"
STAGE=started
virsh start "$MAIN_DOMAIN" >/dev/null
if wait_ssh "$MAIN_IP" 180; then
  log "主 guest SSH 就绪 hostname=$(ssh_run "$MAIN_IP" hostname)"
else
  die "主 guest 启动后 SSH 不可达（$MAIN_IP）"
fi

log "overlay 信息（域运行中，用 -U 只读查询）："
qemu-img info -U "$IMGDIR/aw-guest.qcow2" 2>/dev/null | sed -n '1,6p' >&2 || true
qemu-img info -U --backing-chain "$IMGDIR/aw-guest.qcow2" 2>/dev/null | grep -E '^(image|backing file)' >&2 || true
log "模板就绪：$GOLDEN"
