import { app, BrowserWindow, ipcMain, shell } from 'electron'
import { join } from 'node:path'
import log from 'electron-log/main'

// 架构红线：Electron 主进程只做「转发 + 展示」，绝不执行 Agent 生成的命令。
// 所有命令执行都在 WSL2 -> guest VM 内完成（见 runtime / mcp）。

const VNC_BASE = process.env.AW_VNC_URL ?? 'http://localhost:6080/vnc.html'
const VNC_PASS = process.env.AW_VNC_PASS ?? 'awvnc123'
const GATEWAY = process.env.AW_GATEWAY_URL ?? 'http://127.0.0.1:4000'

let mainWindow: BrowserWindow | null = null

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1024,
    minHeight: 720,
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  })

  mainWindow.on('ready-to-show', () => mainWindow?.show())

  // 外链一律交给系统浏览器，不在应用内打开
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url)
    return { action: 'deny' }
  })

  if (process.env.ELECTRON_RENDERER_URL) {
    void mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    void mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

app.whenReady().then(() => {
  log.initialize()
  log.info('agentworld 启动')

  // 渲染进程只能拿到「地址」，拿不到任何执行能力
  ipcMain.handle('aw:vm-console-url', () => {
    const url = new URL(VNC_BASE)
    url.searchParams.set('autoconnect', '1')
    url.searchParams.set('password', VNC_PASS)
    url.searchParams.set('resize', 'scale')
    return url.toString()
  })
  ipcMain.handle('aw:gateway-url', () => GATEWAY)
  ipcMain.handle('aw:health', async () => {
    try {
      const res = await fetch(`${GATEWAY}/health/liveliness`, { signal: AbortSignal.timeout(3000) })
      return { gateway: res.status === 200 }
    } catch {
      return { gateway: false }
    }
  })

  createWindow()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
