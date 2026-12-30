import { app, BrowserWindow, ipcMain, shell } from 'electron'
import { spawn, type ChildProcess } from 'node:child_process'
import { join, resolve } from 'node:path'
import log from 'electron-log/main'

import { applyGitAction, applyGitActionAll, listChangedFiles, readFileDiff } from './git-diff'
import { BrowserTabs } from './browser-tabs'

// 架构红线：Electron 主进程只做「转发 + 展示」，绝不执行 Agent 生成的命令。
// 所有命令执行都在 WSL2 -> guest VM 内完成（见 mcp/server.js）。
// 这里只负责：检查参数 -> 把请求交给独立的内核子进程 -> 把内核事件转发给渲染层。

const VNC_BASE = process.env.AW_VNC_URL ?? 'http://localhost:6080/vnc.html'
const VNC_PASS = process.env.AW_VNC_PASS ?? 'awvnc123'
const GATEWAY = process.env.AW_GATEWAY_URL ?? 'http://127.0.0.1:4000'

// M02：把内置浏览器（每个标签都是独立 page target）暴露到本机 CDP，MCP 的 browser_* 工具靠它
// 操作真实页面。只监听回环地址，不对外暴露；AW_CDP_PORT=off 可关闭。
const CDP_PORT = process.env.AW_CDP_PORT ?? '9222'
if (CDP_PORT !== 'off') app.commandLine.appendSwitch('remote-debugging-port', CDP_PORT)

// 内核宿主进程（与 Electron 完全分离，主进程不 import 它，避免把执行逻辑带进 Electron）
// 打包态的机器上不一定装了 Node：用 Electron 自带的 Node（ELECTRON_RUN_AS_NODE）跑内核与 vm-cli，
// 让安装包自包含；开发态仍用系统 node，行为不变（AW_NODE 可强制指定解释器）。
const USE_BUNDLED_NODE = app.isPackaged && !process.env.AW_NODE
const NODE_BIN = process.env.AW_NODE ?? (USE_BUNDLED_NODE ? process.execPath : 'node')
const NODE_ENV_EXTRA: NodeJS.ProcessEnv = USE_BUNDLED_NODE ? { ELECTRON_RUN_AS_NODE: '1' } : {}
const AGENT_CORE_DIR = resolve(__dirname, '../../../agent-core')
const AGENT_HOST = join(AGENT_CORE_DIR, 'host.js')
const MAX_MESSAGE = 4000

let mainWindow: BrowserWindow | null = null
let browserTabs: BrowserTabs | null = null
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
    browserTabs?.destroy()
    browserTabs = null
    mainWindow = null
  })

  browserTabs = new BrowserTabs(mainWindow)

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
let threadsCache: unknown[] = []
const threadWaiters: Array<(list: unknown[]) => void> = []
/** 本次启动的时间戳，用来保证 thread_id 跨重启不撞（落盘 checkpointer 会接着旧线程跑） */
const launchStamp = Date.now().toString(36)

function ensureAgent(): ChildProcess {
  if (agentProc) return agentProc

  const proc = spawn(NODE_BIN, [AGENT_HOST], {
    cwd: AGENT_CORE_DIR,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    env: { ...process.env, ...NODE_ENV_EXTRA }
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
          threadId?: string
          event?: unknown
          interrupt?: unknown
          result?: unknown
          message?: string
          requestId?: string
          tool?: string
          args?: unknown
          reason?: string
          list?: unknown
        }
        // interrupted 只是「图暂停了」，任务还没结束，busy 保持为 true
        if (msg.type === 'done' || msg.type === 'error') busy = false

        // 高危命令审批：单独走一条通道，由渲染层弹窗询问用户
        if (msg.type === 'approval_request') {
          log.info('审批请求:', msg.tool, JSON.stringify(msg.args ?? {}).slice(0, 160))
          mainWindow?.webContents.send('aw:approval-request', {
            requestId: msg.requestId,
            threadId: msg.threadId,
            tool: msg.tool,
            args: msg.args,
            reason: msg.reason
          })
          // 注意：这里必须 continue 而不是 return——同一批 chunk 里常常紧跟 done，
          // return 会把剩余缓冲行丢掉（实测导致「跑完了但界面一直显示运行中」）
          continue
        }

        // 第二步：线程快照（重启后界面靠它看到「上次停在哪个审批上」）
        if (msg.type === 'threads') {
          threadsCache = (msg.list as unknown[]) ?? []
          const waiters = threadWaiters.splice(0)
          waiters.forEach((fn) => fn(threadsCache))
          mainWindow?.webContents.send('aw:agent-event', { kind: 'threads', id: 'threads', threads: threadsCache })
          continue
        }

        // 内核用 type 区分消息种类，渲染层统一用 kind，这里做一次映射
        mainWindow?.webContents.send('aw:agent-event', {
          kind: msg.type,
          id: msg.id,
          threadId: msg.threadId,
          event: msg.event,
          interrupt: msg.interrupt,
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

// 任务 VM 动作交给独立 CLI 进程执行：它 import 的 mcp/vm-ops.js 与 MCP 的 vm_* 工具是同一份实现，
// 主进程只做参数检查与转发，不自己拼 libvirt 命令（护栏不存在第二份）。
const VM_CLI = resolve(__dirname, '../../../mcp/vm-cli.js')

function runVmCli(
  action: string,
  payload: Record<string, unknown> = {}
): Promise<{ ok: boolean; data?: unknown; error?: string }> {
  return new Promise((done) => {
    const proc = spawn(NODE_BIN, [VM_CLI, JSON.stringify({ action, ...payload })], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ...NODE_ENV_EXTRA }
    })
    let stdout = ''
    let stderr = ''
    proc.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8')
    })
    proc.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    })
    proc.on('error', (err) => done({ ok: false, error: `虚拟机操作进程启动失败：${err.message}` }))
    proc.on('close', (code) => {
      const line = stdout
        .trim()
        .split('\n')
        .filter(Boolean)
        .pop()
      try {
        done(JSON.parse(line ?? '') as { ok: boolean; data?: unknown; error?: string })
      } catch {
        log.warn('vm-cli 输出无法解析:', line?.slice(0, 200) ?? '', stderr.slice(0, 200))
        done({ ok: false, error: (stderr || stdout).trim().slice(-400) || `虚拟机操作失败（退出码 ${code}）` })
      }
    })
  })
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

  // M03：取仓库改动与单文件 diff（scope=head 对比 HEAD / scope=index 对比暂存区）
  ipcMain.handle('aw:diff-list', () => listChangedFiles())
  ipcMain.handle('aw:diff-file', (_event, relPath: unknown, scope: unknown) => {
    if (typeof relPath !== 'string') return { error: '参数类型错误' }
    return readFileDiff(relPath, scope === 'index' ? 'index' : 'head')
  })
  // M03：暂存 / 取消暂存 / 撤销（动作是枚举，路径护栏在主进程里）
  ipcMain.handle('aw:diff-action', (_event, payload: unknown) => {
    if (!payload || typeof payload !== 'object') return { error: '参数类型错误' }
    const { path, action } = payload as { path?: unknown; action?: unknown }
    if (typeof path !== 'string') return { error: '参数类型错误' }
    if (action !== 'stage' && action !== 'unstage' && action !== 'discard') return { error: '未知动作' }
    log.info('[diff] action', action, path)
    return applyGitAction(path, action)
  })
  // M03：全部暂存 / 全部撤销（只允许 stage|discard，逐个文件走同一套护栏）
  ipcMain.handle('aw:diff-action-all', (_event, action: unknown) => {
    if (action !== 'stage' && action !== 'discard') return { error: '未知动作' }
    log.info('[diff] action-all', action)
    return applyGitActionAll(action)
  })

  // M02：内置浏览器多标签（每个标签都是一个 WebContentsView）
  ipcMain.handle('aw:tab-create', (_e, url: unknown) => {
    if (!browserTabs) return { error: '窗口未就绪' }
    return browserTabs.create(typeof url === 'string' ? url : undefined)
  })
  // 面板挂载时调用：有标签就复用，只有为空才新建（防止反复进出页签累加标签）
  ipcMain.handle('aw:tab-ensure', (_e, url: unknown) => {
    if (!browserTabs) return { error: '窗口未就绪', created: false, activeId: null, tabs: [] }
    return browserTabs.ensure(typeof url === 'string' ? url : undefined)
  })
  ipcMain.handle('aw:tab-list', () => browserTabs?.list() ?? { activeId: null, tabs: [] })
  ipcMain.handle('aw:tab-close', (_e, id: unknown) => {
    if (typeof id === 'string') browserTabs?.close(id)
  })
  ipcMain.handle('aw:tab-activate', (_e, id: unknown) => {
    if (typeof id === 'string') browserTabs?.activate(id)
  })
  ipcMain.handle('aw:tab-navigate', (_e, id: unknown, url: unknown) => {
    if (typeof id !== 'string' || typeof url !== 'string') return { error: '参数类型错误' }
    return browserTabs?.navigate(id, url)
  })
  ipcMain.handle('aw:tab-action', (_e, id: unknown, kind: unknown) => {
    const allowed = ['back', 'forward', 'reload', 'stop']
    if (typeof id !== 'string' || typeof kind !== 'string' || !allowed.includes(kind)) return
    browserTabs?.action(id, kind as 'back' | 'forward' | 'reload' | 'stop')
  })
  ipcMain.handle('aw:tab-bounds', (_e, rect: unknown) => {
    if (!rect || typeof rect !== 'object') return
    const r = rect as Record<string, unknown>
    const nums = ['x', 'y', 'width', 'height'].map((k) => Number(r[k]))
    if (nums.some((n) => !Number.isFinite(n))) return
    browserTabs?.setBounds({ x: nums[0], y: nums[1], width: nums[2], height: nums[3] })
  })
  ipcMain.handle('aw:tab-panel-visible', (_e, visible: unknown) => {
    if (typeof visible === 'boolean') browserTabs?.setPanelVisible(visible)
  })
  // Agent 驱动浏览器时的临时上屏：面板不在前台也能截到真实画面，截完立刻还原
  ipcMain.handle('aw:tab-agent-overlay', (_e, needle: unknown) =>
    browserTabs?.revealForAgent(typeof needle === 'string' && needle ? needle : null) ?? {
      overlayed: false,
      activeId: null
    }
  )
  ipcMain.handle('aw:tab-agent-restore', () => {
    browserTabs?.releaseAgentReveal()
  })

  // M05：任务虚拟机生命周期（与 MCP 的 vm_* 工具共用 mcp/vm-ops.js 的校验与脚本护栏）
  ipcMain.handle('aw:vm-list', () => runVmCli('list'))
  ipcMain.handle('aw:vm-create', (_e, opts: unknown) => {
    const o = (opts ?? {}) as Record<string, unknown>
    const payload: Record<string, unknown> = {}
    if (typeof o.name === 'string' && o.name.trim()) payload.name = o.name.trim()
    if (typeof o.memoryMiB === 'number' && Number.isFinite(o.memoryMiB)) payload.memoryMiB = o.memoryMiB
    return runVmCli('create', payload)
  })
  ipcMain.handle('aw:vm-start', (_e, name: unknown) =>
    typeof name === 'string' ? runVmCli('start', { name }) : { ok: false, error: '参数类型错误' }
  )
  ipcMain.handle('aw:vm-stop', (_e, name: unknown) =>
    typeof name === 'string' ? runVmCli('stop', { name }) : { ok: false, error: '参数类型错误' }
  )
  ipcMain.handle('aw:vm-snapshot', (_e, opts: unknown) => {
    const o = (opts ?? {}) as Record<string, unknown>
    if (typeof o.name !== 'string' || typeof o.action !== 'string') return { ok: false, error: '参数类型错误' }
    const payload: Record<string, unknown> = { name: o.name, action: o.action }
    if (typeof o.snapshot === 'string' && o.snapshot) payload.snapshot = o.snapshot
    return runVmCli('snapshot', payload)
  })
  // 页签上的销毁默认只归档（purge 需显式传 true），二次确认在渲染层完成
  ipcMain.handle('aw:vm-destroy', (_e, name: unknown, purge: unknown) =>
    typeof name === 'string' ? runVmCli('destroy', { name, purge: purge === true }) : { ok: false, error: '参数类型错误' }
  )
  ipcMain.handle('aw:vm-screenshot', (_e, name: unknown) =>
    typeof name === 'string' ? runVmCli('screenshot', { name }) : { ok: false, error: '参数类型错误' }
  )

  // 审批结果：写回内核 stdin，由内核决定是否带 approved=true 重试
  ipcMain.handle('aw:approval-respond', (_e, requestId: unknown, approved: unknown, reason: unknown) => {
    if (typeof requestId !== 'string' || !agentProc?.stdin) return
    // 审批决定 = LangGraph 的 resume：写回内核后图从 interrupt 处继续
    const payload = {
      type: 'resume',
      requestId,
      approved: approved === true,
      reason: typeof reason === 'string' ? reason : undefined
    }
    try {
      agentProc.stdin.write(JSON.stringify(payload) + '\n')
      log.info('审批结果:', requestId, payload.approved ? '批准' : '拒绝')
    } catch (err) {
      log.error('审批结果写回失败:', err)
    }
  })

  // 第二步：线程快照 + 跨重启恢复（内核从落盘 checkpointer 续跑同一个 thread）
  ipcMain.handle('aw:agent-threads', async () => {
    const proc = ensureAgent()
    if (!proc.stdin) return threadsCache
    const wait = new Promise<unknown[]>((resolve) => {
      threadWaiters.push(resolve)
      // 内核没回就当拿缓存，不让界面卡住
      setTimeout(() => resolve(threadsCache), 1500)
    })
    try {
      proc.stdin.write(JSON.stringify({ type: 'threads' }) + '\n')
    } catch {
      return threadsCache
    }
    return await wait
  })

  ipcMain.handle('aw:agent-resume-thread', (_e, threadId: unknown, approved: unknown, reason: unknown) => {
    if (typeof threadId !== 'string' || !/^[A-Za-z0-9._/-]{1,80}$/.test(threadId)) return { error: 'threadId 非法' }
    if (busy) return { error: '上一条任务还在执行中' }

    const proc = ensureAgent()
    if (!proc.stdin) return { error: '内核进程不可写' }

    busy = true
    try {
      proc.stdin.write(
        JSON.stringify({
          type: 'resume',
          threadId,
          approved: approved === true,
          reason: typeof reason === 'string' ? reason : undefined
        }) + '\n'
      )
    } catch (err) {
      busy = false
      return { error: `内核写入失败：${String(err)}` }
    }
    log.info('agent resume 已下发:', threadId, approved === true ? '批准' : '拒绝')
    return { ok: true, threadId }
  })

  // 唯一的「执行」入口：只转发给内核子进程，主进程自己不跑任何命令
  ipcMain.handle('aw:agent-run', (_event, message: unknown, threadIdRaw: unknown) => {
    if (typeof message !== 'string' || !message.trim()) return { error: '消息为空' }
    if (message.length > MAX_MESSAGE) return { error: `消息过长（上限 ${MAX_MESSAGE} 字符）` }
    if (busy) return { error: '上一条任务还在执行中' }

    const proc = ensureAgent()
    if (!proc.stdin) return { error: '内核进程不可写' }

    seq += 1
    const id = `r${seq}`
    // thread_id 层级命名：task-<本次启动戳>-<序号>，将来子 agent 用 .../sub-<m>。
    // 带启动戳是为了避免「重启后又叫 task-1」撞上上一次已完成/暂停的线程（落盘 checkpointer 会接着旧状态跑）
    const threadId =
      typeof threadIdRaw === 'string' && /^[A-Za-z0-9._/-]{1,80}$/.test(threadIdRaw) ? threadIdRaw : `task-${launchStamp}-${seq}`
    busy = true
    try {
      proc.stdin.write(JSON.stringify({ id, type: 'run', message, threadId }) + '\n')
    } catch (err) {
      busy = false
      return { error: `内核写入失败：${String(err)}` }
    }
    log.info('agent run 已下发:', id, threadId, message.slice(0, 120))
    return { id, threadId }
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
