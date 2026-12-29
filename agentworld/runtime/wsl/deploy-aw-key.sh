#!/usr/bin/env bash
# 在 WSL 内执行：把 WSL 的 id_ed25519_aw 公钥部署到 guest，随后校验免密登录。
# 用途：Agent 运行时（MCP Server）通过 ssh 控制 guest，不使用密码。
set -euo pipefail

GUEST_IP="${GUEST_IP:-192.168.122.50}"
GUEST_USER="${GUEST_USER:-agent}"
GUEST_PASS="${GUEST_PASS:-agentworld}"
KEY="${HOME}/.ssh/id_ed25519_aw"

if [ ! -f "${KEY}" ]; then
  ssh-keygen -t ed25519 -N '' -f "${KEY}" -C 'agentworld-mcp' >/dev/null
  echo "KEY_CREATED ${KEY}"
fi

PUB="$(cat "${KEY}.pub")"

sshpass -p "${GUEST_PASS}" ssh \
  -o StrictHostKeyChecking=accept-new \
  -o ConnectTimeout=8 \
  "${GUEST_USER}@${GUEST_IP}" \
  "mkdir -p ~/.ssh && chmod 700 ~/.ssh && touch ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys && if grep -qxF '${PUB}' ~/.ssh/authorized_keys; then echo ALREADY_PRESENT; else printf '%s\n' '${PUB}' >> ~/.ssh/authorized_keys; echo APPENDED; fi"

echo "--- verify key login ---"
ssh -i "${KEY}" -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o ConnectTimeout=8 \
  "${GUEST_USER}@${GUEST_IP}" 'echo KEY_LOGIN_OK; id -un'
