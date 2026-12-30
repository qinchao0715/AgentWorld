// AgentWorld Agent 内核入口（纯 Node，不依赖 Electron）。
//
// 第一步（LangGraph 最小可用迁移）之后，这里只做三件事：
//   1) 把 CLI/宿主需要的 runAgent() 保成一个「开图 → 遇到 interrupt 就问人 → resume」的驱动循环；
//   2) 转发 graph/ 的实现（startRun / resumeRun / endRun / thread_id 命名）；
//   3) 暴露 GATEWAY / DEFAULT_MODEL，保持既有调用方（host.js、cli.js、验收脚本）不变。
//
// 真正的编排在 graph/index.js：主图调度 + 单 Agent 子图（agent → prepare ⇄ execute → converge）。
import { DEFAULT_MODEL, GATEWAY, mainThreadId, startRun, resumeRun, endRun, MAX_STEPS, closeClient } from './graph/index.js'

export { DEFAULT_MODEL, GATEWAY, startRun, resumeRun, endRun, mainThreadId, MAX_STEPS, closeClient }

/**
 * 跑一轮 Agent 任务（保持旧签名，CLI 与验收脚本可直接用）。
 * 审批：图在工具处 interrupt，这里回调 requestApproval 拿用户决定再 resume。
 * @param {object} opts
 * @param {string} opts.message
 * @param {string} [opts.model]
 * @param {(e:object)=>void} [opts.onEvent]
 * @param {(req:{tool:string,args:object,reason:string})=>Promise<{approved:boolean,reason?:string}>} [opts.requestApproval]
 * @param {string} [opts.runId] 审计/线程标识
 * @param {string} [opts.threadId] 显式线程标识（默认取 runId 或 task-<时间>）
 * @returns {Promise<{answer:string, toolCalls:Array, model:string, status:string, threadId:string}>}
 */
export async function runAgent({
  message,
  model = DEFAULT_MODEL,
  onEvent = () => {},
  requestApproval = async () => ({ approved: false, reason: '当前宿主没有提供审批通道' }),
  runId,
  threadId
}) {
  const tid = threadId ?? runId ?? mainThreadId(Date.now().toString(36))
  let res = await startRun({ message, model, threadId: tid, onEvent })

  // 图最多暂停在 interrupt 上；每次回到 running 后又可能再暂停（多个高危工具）
  while (res.status === 'interrupted') {
    const req = { tool: res.interrupt.value?.tool ?? '', args: res.interrupt.value?.args ?? {}, reason: res.interrupt.value?.reason ?? '' }
    const decision = await requestApproval(req)
    res = await resumeRun({ threadId: tid, decision, onEvent })
  }

  await endRun(tid)
  return { answer: res.answer ?? '', toolCalls: res.toolCalls ?? [], model: res.model ?? model, status: res.status ?? 'done', threadId: tid }
}
