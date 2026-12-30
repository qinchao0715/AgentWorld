// 命令行封装：Electron 主进程用它调用任务 VM 动作，与 MCP 的 vm_* 工具共用 vm-ops.js 同一套校验/护栏。
// 用法: node vm-cli.js '{"action":"list"}'
// 输出: 单行 JSON {ok, data} / {ok, error}（stdout 只放结果，日志一律由调用方负责）
import { listVms, createVm, startVm, stopVm, snapshotVm, destroyVm, screenshotVm } from './vm-ops.js'

const ACTIONS = {
  list: () => listVms(),
  create: (p) => createVm(p),
  start: (p) => startVm(p.name),
  stop: (p) => stopVm(p.name, p.timeoutSec ?? 60),
  snapshot: (p) => snapshotVm(p),
  destroy: (p) => destroyVm(p.name, Boolean(p.purge)),
  screenshot: (p) => screenshotVm(p.name)
}

async function main() {
  let req
  try {
    req = JSON.parse(process.argv[2] ?? '')
  } catch {
    console.log(JSON.stringify({ ok: false, error: '参数必须是 JSON' }))
    return
  }
  const fn = ACTIONS[req.action]
  if (!fn) {
    console.log(JSON.stringify({ ok: false, error: `未知动作 "${req.action}"（可用：${Object.keys(ACTIONS).join('/')}）` }))
    return
  }
  try {
    const data = await fn(req)
    console.log(JSON.stringify({ ok: true, data }))
  } catch (err) {
    console.log(JSON.stringify({ ok: false, error: String(err?.message ?? err) }))
  }
}

await main()
