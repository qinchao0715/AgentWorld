// 审计留痕（硬约束 6）：把模型决策链、工具调用、审批动作写成 JSONL。
// 与 mcp-server.log 的分工：那份记「工具怎么执行」，这份记「模型为什么这么调、用户批没批」。
import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const LOG_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'logs')
export const AUDIT_FILE = join(LOG_DIR, 'audit.log')

export function audit(entry) {
  try {
    mkdirSync(LOG_DIR, { recursive: true })
    appendFileSync(AUDIT_FILE, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n', 'utf8')
  } catch {
    // 审计写失败不阻断主流程
  }
}

/** 截断过长文本，避免把整段 stdout 灌进审计文件 */
export function clip(value, max = 800) {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? null)
  if (!text) return ''
  return text.length > max ? `${text.slice(0, max)}…(共 ${text.length} 字符)` : text
}
