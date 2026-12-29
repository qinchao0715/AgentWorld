import { contextBridge, ipcRenderer } from 'electron'

// 只暴露最小面：查询地址与健康状态，不暴露任何命令执行 / 文件系统能力
const api = {
  vmConsoleUrl: (): Promise<string> => ipcRenderer.invoke('aw:vm-console-url'),
  gatewayUrl: (): Promise<string> => ipcRenderer.invoke('aw:gateway-url'),
  health: (): Promise<{ gateway: boolean }> => ipcRenderer.invoke('aw:health')
}

contextBridge.exposeInMainWorld('aw', api)

export type AwApi = typeof api
