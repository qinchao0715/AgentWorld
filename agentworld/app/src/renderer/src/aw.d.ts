export {}

export interface AgentToolCall {
  name: string
  args: Record<string, unknown>
}

export type AgentEvent = { agentId?: string } & (
  | { type: 'mcp_connected' }
  | { type: 'tools_listed'; tools: string[] }
  | { type: 'tool_call'; name: string; args: Record<string, unknown> }
  | { type: 'tool_result'; name: string; output: string }
  | { type: 'tool_skipped'; name: string; args: Record<string, unknown> }
  | { type: 'token'; text: string }
  | { type: 'assistant'; text: string }
  | { type: 'approval_pending'; tool: string; args: Record<string, unknown>; reason: string }
  | { type: 'approval_decided'; tool: string; approved: boolean }
  | { type: 'approval_timeout'; tool: string }
  | ({ type: 'transfer_progress' } & TransferProgress)
)

/** 第二步：一个 thread 的状态快照（落盘在 agentworld/logs/threads.json） */
export interface ThreadInfo {
  threadId: string
  status: 'running' | 'paused' | 'done' | 'error' | 'orphaned'
  agentId?: string
  model?: string
  tool?: string
  args?: Record<string, unknown>
  reason?: string
  message?: string
  answer?: string
  error?: string
  at?: number
}

/** M01：rsync 传输的实时进度（由 MCP 通知经内核转发） */
export interface TransferProgress {
  id: string
  direction: 'upload' | 'download'
  phase: 'start' | 'progress' | 'done' | 'error'
  file: string
  index: number
  files: number
  sent: number
  totalBytes: number
  pct: number
}

export interface AgentPayload {
  kind: 'event' | 'done' | 'error' | 'interrupted' | 'threads'
  id: string
  threadId?: string
  event?: AgentEvent
  interrupt?: { requestId: string; tool: string; args: Record<string, unknown>; reason: string }
  /** kind = 'threads' 时的线程快照 */
  threads?: ThreadInfo[]
  result?: { answer: string; model: string; toolCalls: AgentToolCall[] }
  message?: string
}

export interface ChangedFile {
  path: string
  index: string
  working: string
  staged: boolean
  additions: number
  deletions: number
}

export interface DiffTotals {
  additions: number
  deletions: number
}

export interface DiffListResult {
  root?: string
  files?: ChangedFile[]
  totals?: DiffTotals
  error?: string
}

export type DiffScope = 'head' | 'index'
export type GitAction = 'stage' | 'unstage' | 'discard'

export interface FileDiff {
  path: string
  scope: DiffScope
  original: string
  modified: string
  deleted: boolean
  truncated: boolean
  error?: string
}

export interface GitActionResult {
  ok?: true
  action?: GitAction
  path?: string
  ms?: number
  error?: string
}

export interface GitActionAllResult {
  ok?: true
  action?: 'stage' | 'discard'
  count?: number
  failed?: number
  ms?: number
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
  /** 发起这次审批的线程（task-x / 将来 task-x/sub-m） */
  threadId?: string
  tool: string
  args: Record<string, unknown>
  reason: string
}

export interface ApprovalRecord extends ApprovalRequest {
  approved: boolean
  at: number
}

export interface VmInfo {
  name: string
  state: string
  ip: string
  managed: boolean
  main: boolean
  disk: string
}

export interface VmReply<T = unknown> {
  ok: boolean
  data?: T
  error?: string
}

declare global {
  interface AwApi {
    vmConsoleUrl(): Promise<string>
    gatewayUrl(): Promise<string>
    health(): Promise<{ gateway: boolean }>
    agentRun(message: string, threadId?: string): Promise<{ id: string; threadId: string } | { error: string }>
    agentThreads(): Promise<ThreadInfo[]>
    agentResumeThread(threadId: string, approved: boolean, reason?: string): Promise<{ ok?: boolean; threadId?: string; error?: string }>
    onAgentEvent(cb: (payload: AgentPayload) => void): () => void
    diffList(): Promise<DiffListResult>
    diffFile(path: string, scope?: DiffScope): Promise<FileDiff>
    diffAction(path: string, action: GitAction): Promise<GitActionResult>
    diffActionAll(action: 'stage' | 'discard'): Promise<GitActionAllResult>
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
    tabAgentOverlay(needle?: string | null): Promise<{ overlayed: boolean; activeId: string | null }>
    tabAgentRestore(): Promise<void>
    vmList(): Promise<VmReply<VmInfo[]>>
    vmCreate(opts: { name?: string; memoryMiB?: number }): Promise<
      VmReply<{ name: string; ip: string; mac: string; vnc: string; disk: string; ms: number }>
    >
    vmStart(name: string): Promise<VmReply<{ already: boolean }>>
    vmStop(name: string): Promise<VmReply<{ already: boolean; mode: string; ms: number }>>
    vmSnapshot(opts: {
      name: string
      action: 'create' | 'list' | 'revert' | 'delete'
      snapshot?: string
    }): Promise<VmReply<{ ms: number; out: string }>>
    vmDestroy(name: string, purge?: boolean): Promise<
      VmReply<{ ms: number; purge: boolean; archive: string | null; out: string }>
    >
    vmScreenshot(name: string): Promise<
      VmReply<{ file: string; bytes: number; size: { width: number; height: number } | null }>
    >
    onTabEvent(cb: (payload: TabEvent) => void): () => void
    approvalRespond(requestId: string, approved: boolean, reason?: string): Promise<void>
    onApprovalRequest(cb: (payload: ApprovalRequest) => void): () => void
  }

  interface Window {
    aw: AwApi
  }
}
