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
import { spawn } from 'node:child_process'
import { mkdirSync, appendFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { scenarios } from './scenarios.mjs'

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
  const vmName = `eval-${sc.id}`
  const startedAt = Date.now()
  const rec = { id: sc.id, title: sc.title, mode, vm: vmName, pass: false }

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

    if (mode === 'reference') {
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
    rec.pass = chk.code === 0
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
