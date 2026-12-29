// Agent 内核命令行入口：node cli.js "你的指令"
// 默认使用本地 Ollama 模型（local-qwen2.5-7b），不消耗商用额度。
import { runAgent, DEFAULT_MODEL } from './index.js'

const message = process.argv.slice(2).join(' ').trim()
if (!message) {
  console.error('用法: node cli.js "你的指令"')
  process.exit(2)
}

const model = process.env.AW_MODEL ?? DEFAULT_MODEL
console.log(`model=${model}\nuser> ${message}\n`)

const started = Date.now()
const result = await runAgent({
  message,
  model,
  onEvent: (e) => {
    if (e.type === 'tools_listed') console.log(`[mcp] 工具: ${e.tools.join(', ')}`)
    else if (e.type === 'tool_call') console.log(`[tool_call] ${e.name} ${JSON.stringify(e.args)}`)
    else if (e.type === 'tool_result') console.log(`[tool_result] ${e.name}\n${e.output}\n`)
    else if (e.type === 'assistant') console.log(`\nassistant> ${e.text}`)
  }
})

console.log(`\n--- 用时 ${Date.now() - started}ms，工具调用 ${result.toolCalls.length} 次 ---`)
