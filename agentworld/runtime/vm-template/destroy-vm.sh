#!/usr/bin/env bash
# 销毁任务克隆：身份护栏 → 优雅关机(超时降级) → undefine(含 nvram) → 归档或删除覆盖盘与种子
#
# 用法: destroy-vm.sh <名称> [--dry-run] [--purge [--yes]]
#   默认（无 --purge）：把覆盖盘与种子 ISO 移到 $IMGDIR/archive/<名称>-<时间戳>/，可人工回捞
#   --purge           ：直接删除覆盖盘与种子 ISO（不可恢复，必须配 --yes）
#   --dry-run         ：只打印计划，不动任何东西
# 环境变量: AW_SHUTDOWN_TIMEOUT（优雅关机等待秒数，默认 120）
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

require_root

DRY=0
PURGE=0
YES=0
NAME=""
for a in "$@"; do
  case "$a" in
    --dry-run) DRY=1 ;;
    --purge) PURGE=1 ;;
    --yes|-y) YES=1 ;;
    -*) die "未知参数 $a（可用: --dry-run --purge --yes）" ;;
    *) [ -z "$NAME" ] || die "只接受一个名称"; NAME=$a ;;
  esac
done
[ -n "$NAME" ] || die "用法: destroy-vm.sh <名称> [--dry-run] [--purge [--yes]]"
[[ "$NAME" =~ ^[a-z0-9][a-z0-9-]{0,30}$ ]] || die "非法名称"
[ "$PURGE" = 1 ] && [ "$YES" = 0 ] && [ "$DRY" = 0 ] && die "--purge 会永久删除任务现场，需再加 --yes 确认"

# ---- 身份护栏：只销毁本工具从模板克隆出来的域 ----
[ "$NAME" = "$MAIN_DOMAIN" ] && die "拒绝销毁主 guest（$MAIN_DOMAIN）"
domain_exists "$NAME" || die "域 $NAME 不存在"

EXPECT_DISK=$IMGDIR/aw-task-$NAME.qcow2
EXPECT_SEED=$IMGDIR/aw-seed-$NAME.iso
BASE=$IMGDIR/aw-task-$NAME
mapfile -t DISKS < <(only_disk_of "$NAME" || true)
[ "${#DISKS[@]}" -eq 1 ] || die "$NAME 的磁盘数为 ${#DISKS[@]}（期望 1），拒绝销毁：${DISKS[*]:-无}"
# 活动盘可能是裸覆盖盘，也可能是快照（libvirt disk-only = 外部快照）派生的 overlay，都必须落在本工具命名空间内
case "${DISKS[0]}" in
  "$BASE".*) : ;;
  *) die "$NAME 的磁盘是 ${DISKS[0]}，不是本工具创建的 $BASE.*，拒绝销毁" ;;
esac
log "护栏通过：$NAME 的唯一磁盘 = ${DISKS[0]}"

STAMP=$(date +%Y%m%d-%H%M%S)
ARCHIVE=$IMGDIR/archive/$NAME-$STAMP

if [ "$DRY" = 1 ]; then
  log "dry-run：shutdown(等待 ${AW_SHUTDOWN_TIMEOUT:-120}s，超时降级 destroy) → undefine --nvram"
  if [ "$PURGE" = 1 ]; then
    log "dry-run：将永久删除 $BASE.* 与 $EXPECT_SEED"
  else
    log "dry-run：将把 $BASE.* 与 $EXPECT_SEED 归档到 $ARCHIVE"
  fi
  log "当前状态：$(virsh domstate "$NAME" 2>/dev/null | head -1)"
  exit 0
fi

# ---- 优雅关机，超时才降级 ----
st=$(virsh domstate "$NAME" 2>/dev/null | head -1)
if [ "$st" != "shut off" ]; then
  log "优雅关机 $NAME（最多等 ${AW_SHUTDOWN_TIMEOUT:-120}s，让 guest 自行落盘）"
  rc=0
  graceful_shutdown "$NAME" "${AW_SHUTDOWN_TIMEOUT:-120}" || rc=$?
  if [ "$rc" -eq 1 ]; then
    log "优雅关机超时，降级为 destroy（guest 内未落盘数据可能丢失）"
    # 强制断电前先让 guest 冻结文件系统（ffreeze 会把脏页落盘），再断电
    guest_agent_ok "$NAME" && virsh domfsfreeze "$NAME" >/dev/null 2>&1 || true
    virsh destroy "$NAME" >/dev/null 2>&1 || true
    wait_domain_off "$NAME" 30 || die "无法关闭 $NAME"
  elif [ "$rc" -ne 0 ]; then
    die "无法确认 $NAME 已关机（rc=$rc），拒绝继续"
  fi
fi

# 拍过快照的域必须带 --snapshots-metadata 才能 undefine；老版本不支持时再降级
if ! virsh undefine "$NAME" --nvram --snapshots-metadata >/dev/null 2>&1; then
  if ! virsh undefine "$NAME" --snapshots-metadata >/dev/null 2>&1; then
    virsh undefine "$NAME" >/dev/null 2>&1 || die "undefine $NAME 失败"
  fi
fi
# nvram 兜底：降级路径可能留下旧固件变量文件，同名复用会继承旧启动项
NVRAM=/var/lib/libvirt/qemu/nvram/${NAME}_VARS.fd
rm -f "$NVRAM"

# 释放该任务占用的 IP 占位文件，否则地址会一直被判为「已占用」
for f in "$IMGDIR"/alloc/*; do
  [ -e "$f" ] || continue
  if grep -q " $NAME\$" "$f"; then
    log "释放 IP 占位 $(basename "$f")"
    rm -f "$f"
  fi
done

if [ "$PURGE" = 1 ]; then
  rm -f "$BASE".* "$EXPECT_SEED"
  log "已销毁 $NAME（--purge：裸盘/快照 overlay/种子 ISO 已永久删除）"
else
  mkdir -p "$ARCHIVE"
  moved=""
  for f in "$BASE".* "$EXPECT_SEED"; do
    [ -e "$f" ] || continue
    mv "$f" "$ARCHIVE/$(basename "$f")"
    moved="$moved $(basename "$f")"
  done
  {
    echo "name=$NAME"
    echo "destroyed_at=$(date -Is)"
    echo "disk=${DISKS[0]}"
    echo "seed=$EXPECT_SEED"
    echo "files=${moved:- 无}"
    echo "note=默认归档（不再删除任务现场）；确认无用后手工删除本目录"
  } > "$ARCHIVE/info.txt"
  log "已销毁 $NAME，覆盖盘与种子已归档到 $ARCHIVE（确认无用后可整目录删除）"
fi
