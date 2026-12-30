import { BrowserWindow, WebContentsView, shell } from 'electron'
import { randomUUID } from 'node:crypto'

// M02：内置浏览器多标签。
// 每个标签是一个 WebContentsView，覆盖在渲染层上方；渲染层只负责画标签条/地址栏，
// 并把内容区的矩形坐标上报给这里做布局。
// 安全：每个 view 都开 sandbox + contextIsolation，禁用 nodeIntegration，只允许 http/https。

interface Tab {
  id: string
  view: WebContentsView
  attached: boolean
  url: string
  title: string
}

interface Rect {
  x: number
  y: number
  width: number
  height: number
}

const DEFAULT_URL = 'https://www.bing.com'

function normalizeUrl(input: string): string | null {
  const raw = input.trim()
  if (!raw) return null
  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw) ? raw : `https://${raw}`
  try {
    const url = new URL(withScheme)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    return url.toString()
  } catch {
    return null
  }
}

export class BrowserTabs {
  private tabs = new Map<string, Tab>()
  private activeId: string | null = null
  private bounds: Rect = { x: 0, y: 0, width: 0, height: 0 }
  private panelVisible = false
  /**
   * Agent 驱动浏览器时的「临时上屏」：面板不在前台时也能拿到真实合成面（截图 / 点击需要）。
   * 与 panelVisible 分开记，释放时只撤掉自己那层，不动用户当前所在页签的状态。
   */
  private agentOverlay = false
  private overlayBounds: Rect = { x: 0, y: 0, width: 0, height: 0 }

  constructor(private readonly win: BrowserWindow) {}

  private emit(payload: Record<string, unknown>): void {
    if (this.win.isDestroyed()) return
    this.win.webContents.send('aw:tab-event', payload)
  }

  private snapshot(): void {
    this.emit({
      type: 'tabs',
      activeId: this.activeId,
      tabs: [...this.tabs.values()].map((t) => ({ id: t.id, url: t.url, title: t.title }))
    })
  }

  create(input?: string): { id: string } | { error: string } {
    const url = normalizeUrl(input ?? DEFAULT_URL)
    if (!url) return { error: '只支持 http/https 地址' }

    const view = new WebContentsView({
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true
      }
    })

    const id = randomUUID()
    const tab: Tab = { id, view, attached: false, url, title: url }
    this.tabs.set(id, tab)

    const wc = view.webContents

    // 外链一律交给系统浏览器，不在内置浏览器里弹窗
    wc.setWindowOpenHandler(({ url: target }) => {
      void shell.openExternal(target)
      return { action: 'deny' }
    })

    wc.on('did-navigate', (_e, current) => {
      tab.url = current
      this.emit({ type: 'navigate', id, url: current, canGoBack: wc.navigationHistory.canGoBack(), canGoForward: wc.navigationHistory.canGoForward() })
      this.snapshot()
    })
    wc.on('did-navigate-in-page', (_e, current) => {
      tab.url = current
      this.emit({ type: 'navigate', id, url: current, canGoBack: wc.navigationHistory.canGoBack(), canGoForward: wc.navigationHistory.canGoForward() })
    })
    wc.on('page-title-updated', (_e, title) => {
      tab.title = title
      this.snapshot()
    })
    wc.on('did-start-loading', () => this.emit({ type: 'loading', id, loading: true }))
    wc.on('did-stop-loading', () =>
      this.emit({
        type: 'loading',
        id,
        loading: false,
        canGoBack: wc.navigationHistory.canGoBack(),
        canGoForward: wc.navigationHistory.canGoForward()
      })
    )
    wc.on('did-fail-load', (_e, code, desc, failedUrl) => {
      this.emit({ type: 'failed', id, code, desc, url: failedUrl })
    })

    void wc.loadURL(url)

    this.activeId = id
    this.applyLayout()
    this.snapshot()
    return { id }
  }

  /** 当前标签快照（供面板挂载时恢复，不创建任何东西） */
  list(): { activeId: string | null; tabs: { id: string; url: string; title: string }[] } {
    return {
      activeId: this.activeId,
      tabs: [...this.tabs.values()].map((t) => ({ id: t.id, url: t.url, title: t.title }))
    }
  }

  /**
   * 面板挂载时调用：已有标签就复用（并回发快照），只有标签为空才新建。
   * 旧实现由渲染层组件内的 ref 判断「首次」，组件卸载后 ref 重置，导致每进一次浏览器页签就多一个标签。
   */
  ensure(input?: string): { id?: string; error?: string; created: boolean; activeId: string | null; tabs: { id: string; url: string; title: string }[] } {
    if (this.tabs.size > 0) {
      if (this.activeId) this.activate(this.activeId)
      else this.snapshot()
      return { created: false, ...this.list() }
    }
    const created = this.create(input)
    if ('error' in created) return { error: created.error, created: false, activeId: this.activeId, tabs: [] }
    return { id: created.id, created: true, ...this.list() }
  }

  close(id: string): void {
    const tab = this.tabs.get(id)
    if (!tab) return
    this.detach(tab)
    tab.view.webContents.close()
    this.tabs.delete(id)

    if (this.activeId === id) {
      this.activeId = this.tabs.keys().next().value ?? null
    }
    this.applyLayout()
    this.snapshot()
  }

  activate(id: string): void {
    if (!this.tabs.has(id)) return
    this.activeId = id
    this.applyLayout()
    this.snapshot()
  }

  navigate(id: string, input: string): { error: string } | void {
    const tab = this.tabs.get(id)
    if (!tab) return { error: '标签不存在' }
    const url = normalizeUrl(input)
    if (!url) return { error: '只支持 http/https 地址' }
    void tab.view.webContents.loadURL(url)
  }

  action(id: string, kind: 'back' | 'forward' | 'reload' | 'stop'): void {
    const tab = this.tabs.get(id)
    if (!tab) return
    const wc = tab.view.webContents
    const history = wc.navigationHistory
    if (kind === 'back' && history.canGoBack()) history.goBack()
    if (kind === 'forward' && history.canGoForward()) history.goForward()
    if (kind === 'reload') wc.reload()
    if (kind === 'stop') wc.stop()
  }

  setBounds(rect: Rect): void {
    this.bounds = rect
    this.applyLayout()
  }

  /** 切到别的页签时把 WebContentsView 全部摘掉，否则它会盖住渲染层 */
  setPanelVisible(visible: boolean): void {
    this.panelVisible = visible
    this.applyLayout()
  }

  /** 按 URL/标题片段选中标签；返回命中的 id（没命中就保持当前活动标签） */
  private activateMatch(needle?: string | null): string | null {
    if (!needle) return this.activeId
    const n = needle.toLowerCase()
    for (const tab of this.tabs.values()) {
      if (tab.url.toLowerCase().includes(n) || tab.title.toLowerCase().includes(n)) {
        this.activeId = tab.id
        return tab.id
      }
    }
    return this.activeId
  }

  /**
   * Agent 侧（MCP 的 browser_* 工具）临时把目标标签挂到窗口上：面板不在前台时也能截到真实画面。
   * 只有「面板在前台且拿到了有效矩形」才算已经可见（返回 overlayed=false）；
   * 其余情况一律铺满内容区并返回 true，由调用方动作结束后 releaseAgentReveal。
   */
  revealForAgent(needle?: string | null): { overlayed: boolean; activeId: string | null } {
    const id = this.activateMatch(needle)
    if (this.tabs.size === 0) return { overlayed: false, activeId: id }
    if (this.panelVisible && this.bounds.width > 0 && this.bounds.height > 0) {
      this.snapshot()
      return { overlayed: false, activeId: id }
    }
    const { width, height } = this.win.getContentBounds()
    this.overlayBounds = { x: 0, y: 0, width, height }
    this.agentOverlay = true
    this.applyLayout()
    this.snapshot()
    return { overlayed: true, activeId: id }
  }

  /** 撤掉 Agent 的临时上屏（幂等） */
  releaseAgentReveal(): void {
    if (!this.agentOverlay) return
    this.agentOverlay = false
    this.applyLayout()
  }

  private detach(tab: Tab): void {
    if (!tab.attached) return
    this.win.contentView.removeChildView(tab.view)
    tab.attached = false
  }

  private applyLayout(): void {
    const active = this.activeId ? this.tabs.get(this.activeId) : null

    for (const tab of this.tabs.values()) {
      if (tab !== active) this.detach(tab)
    }

    if (!active) return

    // 面板在前台且拿到有效矩形 → 用面板矩形；否则 Agent 临时上屏 → 铺满内容区；都没有就不挂
    const panelRectOk = this.panelVisible && this.bounds.width > 0 && this.bounds.height > 0
    const rect = panelRectOk ? this.bounds : this.overlayBounds
    const visible = panelRectOk || this.agentOverlay
    const { width, height } = rect
    if (!visible || width <= 0 || height <= 0) {
      this.detach(active)
      return
    }

    if (!active.attached) {
      this.win.contentView.addChildView(active.view)
      active.attached = true
    }
    active.view.setBounds({
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      width: Math.round(width),
      height: Math.round(height)
    })
  }

  destroy(): void {
    for (const tab of this.tabs.values()) {
      this.detach(tab)
      if (!tab.view.webContents.isDestroyed()) tab.view.webContents.close()
    }
    this.tabs.clear()
    this.activeId = null
  }
}
