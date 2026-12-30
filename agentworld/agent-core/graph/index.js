// 图组装与运行入口。
//
// 结构（第一步：单 Agent，预留多 Agent）：
//   主图 main-graph
//     └─ 节点 "main" = 单 Agent 子图（agent → prepare ⇄ execute → converge）
//   将来加 supervisor 时，只需在主图上加路由节点 + 子图节点（thread_id 用 task-x/sub-1 层级命名），
//   子图本身不用改——这也是现在就把 agent 写进 state / 事件 envelope 的原因。
import { END, START, StateGraph, Command, isInterrupted } from '@langchain/langgraph'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { FileSaver } from './file-saver.js'

import { AgentState } from './state.js'
import {
  MAX_STEPS,
  SYSTEM_PROMPT,
  agentNode,
  afterAgent,
  afterExecute,
  afterPrepare,
  closeClient,
  convergeNode,
  executeNode,
  prepareNode
} from './nodes.js'
import { audit, clip } from '../audit.js'

export { MAX_STEPS, DEFAULT_MODEL, GATEWAY } from './nodes.js'
export { closeClient } from './nodes.js'

/**
 * 第二步：落盘 checkpointer（等价文件存储，见 file-saver.js 顶部的取舍说明）。
 * 默认落在 `agentworld/logs/checkpoints.json`，可用 `AW_CHECKPOINT_FILE` 覆盖。
 */
const HERE = dirname(fileURLToPath(import.meta.url))
const CHECKPOINT_FILE = process.env.AW_CHECKPOINT_FILE ?? join(HERE, '..', '..', 'logs', 'checkpoints.json')
const checkpointer = new FileSaver(CHECKPOINT_FILE)

function buildAgentSubgraph() {
  // 注意：节点名不能和 state 字段同名（state 里有 agent/model 字段），所以模型节点叫 think
  return new StateGraph(AgentState)
    .addNode('think', agentNode)
    .addNode('prepare', prepareNode)
    .addNode('execute', executeNode)
    .addNode('converge', convergeNode)
    .addEdge(START, 'think')
    .addConditionalEdges('think', afterAgent, { prepare: 'prepare', end: END })
    .addConditionalEdges('prepare', afterPrepare, { execute: 'execute', prepare: 'prepare', converge: 'converge', think: 'think' })
    .addConditionalEdges('execute', afterExecute, { prepare: 'prepare', converge: 'converge', think: 'think' })
    .addEdge('converge', END)
    .compile()
}

function buildMainGraph() {
  return new StateGraph(AgentState)
    .addNode('main', buildAgentSubgraph())
    .addEdge(START, 'main')
    .addEdge('main', END)
    .compile({ checkpointer })
}

let graph = null
function getGraph() {
  if (!graph) graph = buildMainGraph()
  return graph
}

/** thread_id：主任务 task-<n>，将来子 agent 用 task-<n>/sub-<m> */
export function mainThreadId(n, prefix = 'task') {
  return `${prefix}-${n}`
}
export function subThreadId(parentThreadId, n) {
  return `${parentThreadId}/sub-${n}`
}

function toResult(state) {
  return {
    status: state.status ?? 'done',
    answer: state.answer ?? '',
    toolCalls: state.toolCalls ?? [],
    model: state.model ?? '',
    steps: state.step ?? 0,
    agent: state.agent ?? 'main'
  }
}

/**
 * 开一轮新任务。
 * @param {object} p
 * @param {string} p.message 用户输入
 * @param {string} [p.model] 模型
 * @param {string} p.threadId 层级线程标识（task-x）
 * @param {string} [p.agentId] 哪个 agent（默认 main；事件 envelope 也用它）
 * @param {(e:object)=>void} [p.onEvent]
 */
export async function startRun({ message, model, threadId, agentId = 'main', onEvent = () => {} }) {
  audit({ runId: threadId, event: 'run_start', agent: agentId, model, message: clip(message, 500) })
  const state = await getGraph().invoke(
    {
      agent: agentId,
      model,
      runId: threadId,
      status: 'running',
      messages: [
        { role: 'system', content: systemPrompt(), name: 'system' },
        { role: 'user', content: message, name: 'user' }
      ]
    },
    { configurable: { thread_id: threadId, agentId, onEvent }, recursionLimit: 200 }
  )
  return classify(state)
}

/**
 * 从暂停点继续（审批决定写回图）。
 * @param {object} p
 * @param {string} p.threadId
 * @param {{approved:boolean, reason?:string}} p.decision
 */
export async function resumeRun({ threadId, decision, agentId = 'main', onEvent = () => {} }) {
  const state = await getGraph().invoke(new Command({ resume: decision }), {
    configurable: { thread_id: threadId, agentId, onEvent },
    recursionLimit: 200
  })
  return classify(state)
}

function classify(state) {
  if (isInterrupted(state)) {
    const intr = state.__interrupt__?.[0]
    return {
      status: 'interrupted',
      interrupt: { id: intr?.id ?? '', value: intr?.value ?? null },
      agent: state.agent ?? 'main'
    }
  }
  return toResult(state)
}

function systemPrompt() {
  return SYSTEM_PROMPT
}

/** 一轮结束后释放 MCP 连接（暂停期间不释放） */
export async function endRun(threadId) {
  await closeClient(threadId)
}

/** 供第二步（落盘 checkpointer）复用 */
export function getCheckpointer() {
  return checkpointer
}
