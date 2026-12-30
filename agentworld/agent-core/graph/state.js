// 单 Agent 的图状态（LangGraph Annotation）。
//
// 设计约束：
//   1) messages 用 OpenAI 原生格式（含 tool_calls），不用 LangChain 的 Message 类，
//      这样宿主的 SSE/网关调用与原来的 chat() 完全一致，也保证状态可 JSON 序列化（第二步落盘用）；
//   2) 每条 message 带 name（工具消息 = 工具名，assistant 消息 = agentId），事件 envelope 也带 agentId；
//   3) agent 字段就是「哪个 agent 在跑」——现在只有 main，将来子图写 main/sub-1 即可。
import { Annotation } from '@langchain/langgraph'

/** 三个 reducer：消息/工具调用是追加，seen 是合并 */
const append = (a, b) => (Array.isArray(b) && b.length > 0 ? [...a, ...b] : a)
const merge = (a, b) => (b && typeof b === 'object' ? { ...a, ...b } : a)
const last = (_, b) => b

export const AgentState = Annotation.Root({
  /** 当前 agent 标识：main / main.sub-1 … */
  agent: Annotation({ reducer: (a, b) => (typeof b === 'string' && b ? b : a), default: () => 'main' }),
  /** 本次运行使用哪个模型（由宿主传入，节点里不读环境变量，便于多 agent 用不同模型） */
  model: Annotation({ reducer: (a, b) => (typeof b === 'string' && b ? b : a), default: () => '' }),
  /** 审计用运行标识（= thread_id），事件 envelope 也用它 */
  runId: Annotation({ reducer: (a, b) => (typeof b === 'string' && b ? b : a), default: () => '' }),
  /** OpenAI 格式消息：{role, content, tool_calls?, tool_call_id?, name?} */
  messages: Annotation({ reducer: append, default: () => [] }),
  /** 已调用过的模型步数（对应原来 for (step < MAX_STEPS)） */
  step: Annotation({ reducer: (a, b) => (typeof b === 'number' ? b : a), default: () => 0 }),
  /** 当前 assistant 消息里下一条要执行的 tool_call 下标（一次只执行一个，保证 interrupt 重放不重复执行） */
  cursor: Annotation({ reducer: (a, b) => (typeof b === 'number' ? b : a), default: () => 0 }),
  /** 本轮已经真正执行过几个工具（用于「整轮都是重复调用」的收敛判断） */
  executedThisRound: Annotation({ reducer: (a, b) => (typeof b === 'number' ? b : a), default: () => 0 }),
  /** 上一条 prepare 判定为重复调用（跳过 execute） */
  skipCall: Annotation({ reducer: (a, b) => (typeof b === 'boolean' ? b : a), default: () => false }),
  /** 去重表：`name:JSON(args)` -> 次数 */
  seen: Annotation({ reducer: merge, default: () => ({}) }),
  /** 已执行工具（给 done 结果与审计用） */
  toolCalls: Annotation({ reducer: append, default: () => [] }),
  /** 最终回答 */
  answer: Annotation({ reducer: (a, b) => (typeof b === 'string' ? b : a), default: () => '' }),
  /** running / done / failed */
  status: Annotation({ reducer: last, default: () => 'running' })
})
