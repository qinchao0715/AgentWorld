#!/usr/bin/env node
// M07-B 轻量评测器：每个用例克隆一台干净 VM → setup → 参考解/Agent 解题 → check 脚本评分 → 销毁 VM
//
// 用法（在 Windows 宿主，Node 18+）：
//   node agentworld/eval/run.js --mode reference                 # 用参考解自检评测链路
//   node agentworld/eval/run.js --mode reference --only hello-file,py-sum-fix
//   node agentworld/eval/run.js --mode agent --model local-qwen2.5-7b
//   node agentworld/eval/run.js --mode agent --only log-count --keep   # 保留 VM 便于排查
//
// 结果写入 agentworld/eval/results/run-<时间戳>.jsonl，并在控制台打印汇总。
// 前提：模板盘已就绪（runtime/vm-template/make-golden.sh），WSL 内 libvirt 正常。
//
// 两类场景：
//   kind: 'shell'（默认）——setup/参考解/check 全部在 guest 内跑；
//   kind: 'ui'——页面由**宿主**的临时 http 服务提供（guest 网段宿主不可达），参考解用
//   browser-cdp.js 直接操作客户端内置浏览器，verify 在宿主侧断言页面/服务端状态，
//   必要时可用 ctx.ssh 到 guest 里取/写文件（跨环境任务）。VM 仍按同一不变量克隆→销毁。
//   前提：Electron 客户端在跑（默认 CDP 9222）。
import { spawn } from 'node:child_process'
import { mkdirSync, appendFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { scenarios } from './scenarios.mjs'
import {
  callApp,
  navigate as browserNavigate,
  readText as browserReadText,
  click as browserClick,
  typeText as browserTypeText
} from '../mcp/browser-cdp.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const VM_TEMPLATE = join(HERE, '..', 'runtime', 'vm-template')
const AGENT_CLI = join(HERE, '..', 'agent-core', 'cli.js')
const RESULTS_DIR = join(HERE, 'results')

const DISTRO = process.env.AW_WSL_DISTRO ?? 'Ubuntu'
const SSH_KEY = process.env.AW_SSH_KEY_WSL ?? '/home/qin/.ssh/id_ed25519_aw'
const SUDO_PW = process.env.AW_SUDO_PW ?? '1234'

/** Windows 路径 -> WSL 路径（libvirt 脚本必须在 WSL 里执行） */
function toWsl(p) {
  const m = /^([A-Za-z]):[\\/](.*)$/.exec(p)
  if (!m) return p
  return `/mnt/${m[1].toLowerCase()}/${m[2].replace(/\\/g, '/')}`
}

const VM_TEMPLATE_WSL = toWsl(VM_TEMPLATE)

const USAGE = `用法: node run.js [--mode reference|agent|both] [--only id1,id2] [--model 模型名] [--keep]

  --mode    reference=用场景内置参考解自检链路；agent=让本地模型解题；both=两者各跑一遍（默认 reference）
  --only    只跑指定场景（逗号分隔的 id）
  --model   agent 模式使用的模型（默认 local-qwen2.5-7b，本地 Ollama，不烧额度）
  --keep    跑完保留 VM，便于人工排查（默认销毁）`

function parseArgs(argv) {
  const opts = { mode: 'reference', only: null, model: process.env.AW_MODEL ?? 'local-qwen2.5-7b', keep: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--mode') opts.mode = argv[++i]
    else if (a === '--only') opts.only = argv[++i].split(',').map((s) => s.trim()).filter(Boolean)
    else if (a === '--model') opts.model = argv[++i]
    else if (a === '--keep') opts.keep = true
    else if (a === '--help' || a === '-h') {
      console.log(USAGE)
      process.exit(0)
    } else {
      console.error(`未知参数: ${a}\n\n${USAGE}`)
      process.exit(2)
    }
  }
  if (!['reference', 'agent', 'both'].includes(opts.mode)) {
    console.error(`--mode 必须是 reference / agent / both\n\n${USAGE}`)
    process.exit(2)
  }
  return opts
}

function run(cmd, args, { timeoutMs = 60000, stdin = null, env = process.env } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { env, windowsHide: true })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      child.kill()
    }, timeoutMs)
    child.stdout.on('data', (d) => (stdout += d.toString('utf8')))
    child.stderr.on('data', (d) => (stderr += d.toString('utf8')))
    child.on('error', (e) => {
      clearTimeout(timer)
      resolve({ code: -1, stdout, stderr: `${stderr}\nspawn 失败: ${e.message}`, timedOut })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code, stdout, stderr, timedOut })
    })
    if (stdin !== null) child.stdin.end(stdin, 'utf8')
  })
}

const wslBash = (script, timeoutMs) =>
  run('wsl.exe', ['-d', DISTRO, '--', 'bash', '-lc', script], { timeoutMs })

const sudo = (script, timeoutMs) => wslBash(`printf '%s\\n' ${SUDO_PW} | sudo -S ${script}`, timeoutMs)

function sshExec(ip, script, timeoutMs = 60000) {
  return run(
    'wsl.exe',
    [
      '-d', DISTRO,
      '--', 'ssh',
      '-i', SSH_KEY,
      '-o', 'BatchMode=yes',
      '-o', 'StrictHostKeyChecking=no',
      '-o', 'UserKnownHostsFile=/dev/null',
      '-o', 'ConnectTimeout=8',
      '-o', 'LogLevel=ERROR',
      `agent@${ip}`,
      'bash', '-s'
    ],
    { timeoutMs, stdin: script }
  )
}

const tail = (text, n = 800) => {
  const t = (text ?? '').trim()
  return t.length > n ? `…${t.slice(-n)}` : t
}

// ---- M07-C：操作界面（kind: 'ui'）场景的宿主侧支撑 ----
// 为什么页面放在宿主：guest 在 WSL 的 NAT 网段里（192.168.122.0/24），宿主的 Electron
// 内置浏览器根本路由不到 guest 的端口；所以界面类场景由评测器自己起一个 127.0.0.1 的
// 临时站点，VM 仍按同一不变量克隆/销毁（setup 准备 guest 侧文件、check 校验 guest 侧结果）。
const CDP_PORT = process.env.AW_CDP_PORT ?? '9222'

/** CDP 可达性：界面类场景需要客户端在跑（不可达就判失败，不静默跳过） */
async function cdpReachable() {
  try {
    const res = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`, { signal: AbortSignal.timeout(3000) })
    return res.ok
  } catch {
    return false
  }
}

/**
 * 起一个只服务本场景的临时站点：
 * - GET 任意路径 → 场景页面（`sc.page`，字符串或 `(state) => html`）
 * - `sc.api` 里的 `{ method, path, handle({body, query, state}) }` 负责处理提交并累积 state
 * 端口交给系统分配，避免与别的评测进程/自测撞车。
 */
function startSite(sc) {
  const state = { gets: [], posts: [] }
  const server = createServer((req, res) => {
    const chunks = []
    req.on('data', (d) => chunks.push(d))
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8')
      const u = new URL(req.url ?? '/', 'http://127.0.0.1')
      const api = (sc.api ?? []).find((a) => a.method === req.method && a.path === u.pathname)

      if (api) {
        let out
        try {
          out = api.handle({ body, query: u.searchParams, state }) ?? {}
        } catch (e) {
          out = { status: 500, json: { error: String(e?.message ?? e) } }
        }
        const isJson = out.json !== undefined
        res.writeHead(out.status ?? 200, {
          'content-type': isJson ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8',
          'cache-control': 'no-store'
        })
        return res.end(isJson ? JSON.stringify(out.json) : String(out.body ?? 'ok'))
      }

      if (req.method === 'GET') {
        state.gets.push(u.pathname)
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
        return res.end(typeof sc.page === 'function' ? sc.page(state) : sc.page)
      }

      res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('method not allowed')
    })
  })

  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port
      resolve({ server, state, port, url: `http://127.0.0.1:${port}/`, tab: `127.0.0.1:${port}` })
    })
  })
}

/** 参考解/断言共用的小工具集：动作全部打到本场景那个标签上 */
function makeUiCtx({ site, ssh }) {
  const tab = site.tab
  return {
    url: site.url,
    state: site.state,
    ssh,
    navigate: (target = site.url) => browserNavigate({ url: target, tab }),
    text: (selector, maxChars = 4000) => browserReadText({ selector, tab, maxChars }),
    page: (maxChars = 8000) => browserReadText({ tab, maxChars }),
    click: (selector) => browserClick({ selector, tab }),
    type: (selector, text) => browserTypeText({ selector, text, tab }),
    wait: (ms = 300) => new Promise((r) => setTimeout(r, ms))
  }
}

/** 界面类场景的一步：开标签 → 参考解/Agent → 宿主侧断言 → 关标签 */
async function runUiStep(sc, mode, opts, ip, rec) {
  const site = await startSite(sc)
  let tabId = null
  try {
    const t = await callApp(`window.aw.tabCreate(${JSON.stringify(site.url)})`)
    if (!t?.id) throw new Error(`创建浏览器标签失败：${JSON.stringify(t)}`)
    tabId = t.id
    await new Promise((r) => setTimeout(r, 800))

    const ctx = makeUiCtx({ site, ssh: (script, ms) => sshExec(ip, script, ms) })

    if (mode === 'reference') {
      await sc.ref(ctx)
    } else {
      const prompt = typeof sc.prompt === 'function' ? sc.prompt(site.url) : sc.prompt
      const a = await runAgent(ip, prompt, opts.model)
      rec.agentExit = a.code
      rec.agentOutput = tail(a.stdout + a.stderr, 2000)
    }

    const v = (await sc.verify(ctx)) ?? {}
    rec.uiCheck = { ok: v.ok === true, detail: v.detail ?? '' }
    return rec.uiCheck
  } finally {
    if (tabId) await callApp(`window.aw.tabClose(${JSON.stringify(tabId)})`).catch(() => {})
    site.server.close()
  }
}

async function destroyVm(name) {
  // 不存在时脚本会非 0 退出，这里只做尽力清理
  // --purge --yes：评测 VM 是一次性的，不留归档，避免 results 反复跑把磁盘堆满
  await sudo(`bash ${VM_TEMPLATE_WSL}/destroy-vm.sh ${name} --purge --yes`, 300000)
}

async function cloneVm(name) {
  const r = await sudo(`bash ${VM_TEMPLATE_WSL}/clone-vm.sh ${name}`, 600000)
  const m = r.stdout.match(/CLONE_OK name=\S+ ip=(\d+\.\d+\.\d+\.\d+)/)
  if (!m) return { ok: false, log: tail(r.stdout + r.stderr, 1200) }
  return { ok: true, ip: m[1] }
}

function wrapSetup(workdir, body) {
  return `set -e\nmkdir -p ${workdir}\ncd ${workdir}\n${body}\n`
}

function wrapCheck(workdir, body) {
  return `mkdir -p ${workdir}\ncd ${workdir}\n${body}\n`
}

async function runAgent(ip, prompt, model) {
  return run(process.execPath, [AGENT_CLI, prompt], {
    timeoutMs: 360000,
    env: { ...process.env, AW_GUEST_IP: ip, AW_MODEL: model, AW_MAX_STEPS: '8' }
  })
}

async function runScenario(sc, mode, opts) {
  const kind = sc.kind ?? 'shell'
  const vmName = `eval-${sc.id}`
  const startedAt = Date.now()
  const rec = { id: sc.id, title: sc.title, kind, mode, vm: vmName, pass: false }

  try {
    await destroyVm(vmName) // 清理上次残留，失败忽略
    const c = await cloneVm(vmName)
    if (!c.ok) {
      rec.error = '克隆失败'
      rec.detail = c.log
      return rec
    }
    rec.ip = c.ip

    const setup = await sshExec(c.ip, wrapSetup(sc.workdir, sc.setup), 90000)
    if (setup.code !== 0) {
      rec.error = 'setup 失败'
      rec.detail = tail(setup.stdout + setup.stderr)
      return rec
    }

    let uiOk = true
    if (kind === 'ui') {
      try {
        const r = await runUiStep(sc, mode, opts, c.ip, rec)
        uiOk = r.ok
        if (!r.ok) {
          rec.error = '界面校验未通过'
          rec.detail = r.detail
        }
      } catch (e) {
        uiOk = false
        rec.error = '界面执行失败'
        rec.detail = String(e?.message ?? e)
      }
    } else if (mode === 'reference') {
      const ref = await sshExec(c.ip, wrapSetup(sc.workdir, sc.reference), 90000)
      if (ref.code !== 0) {
        rec.error = '参考解执行失败'
        rec.detail = tail(ref.stdout + ref.stderr)
        return rec
      }
    } else {
      const a = await runAgent(c.ip, sc.prompt, opts.model)
      rec.agentExit = a.code
      rec.agentOutput = tail(a.stdout + a.stderr, 2000)
    }

    const chk = await sshExec(c.ip, wrapCheck(sc.workdir, sc.check), 90000)
    rec.checkExit = chk.code
    rec.checkOutput = tail(chk.stdout + chk.stderr, 400)
    rec.pass = uiOk && chk.code === 0
  } catch (e) {
    rec.error = String(e?.message ?? e)
  } finally {
    if (!opts.keep) await destroyVm(vmName)
    else rec.kept = true
  }

  rec.ms = Date.now() - startedAt
  return rec
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  const selected = opts.only ? scenarios.filter((s) => opts.only.includes(s.id)) : scenarios
  if (selected.length === 0) {
    console.error(`没有匹配的场景: ${opts.only?.join(', ')}`)
    process.exit(2)
  }

  mkdirSync(RESULTS_DIR, { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
  const resultFile = join(RESULTS_DIR, `run-${stamp}.jsonl`)

  // 界面类场景要操作客户端内置浏览器：先探一次，不可达直接拦下，避免逐个白跑克隆
  const uiCount = selected.filter((s) => (s.kind ?? 'shell') === 'ui').length
  if (uiCount > 0 && !(await cdpReachable())) {
    console.error(
      `选中了 ${uiCount} 个界面类场景，但内置浏览器调试端口 ${CDP_PORT} 不可达。\n` +
        '请先在宿主启动 Electron 客户端（默认会开 CDP），或改用 --only 只跑 shell 场景。'
    )
    process.exit(2)
  }

  const modes = opts.mode === 'both' ? ['reference', 'agent'] : [opts.mode]
  console.log(`评测开始：${selected.length} 个场景 × ${modes.join('/')}，结果写入 ${resultFile}\n`)

  const all = []
  for (const sc of selected) {
    for (const mode of modes) {
      process.stdout.write(`-> ${sc.id} (${mode}) ... `)
      const rec = await runScenario(sc, mode, opts)
      all.push(rec)
      appendFileSync(resultFile, JSON.stringify(rec) + '\n', 'utf8')
      const secs = ((rec.ms ?? 0) / 1000).toFixed(1)
      console.log(`${rec.pass ? 'PASS' : 'FAIL'} (${secs}s)${rec.error ? ` ${rec.error}` : ''}`)
      if (!rec.pass) {
        const detail = rec.detail || rec.checkOutput || rec.error
        if (detail) console.log(`   ${String(detail).replace(/\n/g, '\n   ')}`)
      }
    }
  }

  const pass = all.filter((r) => r.pass).length
  console.log(`\n汇总：${pass}/${all.length} 通过`)
  for (const mode of modes) {
    const sub = all.filter((r) => r.mode === mode)
    console.log(`  ${mode}: ${sub.filter((r) => r.pass).length}/${sub.length}`)
  }
  console.log(`结果文件：${resultFile}`)
  process.exit(pass === all.length ? 0 : 1)
}

main().catch((e) => {
  console.error('评测器异常：', e)
  process.exit(1)
})
