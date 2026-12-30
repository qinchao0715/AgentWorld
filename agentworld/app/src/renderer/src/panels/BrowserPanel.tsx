import { ChevronLeft, ChevronRight, Plus, RotateCw, Square, X } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'

import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/utils'
import type { BrowserTabInfo, TabEvent } from '@/aw'

/**
 * 内置浏览器：标签条与地址栏由 React 画，真正的页面由主进程的 WebContentsView 覆盖在
 * 下面这块占位区域上（原生层永远盖在渲染层之上，所以工具栏必须放在它外面）。
 */
export function BrowserPanel(): React.JSX.Element {
  const [tabs, setTabs] = useState<BrowserTabInfo[]>([])
  const [activeId, setActiveId] = useState<string | null>(null)
  const [address, setAddress] = useState('')
  const [loading, setLoading] = useState(false)
  const [canBack, setCanBack] = useState(false)
  const [canForward, setCanForward] = useState(false)
  const stageRef = useRef<HTMLDivElement | null>(null)

  const reportBounds = useCallback(() => {
    const el = stageRef.current
    if (!el) return
    const r = el.getBoundingClientRect()
    void window.aw.tabSetBounds({ x: r.left, y: r.top, width: r.width, height: r.height })
  }, [])

  useEffect(() => {
    const off = window.aw.onTabEvent((ev: TabEvent) => {
      if (ev.type === 'tabs') {
        setTabs(ev.tabs)
        setActiveId(ev.activeId)
        const current = ev.tabs.find((t) => t.id === ev.activeId)
        if (current) setAddress(current.url)
        return
      }
      if (ev.type === 'navigate' || ev.type === 'loading') {
        if (ev.type === 'navigate') {
          setAddress(ev.url)
          setCanBack(ev.canGoBack)
          setCanForward(ev.canGoForward)
        } else {
          setLoading(ev.loading)
          if (typeof ev.canGoBack === 'boolean') setCanBack(ev.canGoBack)
          if (typeof ev.canGoForward === 'boolean') setCanForward(ev.canGoForward)
        }
      }
    })

    void window.aw.tabSetPanelVisible(true)
    reportBounds()

    // 标签归主进程所有：已有就复用并回发快照，只有标签为空才新建。
    // 不能再用组件内的 ref 判断「首次」——切走页签会卸载组件，ref 会重置。
    void window.aw.tabEnsure('https://www.bing.com').then((s) => {
      if (!s || s.error) return
      setTabs(s.tabs)
      setActiveId(s.activeId)
      const current = s.tabs.find((t) => t.id === s.activeId)
      if (current) setAddress(current.url)
    })

    const el = stageRef.current
    const observer = el ? new ResizeObserver(() => reportBounds()) : null
    if (el && observer) observer.observe(el)
    window.addEventListener('resize', reportBounds)

    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', reportBounds)
      void window.aw.tabSetPanelVisible(false)
      off()
    }
  }, [reportBounds])

  const active = tabs.find((t) => t.id === activeId) ?? null

  return (
    <div className="flex h-full flex-col">
      <div className="flex flex-col gap-1 border-b border-border px-3 py-2">
        <div className="flex items-center gap-1">
          {tabs.map((tab) => (
            <div
              key={tab.id}
              className={cn(
                'flex max-w-56 items-center gap-1 rounded px-2 py-1 text-xs',
                tab.id === activeId ? 'bg-accent' : 'hover:bg-accent/50'
              )}
            >
              <button className="max-w-44 truncate" onClick={() => void window.aw.tabActivate(tab.id)}>
                {tab.title || tab.url}
              </button>
              <button
                className="text-muted-foreground hover:text-foreground"
                onClick={() => void window.aw.tabClose(tab.id)}
                title="关闭标签"
              >
                <X className="size-3.5" />
              </button>
            </div>
          ))}
          <Button size="sm" variant="ghost" onClick={() => void window.aw.tabCreate()} title="新建标签">
            <Plus className="size-4" />
          </Button>
        </div>

        <div className="flex items-center gap-1">
          <Button
            size="sm"
            variant="ghost"
            disabled={!active || !canBack}
            onClick={() => active && void window.aw.tabAction(active.id, 'back')}
            title="后退"
          >
            <ChevronLeft className="size-4" />
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={!active || !canForward}
            onClick={() => active && void window.aw.tabAction(active.id, 'forward')}
            title="前进"
          >
            <ChevronRight className="size-4" />
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={!active}
            onClick={() => active && void window.aw.tabAction(active.id, loading ? 'stop' : 'reload')}
            title={loading ? '停止' : '刷新'}
          >
            {loading ? <Square className="size-3.5" /> : <RotateCw className="size-4" />}
          </Button>
          <Input
            className="h-7 text-xs"
            value={address}
            placeholder="输入地址后回车（仅 http/https）"
            onChange={(e) => setAddress(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && active) void window.aw.tabNavigate(active.id, address)
            }}
          />
        </div>
      </div>

      {/* 这块区域会被主进程的 WebContentsView 覆盖，因此不要在这里放任何交互元素 */}
      <div ref={stageRef} className="min-h-0 flex-1 bg-background" />
    </div>
  )
}
