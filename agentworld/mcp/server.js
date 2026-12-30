// AgentWorld MCP Server（stdio）
// 架构红线：本进程运行在宿主侧，只负责「把受控工具调用翻译成 guest 内的操作」。
// 所有命令/文件操作的最终执行体都在 guest VM 内，宿主不做任何业务执行。
// 例外（有意为之）：web_fetch 在宿主侧发起 HTTP 读取——guest 里的网络路径受限，
// 让 Agent「读网页」只能走宿主；该工具只做公网只读抓取，且拒绝本机/私有网段地址。
//
// 通道：Windows 宿主 -> wsl.exe -> ssh(BatchMode) -> guest(agent@192.168.122.50) -> bash -s
// 远程脚本一律经 stdin 传入，避免任何层级的引号/转义问题。
import { spawn, spawnSync } from 'node:child_process'
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, join, resolve, sep } from 'node:path'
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
// ---- 内置浏览器（M02）：真实渲染 + 交互走 CDP，只读抓正文仍走 web_fetch ----
import {
  listTabs,
  navigate as navigateBrowser,
  readText as readBrowserText,
  click as clickBrowser,
  typeText as typeBrowserText,
  screenshot as screenshotBrowser
} from './browser-cdp.js'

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

// ---- M01 批量/大文件传输（宿主工作区 ⇄ guest）----
// 传输走 WSL 里的 rsync：宿主文件经 /mnt/c 暴露给 WSL，再由 WSL 用与 runOnGuest 同一把密钥 scp 到 guest。
// 校验三道：宿主路径必须落在仓库内（复用 resolveRepoPath）、guest 路径必须落在 /home/<user> 或 /tmp、大小有上限。
const TRANSFER_MAX_FILES = Number(process.env.AW_TRANSFER_MAX_FILES ?? 50)
const TRANSFER_MAX_FILE_BYTES = Number(process.env.AW_TRANSFER_MAX_FILE_BYTES ?? 134217728)
const TRANSFER_MAX_TOTAL_BYTES = Number(process.env.AW_TRANSFER_MAX_TOTAL_BYTES ?? 268435456)
const TRANSFER_TIMEOUT_MS = Number(process.env.AW_TRANSFER_TIMEOUT ?? 600000)

function fmtBytes(n) {
  if (!Number.isFinite(n) || n < 0) return '0 B'
  if (n < 1024) return `${n} B`
  const units = ['KB', 'MB', 'GB']
  let v = n / 1024
  let i = 0
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i++
  }
  return `${v.toFixed(v >= 10 ? 0 : 1)} ${units[i]}`
}

/** 宿主 Windows 绝对路径 -> WSL 里的 /mnt/<盘符>/… */
function toWslPath(absWin) {
  const m = /^([A-Za-z]):[\\/](.*)$/.exec(absWin)
  if (!m) throw new Error(`只支持 Windows 盘符路径：${absWin}`)
  return `/mnt/${m[1].toLowerCase()}/${m[2].replace(/\\/g, '/')}`
}

/** guest 目标路径护栏：必须绝对、无 ..、且落在 /home/<user> 或 /tmp 下 */
function resolveGuestPath(raw) {
  const p = String(raw ?? '')
  if (!p.startsWith('/')) throw new Error(`guest 路径必须是绝对路径：${p || '(空)'}`)
  if (p.includes('\u0000')) throw new Error('guest 路径含非法字符')
  if (p.split('/').some((seg) => seg === '..')) throw new Error(`guest 路径不允许包含 ..：${p}`)
  const roots = [`/home/${GUEST_USER}`, '/tmp']
  if (!roots.some((r) => p === r || p.startsWith(r + '/'))) {
    throw new Error(`guest 路径只允许在 ${roots.join(' 或 ')} 下：${p}`)
  }
  return p.replace(/\/+$/, '') || '/'
}

/** 在 WSL（不是 guest）里跑一段 bash，脚本走 stdin，避免 wsl.exe 的引号二次解析 */
function runOnWsl(script, { timeoutMs = DEFAULT_TIMEOUT, onChunk } = {}) {
  return new Promise((resolve) => {
    const child = spawn('wsl.exe', ['-d', WSL_DISTRO, '--', 'bash', '-s'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    })
    let stdout = ''
    let stderr = ''
    let timedOut = false

    const timer = setTimeout(() => {
      timedOut = true
      child.kill()
    }, timeoutMs)

    child.stdout.on('data', (d) => {
      const text = d.toString('utf8')
      stdout += text
      try {
        onChunk?.(text)
      } catch {
        // 进度解析失败不影响传输本身
      }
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

let wslHomeCache = null
async function wslHome() {
  if (wslHomeCache) return wslHomeCache
  const r = await runOnWsl('printf %s "$HOME"', { timeoutMs: 15000 })
  wslHomeCache = (r.stdout || '').trim() || '/root'
  return wslHomeCache
}

/** rsync 的远程 shell：与本机 ssh 通道同一把密钥、同一组 BatchMode 选项 */
async function rsyncRsh() {
  const home = await wslHome()
  const key = SSH_KEY.startsWith('~/') ? `${home}/${SSH_KEY.slice(2)}` : SSH_KEY
  return [
    'ssh',
    `-i ${key}`,
    '-o BatchMode=yes',
    '-o StrictHostKeyChecking=accept-new',
    '-o ConnectTimeout=8',
    '-o ControlMaster=auto',
    '-o ControlPath=/tmp/aw-ssh-%r@%h-%p',
    '-o ControlPersist=600'
  ].join(' ')
}

/** 一次的 rsync 传输：`rsync -a --info=progress2 源 目标`（源/目标已由调用方拼好并做引号处理） */
async function rsyncOnce(src, dst, onChunk) {
  const rsh = await rsyncRsh()
  // --no-human-readable：进度里的字节数保持纯数字，便于解析（否则是 "11,370,496B" 这种）
  const script = [
    'set -o pipefail',
    `export RSYNC_RSH=${q(rsh)}`,
    `rsync -a --info=progress2 --no-human-readable --protect-args ${q(src)} ${q(dst)}`
  ].join('\n')
  return runOnWsl(script, { timeoutMs: TRANSFER_TIMEOUT_MS, onChunk })
}

/** 从 rsync --info=progress2 的输出里取最后一条「已传字节 + 百分比」（形如 "11206656B  33%"） */
const RSYNC_PROGRESS_RE = /([\d,]+)\s*[A-Za-z]?\s+(\d{1,3})%/g
function lastRsyncProgress(text) {
  const tail = text.slice(-400)
  let m
  let last = null
  RSYNC_PROGRESS_RE.lastIndex = 0
  while ((m = RSYNC_PROGRESS_RE.exec(tail))) {
    last = { sent: Number(m[1].replace(/,/g, '')), pct: Number(m[2]) }
  }
  return last
}

/** 把传输进度作为 MCP 通知推给客户端（agent-core 会转发到界面） */
function emitTransfer(params) {
  try {
    server.server.notification({ method: 'notifications/aw-transfer', params })
  } catch {
    // 客户端不支持通知时静默忽略，不影响传输
  }
}

function transferError(prefix, r) {
  const why = r.timedOut ? '超时' : `code=${r.code}`
  const detail = (r.stderr || r.stdout || '').trim().split('\n').slice(-3).join(' | ')
  return `${prefix}（${why}）${detail ? `：${detail}` : ''}`
}

// ---- 命令安全策略（简单白名单 + 危险模式黑名单）----// 定位：抵御模型/提示注入造成的「明显破坏性」操作，不是完整沙箱；真实隔离由 guest VM 提供。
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

// ---- 内置浏览器（M02）：通过 CDP 操作客户端里真实渲染的页面 ----
// 与 web_fetch 的分工：web_fetch 只读抓 HTML 正文（不执行 JS、不渲染）；browser_* 操作真实页面
// （需要登录态、JS 渲染、点击、输入、截图时用它）。两者都不碰 guest VM。

/** 浏览器导航的地址护栏：只允许 http/https（允许内网/本机——它是用户自己浏览器里的页签，不是 SSRF 面） */
function assertBrowserUrl(raw) {
  let u
  try {
    u = new URL(String(raw))
  } catch {
    throw new Error('URL 解析失败，需要形如 https://example.com/page')
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('仅支持 http / https 地址')
  return u
}

server.registerTool(
  'browser_list',
  {
    title: '列出内置浏览器标签',
    description:
      '列出客户端「浏览器」页签里当前真实打开的网页标签（标题 + URL）。只读。' +
      'browser_navigate/browser_text/browser_click/browser_type/browser_screenshot 的 tab 参数可传这里的 URL 片段来指定标签。' +
      '只读抓正文不需要界面时请改用 web_fetch。'
  },
  async () => {
    const started = Date.now()
    let tabs
    try {
      tabs = await listTabs()
    } catch (err) {
      log({ tool: 'browser_list', decision: 'error', reason: err.message, ms: Date.now() - started })
      return textResult(`无法列出标签：${err.message}`, true)
    }
    log({ tool: 'browser_list', count: tabs.length, ms: Date.now() - started })
    if (tabs.length === 0) return textResult('（内置浏览器没有打开的标签：请先在客户端「浏览器」页签新建页面）')
    return textResult(
      `共 ${tabs.length} 个标签\n` + tabs.map((t, i) => `${i + 1}. ${t.title}\n   ${t.url}`).join('\n')
    )
  }
)

server.registerTool(
  'browser_navigate',
  {
    title: '在内置浏览器里打开网址',
    description:
      '让客户端内置浏览器（真实渲染、带用户登录态）导航到一个 http/https 网址，等页面加载完成后返回最终 URL 与标题。' +
      '需要交互或截图时用 browser_*；只要页面正文且不需要界面时请改用 web_fetch（更轻、不占页签）。',
    inputSchema: {
      url: z.string().describe('完整 http/https URL'),
      tab: z.string().optional().describe('目标标签：URL 片段 / 标题片段；省略则用第一个标签')
    }
  },
  async ({ url, tab }) => {
    const started = Date.now()
    let target
    try {
      target = assertBrowserUrl(url)
    } catch (err) {
      log({ tool: 'browser_navigate', url, decision: 'deny', reason: err.message })
      return textResult(`导航被拒绝：${err.message}`, true)
    }

    let r
    try {
      r = await navigateBrowser({ url: target.toString(), tab })
    } catch (err) {
      log({ tool: 'browser_navigate', url, tab: tab ?? null, decision: 'error', reason: err.message })
      return textResult(`导航失败：${err.message}`, true)
    }
    log({ tool: 'browser_navigate', url: target.toString(), finalUrl: r.url, loaded: r.loaded, ms: Date.now() - started })
    return textResult(
      [
        `URL: ${r.url}`,
        `TITLE: ${r.title || '(无标题)'}`,
        `READY: ${r.ready}${r.loaded ? '' : '（等待加载完成超时，页面可能还在请求资源）'}`,
        `FROM: ${r.from}`,
        `耗时 ${r.ms}ms`
      ].join('\n')
    )
  }
)

server.registerTool(
  'browser_text',
  {
    title: '读取内置浏览器页面文本',
    description:
      '读取内置浏览器里当前页面的可见文本（可指定 CSS 选择器只取某个区域），返回 URL、标题与正文。' +
      '用于读取「需要 JS 渲染或需要登录态」的页面；纯静态网页用 web_fetch 更省资源。',
    inputSchema: {
      tab: z.string().optional().describe('目标标签：URL 片段 / 标题片段；省略则用第一个标签'),
      selector: z.string().optional().describe('CSS 选择器，只取该元素的文本；省略则取整个 body'),
      maxChars: z.number().int().min(200).max(20000).optional().describe('最多返回多少字符，默认 4000')
    }
  },
  async ({ tab, selector, maxChars = 4000 }) => {
    const started = Date.now()
    let r
    try {
      r = await readBrowserText({ tab, selector, maxChars })
    } catch (err) {
      log({ tool: 'browser_text', tab: tab ?? null, selector: selector ?? null, decision: 'error', reason: err.message })
      return textResult(`读取失败：${err.message}`, true)
    }
    log({ tool: 'browser_text', url: r.url, chars: r.chars, selector: selector ?? null, ms: Date.now() - started })
    return textResult(
      [`URL: ${r.url}`, `TITLE: ${r.title || '(无标题)'}`, `CHARS: ${r.chars}`, '', r.text || '(页面没有可见文本)'].join('\n')
    )
  }
)

server.registerTool(
  'browser_screenshot',
  {
    title: '截取内置浏览器页面',
    description:
      '把内置浏览器当前页面截成 PNG 存到 logs/browser-shots/，返回文件路径、尺寸与大小（供人工取证/回看）。' +
      '注意：只有浏览器页签在前台时画面才是最新的，切到别的页签后可能截到旧帧。',
    inputSchema: {
      tab: z.string().optional().describe('目标标签：URL 片段 / 标题片段；省略则用第一个标签'),
      fullPage: z.boolean().optional().describe('true 时按整页高度截取（默认只截可视区）')
    }
  },
  async ({ tab, fullPage = false }) => {
    const started = Date.now()
    let r
    try {
      r = await screenshotBrowser({ tab, fullPage })
    } catch (err) {
      log({ tool: 'browser_screenshot', tab: tab ?? null, decision: 'error', reason: err.message })
      return textResult(`截图失败：${err.message}`, true)
    }
    log({ tool: 'browser_screenshot', url: r.url, file: r.file, bytes: r.bytes, ms: Date.now() - started })
    return textResult(
      [
        `截图已保存（${r.ms}ms）`,
        `FILE: ${r.file}`,
        `SIZE: ${r.size ? `${r.size.width}x${r.size.height}` : 'unknown'}  ${r.bytes} 字节`,
        `URL: ${r.url}`,
        `TITLE: ${r.title || '(无标题)'}`
      ].join('\n')
    )
  }
)

server.registerTool(
  'browser_click',
  {
    title: '点击内置浏览器页面元素',
    description:
      '在内置浏览器页面上按 CSS 选择器点击元素（先滚动进视口，再用 CDP 发真实鼠标事件 mousedown/mouseup），返回点击目标与点击前后的 URL。' +
      '会改变页面状态（可能提交表单、触发下单/删除），因此必须带 approved=true（需先征得用户同意）。',
    inputSchema: {
      selector: z.string().describe('要点击元素的 CSS 选择器，例如 a.more 或 button[type=submit]'),
      tab: z.string().optional().describe('目标标签：URL 片段 / 标题片段；省略则用第一个标签'),
      approved: z.boolean().optional().describe('用户是否已批准这次点击；未批准时不执行并返回 NEED_APPROVAL')
    }
  },
  async ({ selector, tab, approved }) => {
    const started = Date.now()
    if (approved !== true) {
      log({ tool: 'browser_click', selector, tab: tab ?? null, decision: 'need_approval' })
      return textResult(`NEED_APPROVAL: 在页面上点击 "${selector}" 会改变页面状态，需要你确认`, true)
    }

    let r
    try {
      r = await clickBrowser({ tab, selector })
    } catch (err) {
      log({ tool: 'browser_click', selector, tab: tab ?? null, decision: 'error', reason: err.message })
      return textResult(`点击失败：${err.message}`, true)
    }
    log({ tool: 'browser_click', selector, target: r.target, mode: r.mode, urlAfter: r.urlAfter, ms: Date.now() - started })
    return textResult(
      [
        `已点击 ${r.target}`,
        `坐标: (${r.at.x}, ${r.at.y})  方式: ${r.mode}`,
        `URL 变化: ${r.urlBefore} -> ${r.urlAfter}`,
        `耗时 ${r.ms}ms`
      ].join('\n')
    )
  }
)

server.registerTool(
  'browser_type',
  {
    title: '在内置浏览器页面输入文本',
    description:
      '在内置浏览器页面上按 CSS 选择器聚焦输入框并输入文本（CDP Input.insertText，等同真实键盘输入），可选回车提交。' +
      '会改变页面状态（可能触发搜索/提交），因此必须带 approved=true（需先征得用户同意）。',
    inputSchema: {
      selector: z.string().describe('输入框的 CSS 选择器，例如 input[name=q]'),
      text: z.string().describe('要输入的文本'),
      tab: z.string().optional().describe('目标标签：URL 片段 / 标题片段；省略则用第一个标签'),
      clear: z.boolean().optional().describe('输入前是否清空原内容，默认 true'),
      submit: z.boolean().optional().describe('输入后是否回车提交，默认 false'),
      approved: z.boolean().optional().describe('用户是否已批准这次输入；未批准时不执行并返回 NEED_APPROVAL')
    }
  },
  async ({ selector, text, tab, clear = true, submit = false, approved }) => {
    const started = Date.now()
    if (approved !== true) {
      log({ tool: 'browser_type', selector, tab: tab ?? null, submit, decision: 'need_approval' })
      return textResult(`NEED_APPROVAL: 在页面输入框 "${selector}" 输入内容${submit ? '并回车提交' : ''}，需要你确认`, true)
    }

    let r
    try {
      r = await typeBrowserText({ tab, selector, text, clear, submit })
    } catch (err) {
      log({ tool: 'browser_type', selector, tab: tab ?? null, decision: 'error', reason: err.message })
      return textResult(`输入失败：${err.message}`, true)
    }
    log({ tool: 'browser_type', selector, chars: text.length, submit, url: r.url, ms: Date.now() - started })
    return textResult(
      [
        `已输入 ${text.length} 字符到 ${r.target}${submit ? '（已回车提交）' : ''}  方式: ${r.mode}`,
        `当前值: ${r.value === null ? '(该元素没有 value)' : JSON.stringify(r.value).slice(0, 200)}`,
        `URL: ${r.url}`,
        `耗时 ${r.ms}ms`
      ].join('\n')
    )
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
  'fs_upload',
  {
    title: '批量上传文件到 guest',
    description:
      `把宿主工作区（仓库根内）的文件批量上传到 guest VM（${GUEST_USER}@${GUEST_IP}），走 rsync 增量传输并实时回传进度。` +
      `单文件上限 ${fmtBytes(TRANSFER_MAX_FILE_BYTES)}、单次最多 ${TRANSFER_MAX_FILES} 个文件 / ${fmtBytes(TRANSFER_MAX_TOTAL_BYTES)}；` +
      `guest 目标只允许落在 /home/${GUEST_USER} 或 /tmp 下。上传会改变 guest 状态，必须经用户批准（首次调用不带 approved 会返回 NEED_APPROVAL）。`,
    inputSchema: {
      files: z
        .array(
          z.object({
            from: z.string().describe('宿主侧源文件，相对仓库根，例如 agentworld/mcp/server.js'),
            to: z.string().describe(`guest 内目标绝对路径，位于 /home/${GUEST_USER} 或 /tmp 下`)
          })
        )
        .min(1)
        .max(TRANSFER_MAX_FILES)
        .describe('要上传的文件列表（支持批量）'),
      approved: z
        .boolean()
        .optional()
        .describe('是否已获得用户对「写入 guest」的批准；只有上层确认后才能传 true')
    }
  },
  async ({ files, approved }) => {
    const started = Date.now()
    if (!Array.isArray(files) || files.length === 0) return textResult('files 不能为空', true)
    if (files.length > TRANSFER_MAX_FILES) return textResult(`一次最多上传 ${TRANSFER_MAX_FILES} 个文件`, true)

    const plan = []
    for (const item of files) {
      let abs
      let to
      let size
      try {
        abs = resolveRepoPath(item?.from)
        to = resolveGuestPath(item?.to)
        const st = statSync(abs)
        if (!st.isFile()) throw new Error(`不是普通文件：${item.from}`)
        size = st.size
      } catch (err) {
        return textResult(`参数被拒绝：${err.message}`, true)
      }
      if (size > TRANSFER_MAX_FILE_BYTES) {
        return textResult(`文件过大：${item.from} ${fmtBytes(size)}（单文件上限 ${fmtBytes(TRANSFER_MAX_FILE_BYTES)}）`, true)
      }
      plan.push({ wslSrc: toWslPath(abs), to, size })
    }

    const total = plan.reduce((acc, p) => acc + p.size, 0)
    if (total > TRANSFER_MAX_TOTAL_BYTES) {
      return textResult(`本次总量过大：${fmtBytes(total)}（单次上限 ${fmtBytes(TRANSFER_MAX_TOTAL_BYTES)}）`, true)
    }

    if (approved !== true) {
      log({ tool: 'fs_upload', count: plan.length, totalBytes: total, decision: 'need_approval' })
      const head = plan[0].to + (plan.length > 1 ? ' 等' : '')
      return textResult(`NEED_APPROVAL: 上传 ${plan.length} 个文件（共 ${fmtBytes(total)}）到 guest → ${head}`, true)
    }

    const dirs = [...new Set(plan.map((p) => p.to.replace(/\/[^/]*$/, '') || '/'))]
    const prep = await runOnGuest(
      ['set -e', ...dirs.map((d) => `mkdir -p ${q(d)}`), `df -B1 --output=avail ${q(dirs[0])} | tail -n 1`].join('\n'),
      20000
    )
    if (prep.code !== 0) {
      log({ tool: 'fs_upload', decision: 'error', reason: 'mkdir/df 失败', code: prep.code })
      return textResult(`准备 guest 目标目录失败：${(prep.stderr || prep.stdout).trim() || `code=${prep.code}`}`, true)
    }
    const avail = Number(prep.stdout.trim().split('\n').pop())
    if (Number.isFinite(avail) && avail < total * 1.05) {
      return textResult(`guest 空间不足：需要约 ${fmtBytes(total)}，可用仅 ${fmtBytes(avail)}`, true)
    }

    const txId = `up-${Date.now().toString(36)}`
    const emit = (patch) => emitTransfer({ id: txId, direction: 'upload', files: plan.length, totalBytes: total, ...patch })
    emit({ phase: 'start', index: 1, file: plan[0].to, sent: 0, pct: 0 })

    let done = 0
    for (let i = 0; i < plan.length; i++) {
      const p = plan[i]
      let lastEmit = 0
      const r = await rsyncOnce(p.wslSrc, `${GUEST_USER}@${GUEST_IP}:${p.to}`, (chunk) => {
        const prog = lastRsyncProgress(chunk)
        if (!prog) return
        const now = Date.now()
        if (now - lastEmit < 120 && prog.pct < 100) return
        lastEmit = now
        const inFile = Math.min(p.size, Math.round((p.size * prog.pct) / 100))
        emit({
          phase: 'progress',
          index: i + 1,
          file: p.to,
          sent: done + inFile,
          pct: Math.min(99, Math.round(((done + inFile) / Math.max(total, 1)) * 100))
        })
      })
      if (r.code !== 0) {
        emit({ phase: 'error', index: i + 1, file: p.to, sent: done, pct: Math.round((done / Math.max(total, 1)) * 100) })
        log({ tool: 'fs_upload', path: p.to, decision: 'error', code: r.code, ms: Date.now() - started })
        return textResult(transferError(`上传失败：${p.to}`, r), true)
      }
      done += p.size
      emit({ phase: 'progress', index: i + 1, file: p.to, sent: done, pct: Math.round((done / Math.max(total, 1)) * 100) })
    }

    // 大小校验：guest 侧实际字节数必须与宿主一致，不一致直接判失败
    const verify = await runOnGuest(
      ['set -e', ...plan.map((p) => `stat -c%s ${q(p.to)}`)].join('\n'),
      20000
    )
    if (verify.code !== 0) {
      return textResult(`上传后校验失败：${(verify.stderr || verify.stdout).trim() || `code=${verify.code}`}`, true)
    }
    const sizes = verify.stdout.trim().split('\n').map((s) => Number(s.trim()))
    const bad = plan.filter((p, i) => sizes[i] !== p.size)
    if (bad.length > 0) {
      emit({ phase: 'error', index: plan.length, file: bad[0].to, sent: done, pct: 100 })
      return textResult(`上传后大小不一致：${bad.map((p) => p.to).join(', ')}`, true)
    }

    emit({ phase: 'done', index: plan.length, file: plan[plan.length - 1].to, sent: total, pct: 100 })
    log({ tool: 'fs_upload', count: plan.length, totalBytes: total, ms: Date.now() - started })
    const ms = Date.now() - started
    return textResult(
      `已上传 ${plan.length} 个文件，共 ${fmtBytes(total)}，用时 ${(ms / 1000).toFixed(1)}s：\n` +
        plan.map((p) => `- ${p.to}（${fmtBytes(p.size)}）`).join('\n')
    )
  }
)

server.registerTool(
  'fs_download',
  {
    title: '从 guest 批量下载文件到工作区',
    description:
      `把 guest VM（${GUEST_USER}@${GUEST_IP}）内的文件批量拉回宿主工作区（仓库根内路径），走 rsync 并实时回传进度。` +
      `单次最多 ${TRANSFER_MAX_FILES} 个文件 / ${fmtBytes(TRANSFER_MAX_TOTAL_BYTES)}；源只允许在 /home/${GUEST_USER} 或 /tmp 下。` +
      `下载会写入工作区（改动会出现在 Diff 页），必须经用户批准（首次调用不带 approved 会返回 NEED_APPROVAL）。`,
    inputSchema: {
      files: z
        .array(
          z.object({
            from: z.string().describe(`guest 内源绝对路径，位于 /home/${GUEST_USER} 或 /tmp 下`),
            to: z.string().describe('宿主侧目标路径，相对仓库根，例如 agentworld/tmp/report.txt')
          })
        )
        .min(1)
        .max(TRANSFER_MAX_FILES)
        .describe('要下载的文件列表（支持批量）'),
      approved: z.boolean().optional().describe('是否已获得用户对「写入工作区」的批准')
    }
  },
  async ({ files, approved }) => {
    const started = Date.now()
    if (!Array.isArray(files) || files.length === 0) return textResult('files 不能为空', true)
    if (files.length > TRANSFER_MAX_FILES) return textResult(`一次最多下载 ${TRANSFER_MAX_FILES} 个文件`, true)

    const plan = []
    for (const item of files) {
      let from
      let abs
      try {
        from = resolveGuestPath(item?.from)
        abs = resolveRepoPath(item?.to)
      } catch (err) {
        return textResult(`参数被拒绝：${err.message}`, true)
      }
      plan.push({ from, abs })
    }

    // 先问 guest 要大小：既做上限校验，也给审批弹窗一个准确的体积
    const sizeCmd = ['set -e', ...plan.map((p) => `stat -c%s ${q(p.from)}`)].join('\n')
    const statR = await runOnGuest(sizeCmd, 20000)
    if (statR.code !== 0) {
      log({ tool: 'fs_download', decision: 'error', reason: 'stat 失败', code: statR.code })
      return textResult(`guest 源文件不可读：${(statR.stderr || statR.stdout).trim() || `code=${statR.code}`}`, true)
    }
    const sizes = statR.stdout.trim().split('\n').map((s) => Number(s.trim()))
    for (let i = 0; i < plan.length; i++) {
      plan[i].size = sizes[i] ?? 0
      if (!Number.isFinite(plan[i].size)) return textResult(`读不到文件大小：${plan[i].from}`, true)
      if (plan[i].size > TRANSFER_MAX_FILE_BYTES) {
        return textResult(`文件过大：${plan[i].from} ${fmtBytes(plan[i].size)}（单文件上限 ${fmtBytes(TRANSFER_MAX_FILE_BYTES)}）`, true)
      }
    }
    const total = plan.reduce((acc, p) => acc + p.size, 0)
    if (total > TRANSFER_MAX_TOTAL_BYTES) {
      return textResult(`本次总量过大：${fmtBytes(total)}（单次上限 ${fmtBytes(TRANSFER_MAX_TOTAL_BYTES)}）`, true)
    }

    if (approved !== true) {
      log({ tool: 'fs_download', count: plan.length, totalBytes: total, decision: 'need_approval' })
      return textResult(
        `NEED_APPROVAL: 从 guest 下载 ${plan.length} 个文件（共 ${fmtBytes(total)}）到工作区 → ${plan[0].abs}`,
        true
      )
    }

    const txId = `down-${Date.now().toString(36)}`
    const emit = (patch) => emitTransfer({ id: txId, direction: 'download', files: plan.length, totalBytes: total, ...patch })
    emit({ phase: 'start', index: 1, file: plan[0].from, sent: 0, pct: 0 })

    // 先落到宿主临时目录，校验通过再搬进工作区，避免半截文件出现在 Diff 里
    const stageDir = join(tmpdir(), 'aw-transfer', txId)
    mkdirSync(stageDir, { recursive: true })

    let done = 0
    for (let i = 0; i < plan.length; i++) {
      const p = plan[i]
      const stage = join(stageDir, basename(p.from) || `file-${i}`)
      let lastEmit = 0
      const r = await rsyncOnce(`${GUEST_USER}@${GUEST_IP}:${p.from}`, toWslPath(stage), (chunk) => {
        const prog = lastRsyncProgress(chunk)
        if (!prog) return
        const now = Date.now()
        if (now - lastEmit < 120 && prog.pct < 100) return
        lastEmit = now
        const inFile = Math.min(p.size, Math.round((p.size * prog.pct) / 100))
        emit({
          phase: 'progress',
          index: i + 1,
          file: p.from,
          sent: done + inFile,
          pct: Math.min(99, Math.round(((done + inFile) / Math.max(total, 1)) * 100))
        })
      })
      if (r.code !== 0) {
        emit({ phase: 'error', index: i + 1, file: p.from, sent: done, pct: Math.round((done / Math.max(total, 1)) * 100) })
        log({ tool: 'fs_download', path: p.from, decision: 'error', code: r.code, ms: Date.now() - started })
        return textResult(transferError(`下载失败：${p.from}`, r), true)
      }

      mkdirSync(dirname(p.abs), { recursive: true })
      try {
        renameSync(stage, p.abs)
      } catch {
        copyFileSync(stage, p.abs)
        rmSync(stage, { force: true })
      }

      const got = statSync(p.abs).size
      if (got !== p.size) {
        emit({ phase: 'error', index: i + 1, file: p.from, sent: done, pct: Math.round((done / Math.max(total, 1)) * 100) })
        return textResult(`下载后大小不一致：${p.abs}（期望 ${p.size}，实际 ${got}）`, true)
      }
      done += p.size
      emit({ phase: 'progress', index: i + 1, file: p.from, sent: done, pct: Math.round((done / Math.max(total, 1)) * 100) })
    }
    rmSync(stageDir, { recursive: true, force: true })

    emit({ phase: 'done', index: plan.length, file: plan[plan.length - 1].from, sent: total, pct: 100 })
    log({ tool: 'fs_download', count: plan.length, totalBytes: total, ms: Date.now() - started })
    const ms = Date.now() - started
    return textResult(
      `已下载 ${plan.length} 个文件，共 ${fmtBytes(total)}，用时 ${(ms / 1000).toFixed(1)}s：\n` +
        plan.map((p) => `- ${p.abs}（${fmtBytes(p.size)}）`).join('\n')
    )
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
