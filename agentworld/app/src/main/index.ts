import { app, BrowserWindow, ipcMain, shell } from 'electron'
import { spawn, type ChildProcess } from 'node:child_process'
import { join, resolve } from 'node:path'
import log from 'electron-log/main'

// 架构红线：Electron 主进程只做「转发 + 展示」，绝不执行 Agent 生成的命令。
// 所有命令执行都在 WSL2 -> guest VM 内完成（见 mcp/server.js）。
// 这里只负责：检查参数 -> 把请求交给独立的内核子进程 -> 把内核事件转发给渲染层。

const VNC_BASE = process.env.AW_VNC_URL ?? 'http://localhost:6080/vnc.html'
const VNC_PASS = process.env.AW_VNC_PASS ?? 'awvnc123'
const GATEWAY = process.env.AW_GATEWAY_URL ?? 'http://127.0.0.1:4000'

// 内核宿主进程（与 Electron 完全分离，主进程不 import 它，避免把执行逻辑带进 Electron）
const NODE_BIN = process.env.AW_NODE ?? 'node'
const AGENT_CORE_DIR = resolve(__dirname, '../../../agent-core')
const AGENT_HOST = join(AGENT_CORE_DIR, 'host.js')
const MAX_MESSAGE = 4000

let mainWindow: BrowserWindow | null = null
let agentProc: ChildProcess | null = null
let stdoutBuffer = ''
let busy = false
let seq = 0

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
  mainWindow.on('closed', () => {
    mainWindow = null
  })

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

/** 确保内核子进程在运行，并把它的事件按行转发给渲染层 */
function ensureAgent(): ChildProcess {
  if (agentProc) return agentProc

  const proc = spawn(NODE_BIN, [AGENT_HOST], {
    cwd: AGENT_CORE_DIR,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true
  })

  stdoutBuffer = ''

  proc.stdout?.on('data', (chunk: Buffer) => {
    stdoutBuffer += chunk.toString('utf8')
    let idx: number
    while ((idx = stdoutBuffer.indexOf('\n')) >= 0) {
      const line = stdoutBuffer.slice(0, idx).trim()
      stdoutBuffer = stdoutBuffer.slice(idx + 1)
      if (!line) continue
      try {
        const msg = JSON.parse(line) as {
          type?: string
          id?: string
          event?: unknown
          result?: unknown
          message?: string
        }
        if (msg.type === 'done' || msg.type === 'error') busy = false
        // 内核用 type 区分消息种类，渲染层统一用 kind，这里做一次映射
        mainWindow?.webContents.send('aw:agent-event', {
          kind: msg.type,
          id: msg.id,
          event: msg.event,
          result: msg.result,
          message: msg.message
        })
      } catch {
        log.warn('内核输出无法解析:', line.slice(0, 200))
      }
    }
  })

  proc.stderr?.on('data', (chunk: Buffer) => {
    const text = chunk.toString('utf8').trim()
    if (text) log.info('[agent-host]', text)
  })

  proc.on('error', (err) => {
    log.error('内核进程启动失败:', err)
    busy = false
    agentProc = null
    mainWindow?.webContents.send('aw:agent-event', {
      kind: 'error',
      id: 'spawn',
      message: `内核进程启动失败：${err.message}`
    })
  })

  proc.on('exit', (code) => {
    log.info('内核进程退出，code =', code)
    busy = false
    agentProc = null
    mainWindow?.webContents.send('aw:agent-event', {
      kind: 'error',
      id: 'exit',
      message: `内核进程意外退出（code=${code}）`
    })
  })

  agentProc = proc
  return proc
}

function stopAgent(): void {
  if (!agentProc) return
  agentProc.kill()
  agentProc = null
  busy = false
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

  // 唯一的「执行」入口：只转发给内核子进程，主进程自己不跑任何命令
  ipcMain.handle('aw:agent-run', (_event, message: unknown) => {
    if (typeof message !== 'string' || !message.trim()) return { error: '消息为空' }
    if (message.length > MAX_MESSAGE) return { error: `消息过长（上限 ${MAX_MESSAGE} 字符）` }
    if (busy) return { error: '上一条任务还在执行中' }

    const proc = ensureAgent()
    if (!proc.stdin) return { error: '内核进程不可写' }

    seq += 1
    const id = `r${seq}`
    busy = true
    try {
      proc.stdin.write(JSON.stringify({ id, type: 'run', message }) + '\n')
    } catch (err) {
      busy = false
      return { error: `内核写入失败：${String(err)}` }
    }
    log.info('agent run 已下发:', id, message.slice(0, 120))
    return { id }
  })

  createWindow()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('before-quit', stopAgent)

app.on('window-all-closed', () => {
  stopAgent()
  if (process.platform !== 'darwin') app.quit()
})
