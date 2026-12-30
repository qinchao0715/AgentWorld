// Agent 内核宿主进程：被 Electron 主进程 spawn，用 JSON Lines 走 stdin/stdout 通信。
// 这样内核始终是独立进程（主进程只做转发），符合「Electron 主进程只转发不执行」的红线。
//
// 协议（入）：
//   {"id":"r1","type":"run","message":"...","model":"...","threadId":"task-1"}
//   {"type":"resume","requestId":"...","approved":true,"reason":"..."}   // 审批决定（当前进程内的暂停）
//   {"type":"resume","threadId":"task-1","approved":true}                // 跨重启恢复：从 checkpointer 续跑
//   {"type":"threads"}                                                   // 询问所有线程状态
//   {"type":"approval_response","requestId":"..."}                        // 旧字段，兼容保留
// 协议（出）：
//   {"id":"...","type":"event","event":{"agentId":"main", ...}}           // 工具调用/模型增量/传输进度
//   {"id":"...","type":"interrupted","threadId":"...","interrupt":{...}}  // 图暂停在 interrupt 上
//   {"id":"...","type":"approval_request","requestId":"..."}              // 弹窗询问用户
//   {"type":"threads","list":[{threadId,status,tool,reason,at}]}          // 线程状态快照（重启后能看到暂停的线程）
//   {"id":"...","type":"done","result":{...}} / {"id":"...","type":"error","message":"..."}
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

import { DEFAULT_MODEL, endRun, mainThreadId, resumeRun, startRun } from './graph/index.js'

// 120 秒无响应按拒绝处理：这条语义从旧的阻塞式审批原样保留
const APPROVAL_TIMEOUT_MS = Number(process.env.AW_APPROVAL_TIMEOUT_MS ?? 120000)

const HERE = dirname(fileURLToPath(import.meta.url))
const THREADS_FILE = process.env.AW_THREADS_FILE ?? join(HERE, '..', 'logs', 'threads.json')

/** requestId -> { threadId, resolve } */
const pending = new Map()
/** threadId -> { paused: boolean }（同一 thread 不允许并发开跑） */
const runs = new Map()

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n')
}

// ---- 线程状态：落一个小 JSON，重启后界面才能知道「上次停在哪个审批上」 ----
function loadThreads() {
  try {
    const data = JSON.parse(readFileSync(THREADS_FILE, 'utf8'))
    const threads = data.threads ?? {}
    // 上一进程被杀时还在 running 的线程已经跑不回来了，标成 orphaned，别让界面「继续」后空转
    for (const t of Object.values(threads)) {
      if (t.status === 'running') t.status = 'orphaned'
    }
    return threads
  } catch {
    return {}
  }
}

const threads = loadThreads()

function saveThreads() {
  try {
    mkdirSync(dirname(THREADS_FILE), { recursive: true })
    writeFileSync(THREADS_FILE, JSON.stringify({ threads }, null, 2), 'utf8')
  } catch {
    // 落盘失败不阻断运行
  }
}

function threadList() {
  return Object.entries(threads)
    .map(([threadId, t]) => ({ threadId, ...t }))
    .sort((a, b) => (b.at ?? 0) - (a.at ?? 0))
}

function setThread(threadId, patch) {
  threads[threadId] = { ...(threads[threadId] ?? {}), ...patch, at: Date.now() }
  saveThreads()
  send({ type: 'threads', list: threadList() })
}

/** 等用户决定（或 120s 超时按拒绝） */
function waitForDecision({ requestId, threadId, agentId, value }) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pending.delete(requestId)
      runs.set(threadId, { paused: false })
      send({ id: threadId, type: 'event', event: { type: 'approval_timeout', agentId, tool: value.tool } })
      resolve({ approved: false, reason: `审批超时（${Math.round(APPROVAL_TIMEOUT_MS / 1000)} 秒无响应），已按拒绝处理` })
    }, APPROVAL_TIMEOUT_MS)

    pending.set(requestId, {
      threadId,
      resolve: (decision) => {
        clearTimeout(timer)
        pending.delete(requestId)
        runs.set(threadId, { paused: false })
        resolve(decision)
      }
    })

    send({ id: threadId, type: 'interrupted', threadId, agentId, interrupt: { requestId, ...value } })
    send({ id: threadId, type: 'approval_request', requestId, threadId, agentId, tool: value.tool, args: value.args, reason: value.reason })
  })
}

/** 驱动一次运行：跑图 → 中断就问人 → resume，直到 done/error */
async function drive({ id, threadId, agentId, model, onEvent, first }) {
  let res = first
  try {
    while (res.status === 'interrupted') {
      const value = res.interrupt.value ?? {}
      const requestId = res.interrupt.id || `${threadId}-${Date.now().toString(36)}`
      runs.set(threadId, { paused: true })
      setThread(threadId, { status: 'paused', agentId, model, tool: value.tool, args: value.args, reason: value.reason })
      const decision = await waitForDecision({ requestId, threadId, agentId, value })
      setThread(threadId, { status: 'running', tool: undefined, args: undefined, reason: undefined })
      res = await resumeRun({ threadId, decision, agentId, onEvent })
    }
    setThread(threadId, { status: res.status === 'failed' ? 'error' : 'done', answer: String(res.answer ?? '').slice(0, 200) })
    send({ id, type: 'done', threadId, result: { ...res, threadId } })
  } catch (err) {
    setThread(threadId, { status: 'error', error: String(err?.message ?? err) })
    send({ id, type: 'error', threadId, message: String(err?.message ?? err) })
  } finally {
    runs.delete(threadId)
    await endRun(threadId)
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })

let seq = 0

rl.on('line', async (line) => {
  const text = line.trim()
  if (!text) return

  let msg
  try {
    msg = JSON.parse(text)
  } catch {
    return
  }

  if (msg.type === 'threads') {
    send({ type: 'threads', list: threadList() })
    return
  }

  if (msg.type === 'resume' || msg.type === 'approval_response') {
    const hit = msg.requestId ? pending.get(msg.requestId) : undefined
    if (hit) {
      hit.resolve({ approved: msg.approved === true, reason: msg.reason })
      return
    }

    // 跨重启恢复：没有活着的 requestId，但 checkpointer 里还留着暂停点
    const threadId = typeof msg.threadId === 'string' ? msg.threadId : ''
    if (!threadId) {
      process.stderr.write(`[agent-host] 忽略无效 resume：${msg.requestId ?? '(无)'}\n`)
      return
    }
    if (runs.has(threadId)) {
      send({ id: threadId, type: 'error', threadId, message: `线程 ${threadId} 正在运行中，不能重复恢复` })
      return
    }

    const known = threads[threadId]
    const agentId = known?.agentId ?? 'main'
    const model = known?.model ?? DEFAULT_MODEL
    const id = msg.id ?? `r-resume-${++seq}`
    runs.set(threadId, { paused: false })
    setThread(threadId, { status: 'running' })

    const onEvent = (event) => send({ id, type: 'event', event: { ...event, agentId: event.agentId ?? agentId } })
    try {
      const resumed = await resumeRun({ threadId, decision: { approved: msg.approved === true, reason: msg.reason }, agentId, onEvent })
      await drive({ id, threadId, agentId, model, onEvent, first: resumed })
    } catch (err) {
      runs.delete(threadId)
      setThread(threadId, { status: 'error', error: String(err?.message ?? err) })
      send({ id, type: 'error', threadId, message: String(err?.message ?? err) })
      await endRun(threadId)
    }
    return
  }

  if (msg.type !== 'run') return

  seq += 1
  const id = msg.id ?? `r${seq}`
  const threadId = typeof msg.threadId === 'string' && msg.threadId.trim() ? msg.threadId : mainThreadId(seq)
  const agentId = typeof msg.agentId === 'string' && msg.agentId.trim() ? msg.agentId : 'main'
  const model = msg.model || DEFAULT_MODEL

  if (runs.has(threadId)) {
    send({ id, type: 'error', threadId, message: `线程 ${threadId} 正在运行中，不能重复开跑` })
    return
  }
  runs.set(threadId, { paused: false })
  setThread(threadId, { status: 'running', agentId, model, message: String(msg.message ?? '').slice(0, 120) })

  const onEvent = (event) => send({ id, type: 'event', event: { ...event, agentId: event.agentId ?? agentId } })

  let first
  try {
    first = await startRun({ message: msg.message, model, threadId, agentId, onEvent })
  } catch (err) {
    runs.delete(threadId)
    setThread(threadId, { status: 'error', error: String(err?.message ?? err) })
    send({ id, type: 'error', threadId, message: String(err?.message ?? err) })
    await endRun(threadId)
    return
  }

  if (first.status === 'interrupted') {
    await drive({ id, threadId, agentId, model, onEvent, first })
    return
  }

  runs.delete(threadId)
  setThread(threadId, { status: first.status === 'failed' ? 'error' : 'done', answer: String(first.answer ?? '').slice(0, 200) })
  send({ id, type: 'done', threadId, result: { ...first, threadId } })
  await endRun(threadId)
})

rl.on('close', () => process.exit(0))
process.stderr.write('[agent-host] ready\n')
