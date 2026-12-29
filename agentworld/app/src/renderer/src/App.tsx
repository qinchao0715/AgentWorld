import { useCallback, useEffect, useRef, useState } from 'react'

import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { SessionPanel, type TimelineItem } from '@/panels/SessionPanel'
import { DiffPanel } from '@/panels/DiffPanel'
import { BrowserPanel } from '@/panels/BrowserPanel'
import { VmPanel } from '@/panels/VmPanel'
import { PlaceholderPanel } from '@/panels/PlaceholderPanel'
import type { AgentPayload } from './aw'

type TabKey = 'session' | 'diff' | 'browser' | 'vm' | 'approval'

const TABS: Array<{ key: TabKey; label: string }> = [
  { key: 'session', label: '会话' },
  { key: 'diff', label: 'Diff' },
  { key: 'browser', label: '浏览器' },
  { key: 'vm', label: '虚拟机' },
  { key: 'approval', label: '审批' }
]

export function App(): React.JSX.Element {
  const [tab, setTab] = useState<TabKey>('session')
  const [gateway, setGateway] = useState<boolean | null>(null)
  const [items, setItems] = useState<TimelineItem[]>([])
  const [running, setRunning] = useState(false)
  const seq = useRef(0)

  const nextId = useCallback((prefix: string) => {
    seq.current += 1
    return `${prefix}-${seq.current}`
  }, [])

  useEffect(() => {
    void window.aw.health().then(({ gateway: ok }) => setGateway(ok))
  }, [])

  useEffect(() => {
    return window.aw.onAgentEvent((payload: AgentPayload) => {
      if (payload.kind === 'event' && payload.event) {
        const ev = payload.event

        if (ev.type === 'tool_call') {
          setItems((prev) => [
            ...prev,
            { kind: 'tool', id: nextId('tool'), name: ev.name, args: ev.args, output: '', pending: true }
          ])
          return
        }

        if (ev.type === 'tool_result') {
          setItems((prev) => {
            const idx = [...prev].reverse().findIndex((it) => it.kind === 'tool' && it.pending && it.name === ev.name)
            if (idx < 0) return prev
            const at = prev.length - 1 - idx
            const copy = [...prev]
            const target = copy[at]
            if (target.kind === 'tool') copy[at] = { ...target, output: ev.output, pending: false }
            return copy
          })
          return
        }

        if (ev.type === 'tool_skipped') {
          setItems((prev) => [
            ...prev,
            { kind: 'notice', id: nextId('notice'), text: `已跳过重复调用：${ev.name}` }
          ])
          return
        }

        if (ev.type === 'assistant') {
          setItems((prev) => [...prev, { kind: 'assistant', id: nextId('assistant'), text: ev.text || '(空回复)' }])
          return
        }

        return
      }

      if (payload.kind === 'error') {
        setRunning(false)
        setItems((prev) => [
          ...prev,
          { kind: 'notice', id: nextId('notice'), text: `运行失败：${payload.message ?? '未知错误'}` }
        ])
        return
      }

      if (payload.kind === 'done') {
        setRunning(false)
      }
    })
  }, [nextId])

  const handleSend = useCallback(
    async (text: string) => {
      if (!text.trim() || running) return
      setItems((prev) => [...prev, { kind: 'user', id: nextId('user'), text }])
      setRunning(true)
      try {
        const res = await window.aw.agentRun(text)
        if ('error' in res) {
          setRunning(false)
          setItems((prev) => [...prev, { kind: 'notice', id: nextId('notice'), text: res.error }])
        }
      } catch (err) {
        setRunning(false)
        setItems((prev) => [
          ...prev,
          { kind: 'notice', id: nextId('notice'), text: `发送失败：${String(err)}` }
        ])
      }
    },
    [nextId, running]
  )

  return (
    <div className="flex h-full flex-col">
      <header className="flex items-center gap-4 border-b border-border bg-card px-4 py-2">
        <span className="text-sm font-semibold tracking-wide">AgentWorld</span>
        <nav className="flex gap-1">
          {TABS.map((t) => (
            <Button
              key={t.key}
              size="sm"
              variant={tab === t.key ? 'secondary' : 'ghost'}
              onClick={() => setTab(t.key)}
            >
              {t.label}
            </Button>
          ))}
        </nav>
        <div className="ml-auto flex items-center gap-2">
          <Badge variant={gateway ? 'default' : 'destructive'}>
            {gateway === null ? '检测中…' : gateway ? '模型网关 已连接' : '模型网关 未连接'}
          </Badge>
        </div>
      </header>

      <main className="min-h-0 flex-1">
        {tab === 'session' && <SessionPanel items={items} running={running} onSend={handleSend} />}
        {tab === 'diff' && <DiffPanel />}
        {tab === 'browser' && <BrowserPanel />}
        {tab === 'vm' && <VmPanel />}
        {tab === 'approval' && (
          <PlaceholderPanel
            title="审批"
            hint="高危命令二次确认（硬约束 4）尚未接入；当前由 MCP 层白名单直接拒绝"
          />
        )}
      </main>
    </div>
  )
}
