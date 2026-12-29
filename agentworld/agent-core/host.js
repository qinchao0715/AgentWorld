// Agent 内核宿主进程：被 Electron 主进程 spawn，用 JSON Lines 走 stdin/stdout 通信。
// 这样内核始终是独立进程（主进程只做转发），符合「Electron 主进程只转发不执行」的红线。
//
// 协议（入）：
//   {"id":"r1","type":"run","message":"...","model":"..."}
//   {"type":"approval_response","requestId":"...","approved":true,"reason":"..."}
// 协议（出）：
//   {"id":"r1","type":"event","event":{...}}            // 工具调用等中间事件
//   {"id":"r1","type":"approval_request",...}           // 高危命令待用户确认
//   {"id":"r1","type":"done","result":{...}}            // 结束
//   {"id":"r1","type":"error","message":"..."}          // 失败
import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'

import { runAgent, DEFAULT_MODEL } from './index.js'

const APPROVAL_TIMEOUT_MS = 120000

/** requestId -> 回调 */
const pendingApprovals = new Map()

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n')
}

/** 向宿主申请审批，等宿主把用户的决定写回 stdin */
function requestApproval(runId, req) {
  return new Promise((resolve) => {
    const requestId = randomUUID()
    const timer = setTimeout(() => {
      pendingApprovals.delete(requestId)
      resolve({ approved: false, reason: '审批超时（120 秒无响应），已按拒绝处理' })
    }, APPROVAL_TIMEOUT_MS)

    pendingApprovals.set(requestId, (decision) => {
      clearTimeout(timer)
      pendingApprovals.delete(requestId)
      resolve(decision)
    })

    send({ id: runId, type: 'approval_request', requestId, tool: req.tool, args: req.args, reason: req.reason })
  })
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })

rl.on('line', async (line) => {
  const text = line.trim()
  if (!text) return

  let msg
  try {
    msg = JSON.parse(text)
  } catch {
    return
  }

  if (msg.type === 'approval_response') {
    const resolve = pendingApprovals.get(msg.requestId)
    if (resolve) resolve({ approved: msg.approved === true, reason: msg.reason })
    return
  }

  if (msg.type !== 'run') return

  const id = msg.id ?? 'unknown'
  const model = msg.model || DEFAULT_MODEL

  try {
    const result = await runAgent({
      message: msg.message,
      model,
      runId: id,
      onEvent: (event) => send({ id, type: 'event', event }),
      requestApproval: (req) => requestApproval(id, req)
    })
    send({ id, type: 'done', result })
  } catch (err) {
    send({ id, type: 'error', message: String(err?.message ?? err) })
  }
})

rl.on('close', () => process.exit(0))
process.stderr.write('[agent-host] ready\n')
