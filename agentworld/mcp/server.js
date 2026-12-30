// AgentWorld MCP Server（stdio）
// 架构红线：本进程运行在宿主侧，只负责「把受控工具调用翻译成 guest 内的操作」。
// 所有命令/文件操作的最终执行体都在 guest VM 内，宿主不做任何业务执行。
// 例外（有意为之）：web_fetch 在宿主侧发起 HTTP 读取——guest 里的网络路径受限，
// 让 Agent「读网页」只能走宿主；该工具只做公网只读抓取，且拒绝本机/私有网段地址。
//
// 通道：Windows 宿主 -> wsl.exe -> ssh(BatchMode) -> guest(agent@192.168.122.50) -> bash -s
// 远程脚本一律经 stdin 传入，避免任何层级的引号/转义问题。
import { spawn, spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, extname, join, resolve, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'

import { decodeEntities as decodeHtmlEntities } from './html-entities.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const LOG_DIR = join(HERE, '..', 'logs')
const LOG_FILE = join(LOG_DIR, 'mcp-server.log')

const WSL_DISTRO = process.env.AW_WSL_DISTRO ?? 'Ubuntu'
const GUEST_IP = process.env.AW_GUEST_IP ?? '192.168.122.50'
const GUEST_USER = process.env.AW_GUEST_USER ?? 'agent'
const SSH_KEY = process.env.AW_SSH_KEY ?? '~/.ssh/id_ed25519_aw'
const DEFAULT_TIMEOUT = Number(process.env.AW_EXEC_TIMEOUT ?? 30000)

const MAX_READ_BYTES = 262144
const MAX_REPO_BYTES = 204800
const REPO_ROOT = process.env.AW_REPO_ROOT ?? join(HERE, '..', '..')

// ---- 虚拟机（任务克隆）链路 ----
// 具体动作与身份护栏在 vm-ops.js（与 Electron 虚拟机页签共用同一份实现），
// 这里只负责「参数校验 + 审批口径 + 结果格式」，不再重复写一遍脚本调用。
import {
  MAIN_DOMAIN,
  VM_NAME_RE,
  listVms,
  createVm,
  startVm,
  stopVm,
  snapshotVm,
  destroyVm,
  screenshotVm
} from './vm-ops.js'


/**
 * 写后校验：语法坏掉的文件一律拒绝并回滚。
 * - .js/.mjs/.cjs：`node --check`（按 ESM 临时文件校验，避免 import 被当成 CJS 误杀）
 * - .json：JSON.parse
 * - 其它扩展名：只做「非空 + 无 NUL 字节」这类最基本检查
 * @returns {string|null} 失败原因；null 表示通过
 */
function validateContent(absPath, content) {
  const ext = extname(absPath).toLowerCase()
  if (content.length === 0) return '内容为空（疑似写坏，已拒绝）'
  if (content.includes('\u0000')) return '内容包含 NUL 字节（疑似二进制/截断，已拒绝）'

  if (ext === '.json') {
    try {
      JSON.parse(content)
      return null
    } catch (err) {
      return `JSON 解析失败：${err.message}`
    }
  }

  if (ext === '.js' || ext === '.mjs' || ext === '.cjs') {
    const tmp = join(tmpdir(), `aw-check-${process.pid}-${Date.now()}.mjs`)
    try {
      writeFileSync(tmp, content, 'utf8')
      const r = spawnSync(process.execPath, ['--check', tmp], { encoding: 'utf8', timeout: 15000 })
      if (r.status === 0) return null
      const msg = (r.stderr || '').split('\n').filter(Boolean).slice(0, 4).join(' | ')
      return `JS 语法检查失败：${msg || `exit=${r.status}`}`
    } finally {
      try {
        rmSync(tmp, { force: true })
      } catch {
        // 临时文件清理失败不影响判断
      }
    }
  }

  return null
}

/**
 * 工作区路径归一化：只允许仓库根内的文件，挡掉 .git / node_modules 与任何 .env。
 * 这两个工具让 Agent 能改「项目自己的代码」，改完可直接在客户端 Diff 页审阅。
 */
function resolveRepoPath(relPath) {
  const abs = resolve(REPO_ROOT, String(relPath))
  const root = resolve(REPO_ROOT)
  if (abs !== root && !abs.startsWith(root + sep)) throw new Error(`路径越界：${relPath}`)
  const parts = abs.slice(root.length).split(sep).filter(Boolean)
  if (parts.some((p) => p === '.git' || p === 'node_modules')) throw new Error('拒绝访问 .git / node_modules')
  if (parts.some((p) => p === '.env' || p.startsWith('.env.'))) throw new Error('拒绝访问 .env')
  return abs
}
const MAX_FETCH_BYTES = 524288
const FETCH_TIMEOUT_MS = 15000

/** 网页抓取的对象校验：只允许公网 http/https，挡掉本机与私有网段（防 SSRF） */
function assertPublicUrl(raw) {
  let u
  try {
    u = new URL(String(raw))
  } catch {
    throw new Error('URL 解析失败，需要形如 https://example.com/page')
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('仅支持 http / https')
  const host = u.hostname.toLowerCase()
  if (host === 'localhost' || host === '::1' || host.endsWith('.local')) throw new Error('拒绝访问本机地址')
  if (/^(127\.|0\.|10\.|169\.254\.|192\.168\.)/.test(host)) throw new Error('拒绝访问环回或私有网段')
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) throw new Error('拒绝访问私有网段')
  if (/^\[?::f{0,4}:?/.test(host) || host.startsWith('fe80') || host.startsWith('fd')) throw new Error('拒绝访问 IPv6 私有地址')
  return u
}

function decodeEntities(s) {
  return decodeHtmlEntities(s)
}

/** 粗略 HTML → 纯文本：去脚本/样式，按块级标签换行，压掉多余空白 */
function htmlToText(html) {
  return decodeEntities(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(p|div|li|tr|h[1-6]|section|article|table|ul|ol|blockquote|pre)>/gi, '\n')
      .replace(/<li[^>]*>/gi, '- ')
      .replace(/<[^>]+>/g, ' ')
  )
    .replace(/[ \t\u00a0]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function extractTitle(html) {
  const m = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)
  return m ? decodeEntities(m[1]).replace(/\s+/g, ' ').trim() : ''
}

/** 抽取页面上的链接（相对地址按 base 解析），最多 limit 条 */
function extractLinks(html, base, limit = 30) {
  const out = []
  const seen = new Set()
  const re = /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi
  let m
  while ((m = re.exec(html)) && out.length < limit) {
    const href = m[1].trim()
    if (/^(javascript:|mailto:|tel:|#)/i.test(href)) continue
    let abs
    try {
      abs = new URL(href, base).toString()
    } catch {
      continue
    }
    if (seen.has(abs)) continue
    seen.add(abs)
    const text = decodeEntities(m[2].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim().slice(0, 80)
    out.push({ url: abs, text })
  }
  return out
}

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
  'web_fetch',
  {
    title: '抓取网页并返回正文',
    description:
      '在宿主侧抓取一个公网 http/https 网页（不执行 JS），返回状态码、标题、最终 URL 和正文纯文本，可选附带页面链接列表。' +
      '只读、不改任何状态；拒绝 localhost 与私有网段。用于让 Agent 读文档/公告/接口说明。',
    inputSchema: {
      url: z.string().describe('完整 URL，例如 https://example.com/'),
      maxChars: z.number().int().min(500).max(20000).optional().describe('正文最多返回多少字符，默认 8000'),
      links: z.boolean().optional().describe('是否附带页面链接列表，默认 false')
    }
  },
  async ({ url, maxChars = 8000, links = false }) => {
    const started = Date.now()
    let target
    try {
      target = assertPublicUrl(url)
    } catch (err) {
      log({ tool: 'web_fetch', url, decision: 'deny', reason: err.message })
      return textResult(`抓取被拒绝：${err.message}`, true)
    }

    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), FETCH_TIMEOUT_MS)
    try {
      const res = await fetch(target, {
        redirect: 'follow',
        signal: ac.signal,
        headers: { 'user-agent': 'AgentWorldBot/0.1 (local sandbox; read-only)' }
      })
      const raw = await res.text()
      const html = raw.length > MAX_FETCH_BYTES ? raw.slice(0, MAX_FETCH_BYTES) : raw
      const contentType = res.headers.get('content-type') ?? ''
      const isHtml = /html|xml/i.test(contentType) || /^\s*</.test(html)

      const body = isHtml ? htmlToText(html) : html.trim()
      const title = isHtml ? extractTitle(html) : ''
      const clipped = body.length > maxChars ? `${body.slice(0, maxChars)}\n…（已截断，原文 ${body.length} 字符）` : body

      const parts = [
        `URL: ${res.url || target.toString()}`,
        `STATUS: ${res.status} ${res.statusText}`.trim(),
        title ? `TITLE: ${title}` : null,
        `TYPE: ${contentType || 'unknown'}`,
        '',
        clipped || '(页面没有可提取的文本内容)'
      ].filter((x) => x !== null)

      if (links && isHtml) {
        const list = extractLinks(html, res.url || target.toString())
        if (list.length) {
          parts.push('', '— 链接 —', ...list.map((l, i) => `${i + 1}. ${l.text || '(无标题)'} -> ${l.url}`))
        }
      }

      log({
        tool: 'web_fetch',
        url: target.toString(),
        finalUrl: res.url,
        status: res.status,
        bytes: html.length,
        ms: Date.now() - started
      })
      return textResult(parts.join('\n'), res.status >= 400)
    } catch (err) {
      const reason = err.name === 'AbortError' ? `超时（${FETCH_TIMEOUT_MS}ms）` : err.message
      log({ tool: 'web_fetch', url, decision: 'error', reason, ms: Date.now() - started })
      return textResult(`抓取失败：${reason}`, true)
    } finally {
      clearTimeout(timer)
    }
  }
)

server.registerTool(
  'repo_read',
  {
    title: '读取工作区（仓库）内文件',
    description:
      '读取本仓库工作区内的文本文件（相对仓库根，例如 agentworld/mcp/html-entities.js），最多 200 KB。' +
      '只读；禁止访问 .git、node_modules 与 .env。用于 Agent 修改项目源码前先看清现状。',
    inputSchema: {
      path: z.string().describe('相对仓库根的路径，例如 agentworld/mcp/server.js')
    }
  },
  async ({ path }) => {
    const started = Date.now()
    let abs
    try {
      abs = resolveRepoPath(path)
    } catch (err) {
      log({ tool: 'repo_read', path, decision: 'deny', reason: err.message })
      return textResult(`读取被拒绝：${err.message}`, true)
    }
    try {
      const buf = readFileSync(abs)
      if (buf.length > MAX_REPO_BYTES) return textResult(`文件过大（${buf.length} 字节，上限 ${MAX_REPO_BYTES}）`, true)
      log({ tool: 'repo_read', path, bytes: buf.length, ms: Date.now() - started })
      return textResult(buf.toString('utf8'))
    } catch (err) {
      log({ tool: 'repo_read', path, decision: 'error', reason: err.message })
      return textResult(`读取失败：${err.message}`, true)
    }
  }
)

server.registerTool(
  'repo_write',
  {
    title: '写入工作区（仓库）内文件',
    description:
      '把 UTF-8 文本写入本仓库工作区内的文件（相对仓库根，覆盖写，最多 200 KB）。' +
      '改动不会自动提交，会直接出现在客户端「Diff」页，便于人工审阅。禁止 .git、node_modules、.env。',
    inputSchema: {
      path: z.string().describe('相对仓库根的路径'),
      content: z.string().describe('要写入的完整文件内容'),
      createDirs: z.boolean().optional().describe('自动创建父目录，默认 true')
    }
  },
  async ({ path, content, createDirs = true }) => {
    const started = Date.now()
    let abs
    try {
      abs = resolveRepoPath(path)
    } catch (err) {
      log({ tool: 'repo_write', path, decision: 'deny', reason: err.message })
      return textResult(`写入被拒绝：${err.message}`, true)
    }
    if (content.length > MAX_REPO_BYTES) return textResult(`内容过大（${content.length} 字节）`, true)

    // 写前校验：语法/结构坏掉的文件直接拒绝，磁盘上的旧内容保持不动
    const invalid = validateContent(abs, content)
    if (invalid) {
      log({ tool: 'repo_write', path, decision: 'reject', reason: invalid })
      return textResult(`写入被拒绝（文件未改动）：${invalid}`, true)
    }

    const prev = existsSync(abs) ? readFileSync(abs, 'utf8') : null
    const rollback = () => {
      try {
        if (prev === null) rmSync(abs, { force: true })
        else writeFileSync(abs, prev, 'utf8')
      } catch {
        // 回滚失败不掩盖原始错误
      }
    }

    try {
      if (createDirs) mkdirSync(dirname(abs), { recursive: true })
      writeFileSync(abs, content, 'utf8')
      // 写后复核：落盘内容与提交内容不一致（截断/编码问题）就回滚
      if (readFileSync(abs, 'utf8') !== content) {
        rollback()
        log({ tool: 'repo_write', path, decision: 'rollback', reason: '读回内容不一致' })
        return textResult('写入失败：落盘内容与提交内容不一致，已回滚到写入前状态', true)
      }
      log({ tool: 'repo_write', path, bytes: content.length, ms: Date.now() - started })
      return textResult(`已写入 ${path}（${content.length} 字符，已通过写后校验）`)
    } catch (err) {
      rollback()
      log({ tool: 'repo_write', path, decision: 'error', reason: err.message })
      return textResult(`写入失败：${err.message}（已回滚）`, true)
    }
  }
)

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

server.registerTool(
  'vm_list',
  {
    title: '列出虚拟机（含任务克隆）',
    description:
      '列出 libvirt 里的所有域：名称、状态、IPv4、唯一磁盘、是否为本工具创建的 aw-task-* 克隆。只读。' +
      `主 guest ${MAIN_DOMAIN} 会标注为「主」，任务 VM 可用于 vm_start/vm_stop/vm_snapshot/vm_destroy。`
  },
  async () => {
    const started = Date.now()
    let rows
    try {
      rows = await listVms()
    } catch (err) {
      log({ tool: 'vm_list', decision: 'error', reason: err.message, ms: Date.now() - started })
      return textResult(err.message, true)
    }
    log({ tool: 'vm_list', count: rows.length, ms: Date.now() - started })
    if (rows.length === 0) return textResult('（没有虚拟机）')

    const lines = rows.map((v) => {
      const tag = v.main ? '[主]' : v.managed ? '[任务]' : '[外部]'
      const ops = v.main ? '只读' : v.managed ? '可操作' : '受保护'
      return `${tag} ${v.name}  ${v.state}  ip=${v.ip || '-'}  ${ops}  disk=${v.disk || '-'}`
    })
    return textResult(`共 ${rows.length} 台（${MAIN_DOMAIN} 是主 guest，任何工具都不可操作）\n` + lines.join('\n'))
  }
)

server.registerTool(
  'vm_create',
  {
    title: '从模板克隆任务虚拟机',
    description:
      '从 golden 模板克隆一台一次性任务 VM（qcow2 overlay 秒级建盘 + 独立 MAC/hostname/machine-id + 静态 IP），' +
      '等 SSH 与 cloud-init 就绪后返回 IP/MAC/磁盘。自动分配 .101-.199 静态段地址，并发创建不会撞 IP/MAC。' +
      '不能创建与主 guest 同名的域。用完请 vm_destroy（默认归档）。',
    inputSchema: {
      name: z
        .string()
        .optional()
        .describe('域名（小写字母/数字/连字符，≤31 位）；省略则自动生成 aw-<时间戳基36>'),
      ip: z.string().optional().describe('指定静态 IP（192.168.122.101-199）；省略则自动挑空闲地址'),
      memoryMiB: z.number().int().min(512).max(16384).optional().describe('内存 MiB，默认 2048')
    }
  },
  async ({ name, ip, memoryMiB = 2048 }) => {
    const started = Date.now()
    let vm
    try {
      vm = await createVm({ name, ip, memoryMiB })
    } catch (err) {
      const denied = /非法名称|拒绝操作|IP 必须/.test(err.message)
      log({ tool: 'vm_create', name: name ?? null, decision: denied ? 'deny' : 'error', reason: err.message, ms: Date.now() - started })
      return textResult(`${denied ? '创建被拒绝' : '创建失败'}：${err.message}`, true)
    }
    log({ tool: 'vm_create', name: vm.name, ip: vm.ip, mac: vm.mac, ms: Date.now() - started })
    return textResult(
      [
        `创建成功（${vm.ms}ms）`,
        `NAME: ${vm.name}`,
        `IP: ${vm.ip}`,
        `MAC: ${vm.mac}`,
        `VNC: ${vm.vnc || '-'}`,
        `DISK: ${vm.disk}`,
        `SSH: ssh agent@${vm.ip}`
      ].join('\n')
    )
  }
)

server.registerTool(
  'vm_start',
  {
    title: '启动任务虚拟机',
    description: `启动一台 aw-task-* 任务克隆（virsh start）。不能用它启动主 guest ${MAIN_DOMAIN} 或非本工具创建的域。`,
    inputSchema: {
      name: z.string().describe('任务 VM 名称')
    }
  },
  async ({ name }) => {
    const started = Date.now()
    let r
    try {
      r = await startVm(name)
    } catch (err) {
      const denied = /非法名称|拒绝操作|不属于/.test(err.message)
      log({ tool: 'vm_start', name, decision: denied ? 'deny' : 'error', reason: err.message })
      return textResult(`${denied ? '启动被拒绝' : '启动失败'}：${err.message}`, true)
    }
    log({ tool: 'vm_start', name, already: r.already, ms: Date.now() - started })
    return textResult(r.already ? `${name} 已在运行` : `${name} 已启动（IP 可能需数秒才可 SSH，可用 vm_list 查看）`)
  }
)

server.registerTool(
  'vm_stop',
  {
    title: '优雅关闭任务虚拟机',
    description:
      '优雅关闭一台 aw-task-* 任务克隆：有 guest agent 时让 guest 自己 poweroff（会落盘），否则走 ACPI；' +
      '等待关机完成，超时则报错但不强杀（需要强杀请用 vm_destroy）。不操作主 guest。',
    inputSchema: {
      name: z.string().describe('任务 VM 名称'),
      timeoutSec: z.number().int().min(10).max(600).optional().describe('等待关机秒数，默认 60')
    }
  },
  async ({ name, timeoutSec = 60 }) => {
    const started = Date.now()
    let r
    try {
      r = await stopVm(name, timeoutSec)
    } catch (err) {
      const denied = /非法名称|拒绝操作|不属于/.test(err.message)
      log({ tool: 'vm_stop', name, decision: denied ? 'deny' : 'error', reason: err.message })
      return textResult(`${denied ? '关闭被拒绝' : '关闭失败'}：${err.message}`, true)
    }
    log({ tool: 'vm_stop', name, mode: r.mode, already: r.already, ms: Date.now() - started })
    return textResult(r.already ? `${name} 已是关机状态` : `${name} 已关闭（${r.mode}，${r.ms}ms）`)
  }
)

server.registerTool(
  'vm_snapshot',
  {
    title: '任务虚拟机快照（创建/列表/回滚/删除）',
    description:
      '对 aw-task-* 任务克隆做 libvirt 快照：create（磁盘外部快照，新增一层 overlay）/ list / revert / delete。' +
      'revert 会先自动建 pre-revert-* 安全快照（可反悔），离线回滚并等 SSH 恢复。不操作主 guest。',
    inputSchema: {
      name: z.string().describe('任务 VM 名称'),
      action: z.enum(['create', 'list', 'revert', 'delete']).describe('快照动作'),
      snapshot: z.string().optional().describe('快照名；create 省略则用时间戳名，revert/delete 必填'),
      backup: z.boolean().optional().describe('revert 前是否先建 pre-revert-* 安全快照，默认 true')
    }
  },
  async ({ name, action, snapshot, backup = true }) => {
    const started = Date.now()
    let r
    try {
      r = await snapshotVm({ name, action, snapshot, backup })
    } catch (err) {
      const denied = /非法名称|拒绝操作|需要快照名/.test(err.message)
      log({ tool: 'vm_snapshot', name, action, decision: denied ? 'deny' : 'error', reason: err.message })
      return textResult(`${denied ? '快照被拒绝' : `快照 ${action} 失败`}：${err.message}`, true)
    }
    log({ tool: 'vm_snapshot', name, action, snapshot: snapshot ?? null, ms: Date.now() - started })
    return textResult(`快照 ${action} 完成（${name}，${r.ms}ms）\n${r.out}`)
  }
)

server.registerTool(
  'vm_destroy',
  {
    title: '销毁任务虚拟机（默认归档）',
    description:
      '销毁一台 aw-task-* 任务克隆：身份护栏 → 优雅关机（超时才降级断电）→ undefine → 覆盖盘与种子 ISO 移到 archive/<名称>-<时间戳>/。' +
      '默认只归档不删除（可人工回捞），purge=true 才永久删除。这是破坏性操作，必须带 approved=true（需先征得用户同意）。' +
      `绝对不能销毁主 guest ${MAIN_DOMAIN}。`,
    inputSchema: {
      name: z.string().describe('任务 VM 名称'),
      purge: z.boolean().optional().describe('true 时永久删除覆盖盘与种子（不可恢复），默认 false 仅归档'),
      approved: z.boolean().optional().describe('用户是否已批准销毁；未批准时不执行并返回 NEED_APPROVAL')
    }
  },
  async ({ name, purge = false, approved }) => {
    const started = Date.now()

    // 三级策略：主 guest / 非法名 → deny；其余销毁动作 → need_approval
    if (name === MAIN_DOMAIN) {
      log({ tool: 'vm_destroy', name, decision: 'deny', reason: '主 guest 不可销毁' })
      return textResult(`销毁被拒绝：${MAIN_DOMAIN} 是主 guest，任何情况下都不可销毁`, true)
    }
    if (!VM_NAME_RE.test(String(name))) {
      log({ tool: 'vm_destroy', name, decision: 'deny', reason: '非法名称' })
      return textResult(`销毁被拒绝：非法名称 "${name}"`, true)
    }
    if (approved !== true) {
      log({ tool: 'vm_destroy', name, purge, decision: 'need_approval' })
      return textResult(
        `NEED_APPROVAL: 销毁 ${name}${purge ? '（--purge 永久删除覆盖盘与种子 ISO）' : '（默认把覆盖盘与种子归档，可回捞）'}，需要你确认`,
        true
      )
    }

    let r
    try {
      r = await destroyVm(name, purge)
    } catch (err) {
      const denied = /非法名称|拒绝操作|不属于/.test(err.message)
      log({ tool: 'vm_destroy', name, purge, decision: denied ? 'deny' : 'error', reason: err.message })
      return textResult(`${denied ? '销毁被拒绝' : '销毁失败'}：${err.message}`, true)
    }

    log({ tool: 'vm_destroy', name, purge, decision: 'allow', archive: r.archive, ms: Date.now() - started })
    return textResult(
      [
        `已销毁 ${name}（${r.ms}ms）`,
        purge ? '模式：--purge（覆盖盘/快照层/种子 ISO 已永久删除）' : `模式：归档${r.archive ? ` → ${r.archive}` : ''}`,
        '',
        r.out
      ].join('\n')
    )
  }
)

server.registerTool(
  'vm_screenshot',
  {
    title: '截取任务虚拟机屏幕',
    description:
      '截取一台 aw-task-* 任务克隆的当前画面（virsh screenshot），保存为 PNG 并返回路径、尺寸与大小。' +
      '主 guest 请用虚拟机页签的 VNC 查看；本工具只对任务克隆开放。',
    inputSchema: {
      name: z.string().describe('任务 VM 名称')
    }
  },
  async ({ name }) => {
    const started = Date.now()
    let shot
    try {
      shot = await screenshotVm(name)
    } catch (err) {
      const denied = /非法名称|拒绝操作|不属于/.test(err.message)
      log({ tool: 'vm_screenshot', name, decision: denied ? 'deny' : 'error', reason: err.message })
      return textResult(`${denied ? '截图被拒绝' : '截图失败'}：${err.message}`, true)
    }
    log({ tool: 'vm_screenshot', name, file: shot.file, bytes: shot.bytes, ms: Date.now() - started })
    return textResult(
      [
        `截图已保存（${Date.now() - started}ms）`,
        `FILE: ${shot.file}`,
        `SIZE: ${shot.size ? `${shot.size.width}x${shot.size.height}` : 'unknown'}  ${shot.bytes} 字节`
      ].join('\n')
    )
  }
)

const transport = new StdioServerTransport()
await server.connect(transport)
log({ event: 'server_started', distro: WSL_DISTRO, guest: `${GUEST_USER}@${GUEST_IP}` })
