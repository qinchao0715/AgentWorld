// Agent 内核宿主进程：被 Electron 主进程 spawn，用 JSON Lines 走 stdin/stdout 通信。
// 这样内核始终是独立进程（主进程只做转发），符合「Electron 主进程只转发不执行」的红线。
//
// 协议：
//   收：{"id":"r1","type":"run","message":"...","model":"..."}
//   发：{"id":"r1","type":"event","event":{...}}   // 工具调用等中间事件
//       {"id":"r1","type":"done","result":{...}}   // 结束
//       {"id":"r1","type":"error","message":"..."} // 失败
import { createInterface } from 'node:readline'

import { runAgent, DEFAULT_MODEL } from './index.js'

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n')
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
  if (msg.type !== 'run') return

  const id = msg.id ?? 'unknown'
  const model = msg.model || DEFAULT_MODEL

  try {
    const result = await runAgent({
      message: msg.message,
      model,
      onEvent: (event) => send({ id, type: 'event', event })
    })
    send({ id, type: 'done', result })
  } catch (err) {
    send({ id, type: 'error', message: String(err?.message ?? err) })
  }
})

rl.on('close', () => process.exit(0))
process.stderr.write('[agent-host] ready\n')
