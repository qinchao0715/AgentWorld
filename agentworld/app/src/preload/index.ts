import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'

// 只暴露最小面：查询地址与健康状态 + 一条「提交给内核」的通道。
// 渲染层拿不到任何命令执行 / 文件系统能力。
const api = {
  vmConsoleUrl: (): Promise<string> => ipcRenderer.invoke('aw:vm-console-url'),
  gatewayUrl: (): Promise<string> => ipcRenderer.invoke('aw:gateway-url'),
  health: (): Promise<{ gateway: boolean }> => ipcRenderer.invoke('aw:health'),
  agentRun: (message: string, threadId?: string): Promise<{ id: string; threadId: string } | { error: string }> =>
    ipcRenderer.invoke('aw:agent-run', message, threadId),
  agentThreads: (): Promise<unknown[]> => ipcRenderer.invoke('aw:agent-threads'),
  agentResumeThread: (
    threadId: string,
    approved: boolean,
    reason?: string
  ): Promise<{ ok?: boolean; threadId?: string; error?: string }> =>
    ipcRenderer.invoke('aw:agent-resume-thread', threadId, approved, reason),
  diffList: (): Promise<unknown> => ipcRenderer.invoke('aw:diff-list'),
  diffFile: (path: string, scope?: 'head' | 'index'): Promise<unknown> =>
    ipcRenderer.invoke('aw:diff-file', path, scope ?? 'head'),
  diffAction: (path: string, action: 'stage' | 'unstage' | 'discard'): Promise<unknown> =>
    ipcRenderer.invoke('aw:diff-action', { path, action }),
  diffActionAll: (action: 'stage' | 'discard'): Promise<unknown> =>
    ipcRenderer.invoke('aw:diff-action-all', action),
  tabCreate: (url?: string): Promise<unknown> => ipcRenderer.invoke('aw:tab-create', url),
  tabEnsure: (url?: string): Promise<unknown> => ipcRenderer.invoke('aw:tab-ensure', url),
  tabList: (): Promise<unknown> => ipcRenderer.invoke('aw:tab-list'),
  tabClose: (id: string): Promise<void> => ipcRenderer.invoke('aw:tab-close', id),
  tabActivate: (id: string): Promise<void> => ipcRenderer.invoke('aw:tab-activate', id),
  tabNavigate: (id: string, url: string): Promise<unknown> => ipcRenderer.invoke('aw:tab-navigate', id, url),
  tabAction: (id: string, kind: 'back' | 'forward' | 'reload' | 'stop'): Promise<void> =>
    ipcRenderer.invoke('aw:tab-action', id, kind),
  tabSetBounds: (rect: { x: number; y: number; width: number; height: number }): Promise<void> =>
    ipcRenderer.invoke('aw:tab-bounds', rect),
  tabSetPanelVisible: (visible: boolean): Promise<void> =>
    ipcRenderer.invoke('aw:tab-panel-visible', visible),
  // Agent 截图时临时把标签上屏（只有 MCP 工具会用到，渲染层不调用）
  tabAgentOverlay: (needle?: string | null): Promise<{ overlayed: boolean; activeId: string | null }> =>
    ipcRenderer.invoke('aw:tab-agent-overlay', needle ?? null),
  tabAgentRestore: (): Promise<void> => ipcRenderer.invoke('aw:tab-agent-restore'),
  vmList: (): Promise<unknown> => ipcRenderer.invoke('aw:vm-list'),
  vmCreate: (opts: { name?: string; memoryMiB?: number }): Promise<unknown> =>
    ipcRenderer.invoke('aw:vm-create', opts),
  vmStart: (name: string): Promise<unknown> => ipcRenderer.invoke('aw:vm-start', name),
  vmStop: (name: string): Promise<unknown> => ipcRenderer.invoke('aw:vm-stop', name),
  vmSnapshot: (opts: {
    name: string
    action: 'create' | 'list' | 'revert' | 'delete'
    snapshot?: string
  }): Promise<unknown> => ipcRenderer.invoke('aw:vm-snapshot', opts),
  vmDestroy: (name: string, purge = false): Promise<unknown> => ipcRenderer.invoke('aw:vm-destroy', name, purge),
  vmScreenshot: (name: string): Promise<unknown> => ipcRenderer.invoke('aw:vm-screenshot', name),
  onTabEvent: (cb: (payload: unknown) => void): (() => void) => {
    const handler = (_event: IpcRendererEvent, payload: unknown): void => cb(payload)
    ipcRenderer.on('aw:tab-event', handler)
    return () => {
      ipcRenderer.removeListener('aw:tab-event', handler)
    }
  },
  approvalRespond: (requestId: string, approved: boolean, reason?: string): Promise<void> =>
    ipcRenderer.invoke('aw:approval-respond', requestId, approved, reason),
  onApprovalRequest: (cb: (payload: unknown) => void): (() => void) => {
    const handler = (_event: IpcRendererEvent, payload: unknown): void => cb(payload)
    ipcRenderer.on('aw:approval-request', handler)
    return () => {
      ipcRenderer.removeListener('aw:approval-request', handler)
    }
  },
  onAgentEvent: (cb: (payload: unknown) => void): (() => void) => {
    const handler = (_event: IpcRendererEvent, payload: unknown): void => cb(payload)
    ipcRenderer.on('aw:agent-event', handler)
    return () => {
      ipcRenderer.removeListener('aw:agent-event', handler)
    }
  }
}

contextBridge.exposeInMainWorld('aw', api)

export type AwApi = typeof api
