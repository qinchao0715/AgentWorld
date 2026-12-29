export {}

export interface AgentToolCall {
  name: string
  args: Record<string, unknown>
}

export type AgentEvent =
  | { type: 'mcp_connected' }
  | { type: 'tools_listed'; tools: string[] }
  | { type: 'tool_call'; name: string; args: Record<string, unknown> }
  | { type: 'tool_result'; name: string; output: string }
  | { type: 'tool_skipped'; name: string; args: Record<string, unknown> }
  | { type: 'assistant'; text: string }

export interface AgentPayload {
  kind: 'event' | 'done' | 'error'
  id: string
  event?: AgentEvent
  result?: { answer: string; model: string; toolCalls: AgentToolCall[] }
  message?: string
}

declare global {
  interface AwApi {
    vmConsoleUrl(): Promise<string>
    gatewayUrl(): Promise<string>
    health(): Promise<{ gateway: boolean }>
    agentRun(message: string): Promise<{ id: string } | { error: string }>
    onAgentEvent(cb: (payload: AgentPayload) => void): () => void
  }

  interface Window {
    aw: AwApi
  }
}
