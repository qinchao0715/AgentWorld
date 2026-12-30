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

export interface ChangedFile {
  path: string
  index: string
  working: string
}

export interface DiffListResult {
  root?: string
  files?: ChangedFile[]
  error?: string
}

export interface FileDiff {
  path: string
  original: string
  modified: string
  deleted: boolean
  truncated: boolean
  error?: string
}

export interface BrowserTabInfo {
  id: string
  url: string
  title: string
}

export type TabEvent =
  | { type: 'tabs'; activeId: string | null; tabs: BrowserTabInfo[] }
  | { type: 'navigate'; id: string; url: string; canGoBack: boolean; canGoForward: boolean }
  | { type: 'loading'; id: string; loading: boolean; canGoBack?: boolean; canGoForward?: boolean }
  | { type: 'failed'; id: string; code: number; desc: string; url: string }

export interface ApprovalRequest {
  requestId: string
  tool: string
  args: Record<string, unknown>
  reason: string
}

export interface ApprovalRecord extends ApprovalRequest {
  approved: boolean
  at: number
}

declare global {
  interface AwApi {
    vmConsoleUrl(): Promise<string>
    gatewayUrl(): Promise<string>
    health(): Promise<{ gateway: boolean }>
    agentRun(message: string): Promise<{ id: string } | { error: string }>
    onAgentEvent(cb: (payload: AgentPayload) => void): () => void
    diffList(): Promise<DiffListResult>
    diffFile(path: string): Promise<FileDiff>
    tabCreate(url?: string): Promise<{ id?: string; error?: string }>
    tabEnsure(
      url?: string
    ): Promise<{ id?: string; error?: string; created: boolean; activeId: string | null; tabs: BrowserTabInfo[] }>
    tabList(): Promise<{ activeId: string | null; tabs: BrowserTabInfo[] }>
    tabClose(id: string): Promise<void>
    tabActivate(id: string): Promise<void>
    tabNavigate(id: string, url: string): Promise<{ error?: string } | void>
    tabAction(id: string, kind: 'back' | 'forward' | 'reload' | 'stop'): Promise<void>
    tabSetBounds(rect: { x: number; y: number; width: number; height: number }): Promise<void>
    tabSetPanelVisible(visible: boolean): Promise<void>
    onTabEvent(cb: (payload: TabEvent) => void): () => void
    approvalRespond(requestId: string, approved: boolean, reason?: string): Promise<void>
    onApprovalRequest(cb: (payload: ApprovalRequest) => void): () => void
  }

  interface Window {
    aw: AwApi
  }
}
