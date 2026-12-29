import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'

// 只暴露最小面：查询地址与健康状态 + 一条「提交给内核」的通道。
// 渲染层拿不到任何命令执行 / 文件系统能力。
const api = {
  vmConsoleUrl: (): Promise<string> => ipcRenderer.invoke('aw:vm-console-url'),
  gatewayUrl: (): Promise<string> => ipcRenderer.invoke('aw:gateway-url'),
  health: (): Promise<{ gateway: boolean }> => ipcRenderer.invoke('aw:health'),
  agentRun: (message: string): Promise<{ id: string } | { error: string }> =>
    ipcRenderer.invoke('aw:agent-run', message),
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
