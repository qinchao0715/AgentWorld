// Agent 内核宿主进程：被 Electron 主进程 spawn，用 JSON Lines 走 stdin/stdout 通信。
// 这样内核始终是独立进程（主进程只做转发），符合「Electron 主进程只转发不执行」的红线。
//
// 协议（入）：
//   {"id":"r1","type":"run","message":"...","model":"...","threadId":"task-1"}
//   {"type":"resume","requestId":"...","approved":true,"reason":"..."}   // 审批决定（= 图的 resume）
//   {"type":"approval_response","requestId":"...","approved":true}        // 旧字段，兼容保留
// 协议（出）：
//   {"id":"...","type":"event","event":{"agentId":"main", ...}}           // 工具调用/模型输出/传输进度
//   {"id":"...","type":"interrupted","threadId":"...","interrupt":{...}}  // 图暂停在 interrupt 上
//   {"id":"...","type":"approval_request","requestId":"..."}              // 弹窗询问用户
//   {"id":"...","type":"done","result":{...}}                             // 结束
//   {"id":"...","type":"error","message":"..."}                           // 失败
import { createInterface } from 'node:readline'

import { DEFAULT_MODEL, endRun, mainThreadId, resumeRun, startRun } from './graph/index.js'

// 120 秒无响应按拒绝处理：这条语义从旧的阻塞式审批原样保留
const APPROVAL_TIMEOUT_MS = Number(process.env.AW_APPROVAL_TIMEOUT_MS ?? 120000)

/** requestId -> { threadId, resolve } */
const pending = new Map()
/** threadId -> { paused: boolean }（同一 thread 不允许并发开跑） */
const runs = new Map()

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n')
}

/** 等用户决定（或 120s 超时按拒绝） */
function waitForDecision({ requestId, threadId, agentId, model, value, onEvent }) {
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

    send({ id: threadId, type: 'interrupted', threadId, agentId, model, interrupt: { requestId, ...value } })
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
      const decision = await waitForDecision({ requestId, threadId, agentId, model, value, onEvent })
      res = await resumeRun({ threadId, decision, agentId, onEvent })
    }
    send({ id, type: 'done', threadId, result: { ...res, threadId } })
  } catch (err) {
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

  if (msg.type === 'resume' || msg.type === 'approval_response') {
    const hit = pending.get(msg.requestId)
    if (hit) {
      hit.resolve({ approved: msg.approved === true, reason: msg.reason })
    } else {
      process.stderr.write(`[agent-host] 忽略无效 resume：${msg.requestId}\n`)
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

  const onEvent = (event) => send({ id, type: 'event', event: { ...event, agentId: event.agentId ?? agentId } })

  let first
  try {
    first = await startRun({ message: msg.message, model, threadId, agentId, onEvent })
  } catch (err) {
    runs.delete(threadId)
    send({ id, type: 'error', threadId, message: String(err?.message ?? err) })
    await endRun(threadId)
    return
  }

  if (first.status === 'interrupted') {
    await drive({ id, threadId, agentId, model, onEvent, first })
    return
  }

  runs.delete(threadId)
  send({ id, type: 'done', threadId, result: { ...first, threadId } })
  await endRun(threadId)
})

rl.on('close', () => process.exit(0))
process.stderr.write('[agent-host] ready\n')
