// AgentWorld Agent 内核（纯 Node，不依赖 Electron）
//
// 职责边界：
//   1) 与 LiteLLM 网关对话，负责工具调用循环；
//   2) 通过 MCP stdio 客户端调用工具，工具的真实执行体在 guest VM（见 ../mcp/server.js）。
//   本模块自己不执行任何命令，也不持有任何模型密钥（密钥只在 litellm/.env）。
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

import { audit, clip } from './audit.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const MCP_SERVER = join(HERE, '..', 'mcp', 'server.js')

const GATEWAY = process.env.AW_GATEWAY_URL ?? 'http://127.0.0.1:4000'
// 这是 LiteLLM 的本地 master key（虚拟 key），不是任何厂商的真实密钥
const GATEWAY_KEY = process.env.AW_GATEWAY_KEY ?? 'sk-agentworld-local'
// 默认走本地 Ollama 模型，避免消耗商用额度
const DEFAULT_MODEL = process.env.AW_MODEL ?? 'local-qwen2.5-7b'
const MAX_STEPS = Number(process.env.AW_MAX_STEPS ?? 6)

const SYSTEM_PROMPT = [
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

/**
 * 小参数模型有时只回 `{}` 或空串：这时给一句明确的兜底文案，
 * 不编造内容，只提示「结果见工具卡片」。
 */
function normalizeAnswer(text) {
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
    function: {
      name: t.name,
      description: t.description ?? '',
      parameters: t.inputSchema ?? { type: 'object', properties: {} }
    }
  }))
}

async function chat(messages, tools, model) {
  const payload = { model, messages, temperature: 0.2 }
  if (tools && tools.length > 0) {
    payload.tools = tools
    payload.tool_choice = 'auto'
  }

  const res = await fetch(`${GATEWAY}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${GATEWAY_KEY}`
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(180000)
  })

  if (!res.ok) {
    const body = await res.text()
    throw new Error(`网关返回 ${res.status}: ${body.slice(0, 500)}`)
  }
  const data = await res.json()
  const message = data.choices?.[0]?.message ?? { role: 'assistant', content: '' }
  // 把 usage 挂在消息上，供审计记录模型开销
  return { ...message, _usage: data.usage ?? null }
}

function rawToolText(result) {
  const parts = (result.content ?? [])
    .filter((c) => c.type === 'text')
    .map((c) => c.text)
  return parts.join('\n') || '(工具无文本输出)'
}

/** 把 MCP 工具返回拍平成给模型看的字符串 */
function flattenToolResult(result) {
  const text = rawToolText(result)
  return result.isError ? `[工具报错]\n${text}` : text
}

/**
 * 运行一轮 Agent 任务。
 * @param {object} opts
 * @param {string} opts.message 用户输入
 * @param {string} [opts.model]
 * @param {(e:object)=>void} [opts.onEvent] 事件回调
 * @param {(req:{tool:string,args:object,reason:string})=>Promise<{approved:boolean,reason?:string}>} [opts.requestApproval]
 * @param {string} [opts.runId] 审计用的一次运行标识
 * @returns {Promise<{answer:string, toolCalls:Array, model:string}>}
 */
export async function runAgent({
  message,
  model = DEFAULT_MODEL,
  onEvent = () => {},
  requestApproval = async () => ({ approved: false, reason: '当前宿主没有提供审批通道' }),
  runId = `run-${Date.now().toString(36)}`
}) {
  const startedAt = Date.now()
  audit({ runId, event: 'run_start', model, message: clip(message, 500) })

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [MCP_SERVER],
    stderr: 'pipe',
    // 关键：SDK 默认只透传 PATH/HOME 等少数变量，AW_GUEST_IP 会被丢掉，
    // 导致 MCP 工具落到默认 guest（192.168.122.50）而不是本次任务的克隆 VM。
    env: Object.fromEntries(Object.entries(process.env).filter(([, v]) => typeof v === 'string'))
  })

  // M01：传输进度走 MCP 自定义通知（notifications/aw-transfer）。
  // Protocol.connect 会保留已存在的 onmessage 并先调用它，所以这里能旁路拿到所有消息，
  // 又不影响 SDK 自己的响应/请求分发。
  transport.onmessage = (message) => {
    if (message && typeof message === 'object' && message.method === 'notifications/aw-transfer') {
      const p = message.params ?? {}
      onEvent({
        type: 'transfer_progress',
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
  onEvent({ type: 'mcp_connected' })

  try {
    const { tools: mcpTools } = await client.listTools()
    const tools = toOpenAiTools(mcpTools)
    onEvent({ type: 'tools_listed', tools: mcpTools.map((t) => t.name) })

    /** @type {Array<object>} */
    const messages = [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: message }
    ]
    const toolCalls = []
    // 相同工具 + 相同参数的第二次调用直接跳过：小参数模型容易陷入「查完还查」的循环
    const seen = new Map()

    for (let step = 0; step < MAX_STEPS; step++) {
      const assistant = await chat(messages, tools, model)
      const calls = assistant.tool_calls ?? []

      audit({
        runId,
        event: 'model_response',
        step,
        content: clip(assistant.content, 500),
        toolCalls: calls.map((c) => ({ name: c.function?.name ?? '', args: clip(c.function?.arguments, 300) })),
        usage: assistant._usage ?? null
      })

      if (calls.length === 0) {
        const answer = normalizeAnswer(assistant.content)
        onEvent({ type: 'assistant', text: answer })
        audit({ runId, event: 'run_end', ok: true, answer: clip(answer), steps: step + 1, toolCalls: toolCalls.length, ms: Date.now() - startedAt })
        return { answer, toolCalls, model }
      }

      messages.push({ role: 'assistant', content: assistant.content ?? '', tool_calls: calls })

      let executed = 0
      for (const call of calls) {
        const name = call.function?.name ?? ''
        let args = {}
        try {
          args = call.function?.arguments ? JSON.parse(call.function.arguments) : {}
        } catch {
          args = {}
        }

        const key = `${name}:${JSON.stringify(args)}`
        const hits = seen.get(key) ?? 0
        if (hits > 0) {
          const skip = `[跳过重复调用] 参数完全相同的 ${name} 已经执行过，结果见前文，请直接基于已有结果回答。`
          onEvent({ type: 'tool_skipped', name, args })
          messages.push({ role: 'tool', tool_call_id: call.id, content: skip })
          continue
        }
        seen.set(key, hits + 1)
        executed++

        onEvent({ type: 'tool_call', name, args })
        const toolStarted = Date.now()

        // 硬约束 4 的边界在可信侧（本进程）：模型自带的 approved 一律丢掉，
        // 只有用户真的点了「批准」之后，才在重试时由这里补上。
        const callArgs = { ...args }
        delete callArgs.approved
        if ('approved' in args) {
          audit({ runId, event: 'approval_stripped', tool: name, note: '模型自带的 approved 标记已丢弃' })
        }

        let output
        let isError = false
        try {
          let result = await client.callTool({ name, arguments: callArgs })
          let raw = rawToolText(result)

          // MCP 侧判定「需要用户确认」：弹窗询问，批准后才带 approved=true 重试
          if (result.isError && raw.startsWith('NEED_APPROVAL:')) {
            const reason = raw.slice('NEED_APPROVAL:'.length).trim()
            onEvent({ type: 'approval_pending', tool: name, args, reason })
            audit({ runId, event: 'approval_request', tool: name, args: clip(args, 400), reason })

            const decision = await requestApproval({ tool: name, args, reason })

            audit({
              runId,
              event: 'approval_decision',
              tool: name,
              approved: decision.approved === true,
              decidedBy: 'user',
              reason: clip(decision.reason ?? '', 200)
            })
            onEvent({ type: 'approval_decided', tool: name, approved: decision.approved === true })

            if (decision.approved === true) {
              result = await client.callTool({ name, arguments: { ...callArgs, approved: true } })
              raw = rawToolText(result)
              output = flattenToolResult(result)
              isError = result.isError === true
            } else {
              output = `[用户拒绝] 该操作未执行。${decision.reason ?? ''}`.trim()
              isError = true
            }
          } else {
            output = flattenToolResult(result)
            isError = result.isError === true
          }
        } catch (err) {
          output = `[工具调用失败] ${err.message}`
          isError = true
        }

        audit({
          runId,
          event: 'tool_result',
          tool: name,
          args: clip(args, 400),
          output: clip(output),
          isError,
          ms: Date.now() - toolStarted
        })

        toolCalls.push({ name, args, output })
        onEvent({ type: 'tool_result', name, output })
        messages.push({ role: 'tool', tool_call_id: call.id, content: output })
      }

      // 整轮都是重复调用：模型卡住了，强制不带工具收尾
      if (executed === 0) {
        const final = await chat(
          [...messages, { role: 'user', content: '请停止调用工具，直接基于上面的工具结果用中文给出结论。' }],
          undefined,
          model
        )
        const answer = normalizeAnswer(final.content)
        onEvent({ type: 'assistant', text: answer })
        audit({ runId, event: 'run_end', ok: true, answer: clip(answer), steps: step + 1, toolCalls: toolCalls.length, ms: Date.now() - startedAt, note: '重复调用收敛' })
        return { answer, toolCalls, model }
      }
    }

    const fallback = '已达到工具调用步数上限，任务未完成。'
    onEvent({ type: 'assistant', text: fallback })
    audit({ runId, event: 'run_end', ok: false, answer: fallback, toolCalls: toolCalls.length, ms: Date.now() - startedAt })
    return { answer: fallback, toolCalls, model }
  } finally {
    await client.close()
  }
}

export { GATEWAY, DEFAULT_MODEL }
