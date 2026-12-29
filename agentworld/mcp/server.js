// AgentWorld MCP Server（stdio）
// 架构红线：本进程运行在宿主侧，只负责「把受控工具调用翻译成 guest 内的操作」。
// 所有命令/文件操作的最终执行体都在 guest VM 内，宿主不做任何业务执行。
//
// 通道：Windows 宿主 -> wsl.exe -> ssh(BatchMode) -> guest(agent@192.168.122.50) -> bash -s
// 远程脚本一律经 stdin 传入，避免任何层级的引号/转义问题。
import { spawn } from 'node:child_process'
import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'

const HERE = dirname(fileURLToPath(import.meta.url))
const LOG_DIR = join(HERE, '..', 'logs')
const LOG_FILE = join(LOG_DIR, 'mcp-server.log')

const WSL_DISTRO = process.env.AW_WSL_DISTRO ?? 'Ubuntu'
const GUEST_IP = process.env.AW_GUEST_IP ?? '192.168.122.50'
const GUEST_USER = process.env.AW_GUEST_USER ?? 'agent'
const SSH_KEY = process.env.AW_SSH_KEY ?? '~/.ssh/id_ed25519_aw'
const DEFAULT_TIMEOUT = Number(process.env.AW_EXEC_TIMEOUT ?? 30000)

const MAX_READ_BYTES = 262144

function log(entry) {
  try {
    mkdirSync(LOG_DIR, { recursive: true })
    appendFileSync(LOG_FILE, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n', 'utf8')
  } catch {
    // 日志失败不影响主流程
  }
}

/** guest 内的 POSIX 单引号转义 */
function q(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`
}

/**
 * 在 guest 内执行一段 bash 脚本（经 stdin 传入）。
 * @returns {Promise<{code:number|null, stdout:string, stderr:string, timedOut:boolean}>}
 */
function runOnGuest(script, timeoutMs = DEFAULT_TIMEOUT) {
  return new Promise((resolve) => {
    const args = [
      '-d',
      WSL_DISTRO,
      '--',
      'ssh',
      '-i',
      SSH_KEY,
      '-o',
      'BatchMode=yes',
      '-o',
      'StrictHostKeyChecking=accept-new',
      '-o',
      'ControlMaster=auto',
      '-o',
      'ControlPath=/tmp/aw-ssh-%r@%h-%p',
      '-o',
      'ControlPersist=600',
      '-o',
      'ConnectTimeout=8',
      `${GUEST_USER}@${GUEST_IP}`,
      '--',
      'bash',
      '-s'
    ]

    const child = spawn('wsl.exe', args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    let stdout = ''
    let stderr = ''
    let timedOut = false

    const timer = setTimeout(() => {
      timedOut = true
      child.kill()
    }, timeoutMs)

    child.stdout.on('data', (d) => {
      stdout += d.toString('utf8')
    })
    child.stderr.on('data', (d) => {
      stderr += d.toString('utf8')
    })
    child.on('error', (err) => {
      clearTimeout(timer)
      resolve({ code: -1, stdout, stderr: `${stderr}\nspawn 失败: ${err.message}`, timedOut })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code, stdout, stderr, timedOut })
    })

    child.stdin.end(script, 'utf8')
  })
}

// ---- 命令安全策略（简单白名单 + 危险模式黑名单）----
// 定位：抵御模型/提示注入造成的「明显破坏性」操作，不是完整沙箱；真实隔离由 guest VM 提供。
const ALLOWED_COMMANDS = new Set([
  'ls', 'cat', 'echo', 'pwd', 'whoami', 'id', 'uname', 'df', 'du', 'free', 'ps', 'uptime',
  'date', 'mkdir', 'touch', 'cp', 'grep', 'find', 'head', 'tail', 'wc', 'sort', 'uniq',
  'sed', 'awk', 'python3', 'node', 'git', 'env', 'printenv', 'stat', 'file', 'which', 'tr',
  'cut', 'xargs', 'tar', 'unzip', 'diff', 'nl', 'tee', 'true', 'sleep', 'tree',
  // 只读诊断类
  'hostname', 'lscpu', 'lsblk', 'mount', 'ss', 'ip', 'ping', 'systemctl', 'journalctl'
])

const DANGEROUS_PATTERNS = [
  { re: /(^|[\s;&|])mkfs(\.[a-z0-9]+)?([\s;&|]|$)/, why: '禁止格式化文件系统' },
  { re: /(^|[\s;&|])dd\s[^;|&]*of=\/dev\//, why: '禁止直接写块设备' },
  { re: /(^|[\s;&|])(shutdown|reboot|poweroff|halt)([\s;&|]|$)/, why: '禁止关机/重启' },
  { re: /\brm\s+(-[a-z]*\s+)*-?[a-z]*r[a-z]*f[a-z]*\s+(\/|\/\*|~|\$HOME)([\s;&|]|$)/, why: '禁止递归删除根目录/家目录' },
  { re: /:\(\)\s*\{/, why: '禁止 fork 炸弹' },
  { re: /(^|[\s;&|])sudo([\s;&|]|$)/, why: 'MCP 工具面不提供提权' },
  { re: /\/dev\/sd[a-z]/, why: '禁止触碰宿主/虚拟磁盘设备' },
  { re: /(^|[\s;&|])chmod\s+(-[a-zA-Z]+\s+)*777\s+\/([\s;&|]|$)/, why: '禁止放开根目录权限' },
  { re: /(^|[\s;&|])(curl|wget)\s[^;|&]*\|\s*(sudo|sh|bash)([\s;&|]|$)/, why: '禁止管道执行远程脚本' },
  { re: /\s-(exec|delete)\b/, why: 'find 的 -exec / -delete 不在白名单能力内' }
]

// 会改变系统状态、但用户可能确实需要执行：不直接拒绝，转人工审批（硬约束 4）
const APPROVAL_COMMANDS = new Set([
  'rm', 'rmdir', 'mv', 'chmod', 'chown', 'truncate',
  'kill', 'pkill', 'systemctl', 'apt', 'apt-get', 'dpkg',
  'curl', 'wget', 'useradd', 'userdel', 'passwd'
])

/**
 * 三级判定：allow（直接执行）/ need_approval（弹窗询问用户）/ deny（绝对禁止，不可审批）
 * @returns {{decision:'allow'|'need_approval'|'deny', reason?:string, command?:string}}
 */
function checkCommand(command) {
  for (const { re, why } of DANGEROUS_PATTERNS) {
    if (re.test(command)) return { decision: 'deny', reason: why }
  }

  // 按 shell 分隔符切段，逐段校验首个 token
  const segments = command
    .split(/[\n;]|&&|\|\||\|/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0)

  if (segments.length === 0) return { decision: 'deny', reason: '命令为空' }

  let approval = null
  for (const seg of segments) {
    const head = seg.split(/\s+/)[0]
    if (!head || head.startsWith('(') || head.startsWith('{') || head.startsWith('$')) {
      return { decision: 'deny', reason: `不支持的分段起始 "${seg.slice(0, 32)}"` }
    }
    const name = head.split('/').pop()
    // 允许环境变量赋值前缀，如 FOO=1 ls
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(head)) continue
    if (ALLOWED_COMMANDS.has(name)) continue
    if (APPROVAL_COMMANDS.has(name)) {
      approval = approval ?? name
      continue
    }
    return { decision: 'deny', reason: `不在白名单内 "${name}"` }
  }

  if (approval) {
    return { decision: 'need_approval', reason: `"${approval}" 会改变系统状态，需要你确认` }
  }
  return { decision: 'allow' }
}

function textResult(text, isError = false) {
  return { content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) }
}

const server = new McpServer({ name: 'agentworld-mcp', version: '0.1.0' })

server.registerTool(
  'fs_read',
  {
    title: '读取 guest 内文本文件',
    description: `读取 guest VM（${GUEST_USER}@${GUEST_IP}）内的文本文件，最多 ${MAX_READ_BYTES} 字节。只读，不产生副作用。`,
    inputSchema: {
      path: z.string().describe('guest 内的绝对路径，例如 /home/agent/notes.txt')
    }
  },
  async ({ path }) => {
    const started = Date.now()
    const script = [
      'set -o pipefail',
      `if [ ! -e ${q(path)} ]; then echo "__AW_NOFILE__" >&2; exit 3; fi`,
      `if [ -d ${q(path)} ]; then echo "__AW_ISDIR__" >&2; exit 4; fi`,
      `head -c ${MAX_READ_BYTES} ${q(path)}`
    ].join('\n')

    const r = await runOnGuest(script, 15000)
    log({ tool: 'fs_read', path, code: r.code, ms: Date.now() - started })

    if (r.code === 3) return textResult(`文件不存在: ${path}`, true)
    if (r.code === 4) return textResult(`目标是目录，不是文件: ${path}`, true)
    if (r.code !== 0) return textResult(`读取失败(code=${r.code}): ${r.stderr.trim() || '无输出'}`, true)
    return textResult(r.stdout)
  }
)

server.registerTool(
  'fs_write',
  {
    title: '写入 guest 内文件',
    description: `把 UTF-8 文本写入 guest VM（${GUEST_USER}@${GUEST_IP}）内的文件，覆盖写。内容经 base64 传输，不会破坏特殊字符。`,
    inputSchema: {
      path: z.string().describe('guest 内的绝对路径'),
      content: z.string().describe('要写入的完整文本内容'),
      createDirs: z.boolean().optional().describe('自动创建父目录，默认 true')
    }
  },
  async ({ path, content, createDirs = true }) => {
    const started = Date.now()
    const dir = path.replace(/\/[^/]*$/, '') || '/'
    const b64 = Buffer.from(content, 'utf8').toString('base64')
    const script = [
      'set -eo pipefail',
      ...(createDirs ? [`mkdir -p ${q(dir)}`] : []),
      `base64 -d > ${q(path)} <<'AW_PAYLOAD'`,
      b64,
      'AW_PAYLOAD',
      `wc -c < ${q(path)}`
    ].join('\n')

    const r = await runOnGuest(script, 20000)
    log({ tool: 'fs_write', path, bytes: content.length, code: r.code, ms: Date.now() - started })

    if (r.code !== 0) return textResult(`写入失败(code=${r.code}): ${r.stderr.trim() || '无输出'}`, true)
    return textResult(`已写入 ${path}（${r.stdout.trim()} 字节）`)
  }
)

server.registerTool(
  'shell_exec',
  {
    title: '在 guest 内执行 shell 命令',
    description: `在 guest VM（${GUEST_USER}@${GUEST_IP}）内执行 bash 命令并返回 stdout/stderr/退出码。命令受简单白名单约束，危险操作会被拒绝。`,
    inputSchema: {
      command: z.string().describe('要执行的命令或 bash 脚本片段'),
      cwd: z.string().optional().describe('工作目录，默认 guest 家目录'),
      timeoutMs: z.number().int().min(1000).max(300000).optional().describe('超时毫秒，默认 30000'),
      approved: z
        .boolean()
        .optional()
        .describe('是否已获得用户对「需要审批」类命令的批准；只有上层确认后才能传 true')
    }
  },
  async ({ command, cwd, timeoutMs, approved }) => {
    const started = Date.now()
    const check = checkCommand(command)

    if (check.decision === 'deny') {
      log({ tool: 'shell_exec', command, decision: 'deny', reason: check.reason })
      return textResult(`命令被安全策略拒绝：${check.reason}`, true)
    }

    // 需要审批但调用方没有携带「用户已批准」标记：不执行，交给上层去问用户
    if (check.decision === 'need_approval' && approved !== true) {
      log({ tool: 'shell_exec', command, decision: 'need_approval', reason: check.reason })
      return textResult(`NEED_APPROVAL: ${check.reason}`, true)
    }

    const script = [
      'set -o pipefail',
      ...(cwd ? [`cd ${q(cwd)}`] : []),
      command
    ].join('\n')

    const r = await runOnGuest(script, timeoutMs ?? DEFAULT_TIMEOUT)
    log({
      tool: 'shell_exec',
      command,
      cwd: cwd ?? null,
      decision: check.decision,
      approved: check.decision === 'need_approval' ? approved === true : undefined,
      code: r.code,
      timedOut: r.timedOut,
      ms: Date.now() - started
    })

    const parts = [`exit_code: ${r.code ?? 'null'}${r.timedOut ? '（超时被终止）' : ''}`]
    parts.push(`--- stdout ---\n${r.stdout.trimEnd() || '(空)'}`)
    if (r.stderr.trim()) parts.push(`--- stderr ---\n${r.stderr.trimEnd()}`)
    return textResult(parts.join('\n'), r.code !== 0)
  }
)

const transport = new StdioServerTransport()
await server.connect(transport)
log({ event: 'server_started', distro: WSL_DISTRO, guest: `${GUEST_USER}@${GUEST_IP}` })
