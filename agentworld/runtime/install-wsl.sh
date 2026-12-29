#!/usr/bin/env bash
# AgentWorld WSL2 侧基础环境安装（幂等：重复执行安全）
# 用法：bash install-wsl.sh
# 前置：WSL2 Ubuntu 内已确认 /dev/kvm 存在、systemd 为 PID 1
set -euo pipefail

SUDO() { echo "${SUDO_PASS:-1234}" | sudo -S "$@" 2>/dev/null; }

echo "== 1. 切换 apt 源到清华镜像（实测 40.4 MiB/s，为候选中最快）=="
if ! grep -q "mirrors.tuna.tsinghua.edu.cn" /etc/apt/sources.list.d/ubuntu.sources 2>/dev/null; then
  SUDO cp /etc/apt/sources.list.d/ubuntu.sources /etc/apt/sources.list.d/ubuntu.sources.aw-orig
  SUDO sed -i \
    -e 's|http://archive.ubuntu.com/ubuntu|https://mirrors.tuna.tsinghua.edu.cn/ubuntu|g' \
    -e 's|http://security.ubuntu.com/ubuntu|https://mirrors.tuna.tsinghua.edu.cn/ubuntu|g' \
    /etc/apt/sources.list.d/ubuntu.sources
fi

echo "== 2. 安装依赖包 =="
export DEBIAN_FRONTEND=noninteractive
SUDO apt-get update
# shellcheck disable=SC2046
SUDO apt-get install -y $(grep -v '^#' "$(dirname "$0")/apt-packages.txt" | grep -v '^$' | tr '\n' ' ')

echo "== 3. 组归属（kvm 组必须加，否则 QEMU 只能 root 跑）=="
SUDO usermod -aG kvm,libvirt "$USER"

echo "== 4. libvirtd 与默认 NAT 网络 =="
SUDO systemctl enable --now libvirtd
SUDO virsh net-start default 2>/dev/null || true
SUDO virsh net-autostart default

echo "== 5. noVNC 桥（websockify 127.0.0.1:6080 -> QEMU VNC 127.0.0.1:5901）=="
SUDO cp "$(dirname "$0")/aw-novnc.service" /etc/systemd/system/aw-novnc.service
SUDO systemctl daemon-reload
SUDO systemctl enable --now aw-novnc

echo "== 完成。注意：新加入 kvm/libvirt 组需要重新进入会话才生效 =="
