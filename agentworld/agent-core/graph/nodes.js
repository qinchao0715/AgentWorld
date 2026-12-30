// 单 Agent 的四个节点：agent（调模型）→ prepare（选出下一条工具调用）→ execute（执行，必要时 interrupt）
// → 回到 agent 或收敛。一次只执行一条工具调用，是为了让 interrupt 的重放语义安全：
// LangGraph 在 resume 时会「重跑被打断的那个节点」，所以节点里 interrupt 之前不能有副作用。
import { interrupt } from '@langchain/langgraph'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { audit, clip } from '../audit.js'

const HERE = dirname(fileURLToPath(import.meta.url))

export const MCP_SERVER = join(HERE, '..', '..', 'mcp', 'server.js')
export const GATEWAY = process.env.AW_GATEWAY_URL ?? 'http://127.0.0.1:4000'
// LiteLLM 的本地 master key（虚拟 key），不是厂商真实密钥
export const GATEWAY_KEY = process.env.AW_GATEWAY_KEY ?? 'sk-agentworld-local'
export const DEFAULT_MODEL = process.env.AW_MODEL ?? 'local-qwen2.5-7b'
export const MAX_STEPS = Number(process.env.AW_MAX_STEPS ?? 6)

export const SYSTEM_PROMPT = [
  '你是 AgentWorld 的执行型 Agent，运行在一个受控的 Ubuntu 虚拟机里。',
  '你可以调用工具：fs_read 读文件、fs_write 写文件、shell_exec 执行 shell 命令、',
  'fs_upload 把宿主工作区的文件（支持批量/大文件）传到 guest、fs_download 从 guest 拉回工作区。',
  '规则：',
  '1. 需要事实时先调用工具获取，不要凭空猜测；',
  '2. 一条命令能拿到全部信息时不要拆成多次；同一命令不要重复执行；',
  '3. 信息已经足够就立刻用中文回答，不要再调用工具；',
  '4. 一次只做被要求的事，不要扩大操作范围；',
  '5. 传输文件用 fs_upload / fs_download，不要用 fs_write 逐段拼内容。'
].join('\n')

/** 小参数模型有时只回 `{}` 或空串：给一句兜底文案，不编造内容 */
export function normalizeAnswer(text) {
  const t = (text ?? '').trim()
  if (!t || t === '{}' || t === '[]' || t === 'null') {
    return '（本地模型未给出文字结论；工具已执行完成，结果见上方工具卡片）'
  }
  return t
}

/** MCP 工具描述 -> OpenAI 风格 function tools */
function toOpenAiTools(mcpTools) {
  return mcpTools.map((t) => ({
    type: 'function',
    function: { name: t.name, description: t.description ?? '', parameters: t.inputSchema ?? { type: 'object', properties: {} } }
  }))
}

/**
 * 调 LiteLLM（OpenAI 兼容）。第二步会在这里开 stream: true 做 token 级流式；
 * 现在保持一次性返回，保证第一步只换编排、不换模型侧行为。
 */
export async function chat(messages, tools, model, { onToken } = {}) {
  const payload = { model, messages, temperature: 0.2 }
  if (tools && tools.length > 0) {
    payload.tools = tools
    payload.tool_choice = 'auto'
  }
  if (onToken) payload.stream = true

  const res = await fetch(`${GATEWAY}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${GATEWAY_KEY}` },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(180000)
  })
  if (!res.ok) {
    const body = await res.text()
    throw new Error(`网关返回 ${res.status}: ${body.slice(0, 500)}`)
  }

  if (!onToken) {
    const data = await res.json()
    const message = data.choices?.[0]?.message ?? { role: 'assistant', content: '' }
    return { ...message, _usage: data.usage ?? null }
  }

  // 流式：逐块吐文本增量，工具调用（finish_reason=tool_calls 的增量）按 index 拼装
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let content = ''
  let usage = null
  const calls = []
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    let idx
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx).trim()
      buffer = buffer.slice(idx + 1)
      if (!line.startsWith('data:')) continue
      const payloadText = line.slice(5).trim()
      if (payloadText === '[DONE]') continue
      let chunk
      try {
        chunk = JSON.parse(payloadText)
      } catch {
        continue
      }
      if (chunk.usage) usage = chunk.usage
      const delta = chunk.choices?.[0]?.delta
      if (!delta) continue
      if (typeof delta.content === 'string' && delta.content) {
        content += delta.content
        onToken(delta.content)
      }
      for (const tc of delta.tool_calls ?? []) {
        const at = tc.index ?? 0
        calls[at] = calls[at] ?? { id: '', type: 'function', function: { name: '', arguments: '' } }
        if (tc.id) calls[at].id = tc.id
        if (tc.function?.name) calls[at].function.name += tc.function.name
        if (tc.function?.arguments) calls[at].function.arguments += tc.function.arguments
      }
    }
  }

  const message = { role: 'assistant', content }
  const finished = calls.filter(Boolean)
  if (finished.length > 0) message.tool_calls = finished
  return { ...message, _usage: usage }
}

function rawToolText(result) {
  return (result.content ?? []).filter((c) => c.type === 'text').map((c) => c.text).join('\n') || '(工具无文本输出)'
}
function flattenToolResult(result) {
  const text = rawToolText(result)
  return result.isError ? `[工具报错]\n${text}` : text
}

// ---- MCP 客户端注册表：一个 thread 一条 stdio 连接（暂停/恢复期间不重连，run 结束才关） ----
const clients = new Map()

export async function getClient(threadId, onEvent, agentId) {
  const hit = clients.get(threadId)
  if (hit) {
    // 事件回调随每次 invoke 变化（渲染层可能重连），这里始终用最新的
    hit.onEvent = onEvent
    hit.agentId = agentId
    return hit
  }

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [MCP_SERVER],
    stderr: 'pipe',
    // SDK 默认只透传少数环境变量，AW_GUEST_IP 会丢，导致工具落到默认 guest
    env: Object.fromEntries(Object.entries(process.env).filter(([, v]) => typeof v === 'string'))
  })

  const entry = { client: null, tools: [], onEvent, agentId }

  // 传输进度走 MCP 自定义通知（notifications/aw-transfer），旁路拿到再转成事件
  transport.onmessage = (message) => {
    if (message && typeof message === 'object' && message.method === 'notifications/aw-transfer') {
      const p = message.params ?? {}
      entry.onEvent({
        type: 'transfer_progress',
        agentId: entry.agentId,
        id: String(p.id ?? ''),
        direction: p.direction === 'download' ? 'download' : 'upload',
        phase: String(p.phase ?? 'progress'),
        file: String(p.file ?? ''),
        index: Number(p.index ?? 0),
        files: Number(p.files ?? 0),
        sent: Number(p.sent ?? 0),
        totalBytes: Number(p.totalBytes ?? 0),
        pct: Number(p.pct ?? 0)
      })
    }
  }

  const client = new Client({ name: 'agentworld-core', version: '0.1.0' })
  await client.connect(transport)
  const { tools } = await client.listTools()
  entry.client = client
  entry.tools = toOpenAiTools(tools)
  entry.toolNames = tools.map((t) => t.name)
  clients.set(threadId, entry)
  onEvent({ type: 'mcp_connected', agentId })
  onEvent({ type: 'tools_listed', agentId, tools: entry.toolNames })
  return entry
}

export async function closeClient(threadId) {
  const entry = clients.get(threadId)
  if (!entry) return
  clients.delete(threadId)
  try {
    await entry.client?.close()
  } catch {
    // 关闭失败不影响主流程
  }
}

/** 从 LangGraph 的 config 里取运行期上下文（不落盘、不进 checkpoint） */
function ctx(config) {
  const c = config?.configurable ?? {}
  return {
    threadId: String(c.thread_id ?? 'unknown'),
    agentId: String(c.agentId ?? 'main'),
    onEvent: typeof c.onEvent === 'function' ? c.onEvent : () => {}
  }
}

/** 当前 assistant 消息里的 tool_calls */
function currentCalls(state) {
  const lastAssistant = [...state.messages].reverse().find((m) => m.role === 'assistant' && m.tool_calls?.length)
  return lastAssistant?.tool_calls ?? []
}

// ---- 节点 1：调模型 ----
export async function agentNode(state, config) {
  const { threadId, agentId, onEvent } = ctx(config)
  const entry = await getClient(threadId, onEvent, agentId)

  if (state.step >= MAX_STEPS) {
    const answer = '已达到工具调用步数上限，任务未完成。'
    onEvent({ type: 'assistant', agentId, text: answer })
    audit({ runId: threadId, event: 'run_end', ok: false, answer, steps: state.step, toolCalls: state.toolCalls.length })
    return { answer, status: 'failed' }
  }

  const assistant = await chat(state.messages, entry.tools, state.model, {
    // 第二步：token 级流式（LiteLLM stream: true），渲染层据此做打字机
    onToken: (text) => onEvent({ type: 'token', agentId, text })
  })
  const calls = assistant.tool_calls ?? []
  audit({
    runId: threadId,
    event: 'model_response',
    agent: agentId,
    step: state.step,
    content: clip(assistant.content, 500),
    toolCalls: calls.map((c) => ({ name: c.function?.name ?? '', args: clip(c.function?.arguments, 300) })),
    usage: assistant._usage ?? null
  })

  if (calls.length === 0) {
    const answer = normalizeAnswer(assistant.content)
    onEvent({ type: 'assistant', agentId, text: answer })
    audit({
      runId: threadId,
      event: 'run_end',
      ok: true,
      agent: agentId,
      answer: clip(answer),
      steps: state.step + 1,
      toolCalls: state.toolCalls.length
    })
    return {
      messages: [{ role: 'assistant', content: assistant.content ?? '', name: agentId }],
      step: state.step + 1,
      answer,
      status: 'done'
    }
  }

  return {
    messages: [{ role: 'assistant', content: assistant.content ?? '', name: agentId, tool_calls: calls }],
    step: state.step + 1,
    cursor: 0,
    executedThisRound: 0
  }
}

export function afterAgent(state) {
  if (state.status !== 'running') return 'end'
  const calls = currentCalls(state)
  return calls.length > 0 ? 'prepare' : 'end'
}

// ---- 节点 2：选出下一条工具调用（只发事件、只判重，没有副作用，重放安全） ----
export async function prepareNode(state, config) {
  const { threadId, agentId, onEvent } = ctx(config)
  const call = currentCalls(state)[state.cursor]
  if (!call) return { skipCall: true, cursor: state.cursor + 1 }

  const name = call.function?.name ?? ''
  let args = {}
  try {
    args = call.function?.arguments ? JSON.parse(call.function.arguments) : {}
  } catch {
    args = {}
  }

  const key = `${name}:${JSON.stringify(args)}`
  const hits = state.seen[key] ?? 0
  if (hits > 0) {
    const skip = `[跳过重复调用] 参数完全相同的 ${name} 已经执行过，结果见前文，请直接基于已有结果回答。`
    onEvent({ type: 'tool_skipped', agentId, name, args })
    return {
      skipCall: true,
      seen: { [key]: hits + 1 },
      cursor: state.cursor + 1,
      messages: [{ role: 'tool', tool_call_id: call.id ?? key, name, content: skip }]
    }
  }

  onEvent({ type: 'tool_call', agentId, name, args })
  return {
    skipCall: false,
    seen: { [key]: hits + 1 },
    executedThisRound: state.executedThisRound + 1,
    cursor: state.cursor
  }
}

export function afterPrepare(state) {
  const total = currentCalls(state).length
  if (state.skipCall) {
    if (state.cursor < total) return 'prepare'
    return state.executedThisRound === 0 ? 'converge' : 'think'
  }
  return 'execute'
}

// ---- 节点 3：执行这一条工具（唯一有副作用的节点） ----
export async function executeNode(state, config) {
  const { threadId, agentId, onEvent } = ctx(config)
  const entry = await getClient(threadId, onEvent, agentId)
  const call = currentCalls(state)[state.cursor]
  const name = call?.function?.name ?? ''
  let args = {}
  try {
    args = call?.function?.arguments ? JSON.parse(call.function.arguments) : {}
  } catch {
    args = {}
  }

  // 硬约束：模型自带的 approved 一律丢掉，只有 interrupt 返回的「用户决定」才作数
  const callArgs = { ...args }
  delete callArgs.approved
  if ('approved' in args) {
    audit({ runId: threadId, event: 'approval_stripped', agent: agentId, tool: name, note: '模型自带的 approved 标记已丢弃' })
  }

  const toolStarted = Date.now()
  let output
  let isError = false

  // 第一步调用放在 try 里；interrupt 必须抛到图运行时，不能进 catch
  let result
  let raw
  try {
    result = await entry.client.callTool({ name, arguments: callArgs })
    raw = rawToolText(result)
  } catch (err) {
    output = `[工具调用失败] ${err.message}`
    isError = true
  }

  // MCP 侧判定需要确认：先拿到人话理由（含大小/路径），再把决定交给 interrupt
  if (output === undefined && result.isError && raw.startsWith('NEED_APPROVAL:')) {
    const reason = raw.slice('NEED_APPROVAL:'.length).trim()
    onEvent({ type: 'approval_pending', agentId, tool: name, args, reason })
    audit({ runId: threadId, event: 'approval_request', agent: agentId, tool: name, args: clip(args, 400), reason })

    const decision = interrupt({ kind: 'approval', agentId, tool: name, args, reason })

    audit({
      runId: threadId,
      event: 'approval_decision',
      agent: agentId,
      tool: name,
      approved: decision?.approved === true,
      decidedBy: 'user',
      reason: clip(decision?.reason ?? '', 200)
    })
    onEvent({ type: 'approval_decided', agentId, tool: name, approved: decision?.approved === true })

    if (decision?.approved === true) {
      try {
        const again = await entry.client.callTool({ name, arguments: { ...callArgs, approved: true } })
        output = flattenToolResult(again)
        isError = again.isError === true
      } catch (err) {
        output = `[工具调用失败] ${err.message}`
        isError = true
      }
    } else {
      output = `[用户拒绝] 该操作未执行。${decision?.reason ?? ''}`.trim()
      isError = true
    }
  } else if (output === undefined) {
    output = flattenToolResult(result)
    isError = result.isError === true
  }

  audit({
    runId: threadId,
    event: 'tool_result',
    agent: agentId,
    tool: name,
    args: clip(args, 400),
    output: clip(output),
    isError,
    ms: Date.now() - toolStarted
  })
  onEvent({ type: 'tool_result', agentId, name, output })

  return {
    messages: [{ role: 'tool', tool_call_id: call?.id ?? name, name, content: output }],
    toolCalls: [{ name, args, output }],
    cursor: state.cursor + 1
  }
}

export function afterExecute(state) {
  const total = currentCalls(state).length
  if (state.cursor < total) return 'prepare'
  return state.executedThisRound === 0 ? 'converge' : 'think'
}

// ---- 节点 4：整轮都是重复调用时的收敛（不带工具再问一次） ----
export async function convergeNode(state, config) {
  const { threadId, agentId, onEvent } = ctx(config)
  const final = await chat(
    [...state.messages, { role: 'user', content: '请停止调用工具，直接基于上面的工具结果用中文给出结论。' }],
    undefined,
    state.model,
    { onToken: (text) => onEvent({ type: 'token', agentId, text }) }
  )
  const answer = normalizeAnswer(final.content)
  onEvent({ type: 'assistant', agentId, text: answer })
  audit({
    runId: threadId,
    event: 'run_end',
    ok: true,
    agent: agentId,
    answer: clip(answer),
    steps: state.step + 1,
    toolCalls: state.toolCalls.length,
    note: '重复调用收敛'
  })
  return {
    messages: [{ role: 'assistant', content: final.content ?? '', name: agentId }],
    answer,
    status: 'done'
  }
}
