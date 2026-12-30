import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { SessionPanel, type AgentPhase, type TimelineItem } from '@/panels/SessionPanel'
import { DiffPanel } from '@/panels/DiffPanel'
import { BrowserPanel } from '@/panels/BrowserPanel'
import { VmPanel } from '@/panels/VmPanel'
import { ApprovalPanel } from '@/panels/ApprovalPanel'
import { ApprovalDialog } from '@/components/ApprovalDialog'
import type { DiffJump } from '@/panels/DiffPanel'
import type { AgentPayload, ApprovalRecord, ApprovalRequest, DiffListResult, TransferProgress } from './aw'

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
  const [pending, setPending] = useState<ApprovalRequest | null>(null)
  const [approvals, setApprovals] = useState<ApprovalRecord[]>([])
  // M06：Diff 的列表与选中文件放在 App，会话页点路径才能和 Diff 页签看到同一个文件
  const [diffList, setDiffList] = useState<DiffListResult | null>(null)
  const [diffActive, setDiffActive] = useState<string | null>(null)
  const [diffJump, setDiffJump] = useState<DiffJump | null>(null)
  // M01：传输进度（上传/下载），由内核转发 MCP 通知得到
  const [transfer, setTransfer] = useState<TransferProgress | null>(null)
  // LangGraph 迁移：把执行状态拆成四相，区分「跑着 / 弹窗等你 / 你点了稍后决定」
  const [phase, setPhase] = useState<AgentPhase>('idle')
  const [threadId, setThreadId] = useState<string | null>(null)
  // 「稍后决定」的审批：图仍停在 interrupt 上，120 秒内可以从会话页继续
  const [deferred, setDeferred] = useState<ApprovalRequest | null>(null)
  const [approvalRemaining, setApprovalRemaining] = useState<number | null>(null)
  const seq = useRef(0)

  const nextId = useCallback((prefix: string) => {
    seq.current += 1
    return `${prefix}-${seq.current}`
  }, [])

  // Diff 列表的唯一来源：DiffPanel 的刷新与「会话里点路径」都走这里，
  // 保证「当前选中的文件」在两个页签之间是同一份状态。
  const refreshDiff = useCallback(async () => {
    const result = await window.aw.diffList()
    setDiffList(result)
    const files = result.files ?? []
    setDiffActive((prev) => (prev && files.some((f) => f.path === prev) ? prev : (files[0]?.path ?? null)))
    return result
  }, [])

  const openDiffPath = useCallback(
    async (path: string) => {
      const result = await refreshDiff()
      const found = (result.files ?? []).some((f) => f.path === path)
      if (found) setDiffActive(path)
      setDiffJump({ path, ok: found })
      setTab('diff')
    },
    [refreshDiff]
  )

  useEffect(() => {
    void window.aw.health().then(({ gateway: ok }) => setGateway(ok))
  }, [])

  // 高危命令审批：内核发起 → 主进程转发 → 这里弹窗
  useEffect(() => {
    return window.aw.onApprovalRequest((request) => {
      setPending(request)
      setPhase('approval')
      setApprovalRemaining(120)
    })
  }, [])

  // 审批等待倒计时（120 秒后内核按拒绝处理），只在弹窗/暂停时走
  useEffect(() => {
    if (!pending) return
    const timer = setInterval(() => {
      setApprovalRemaining((prev) => (prev === null ? null : Math.max(0, prev - 1)))
    }, 1000)
    return () => clearInterval(timer)
  }, [pending])

  const decide = useCallback(
    (approved: boolean) => {
      const request = pending
      if (!request) return
      setPending(null)
      setDeferred(null)
      setApprovalRemaining(null)
      setPhase('running')
      void window.aw.approvalRespond(request.requestId, approved)
      setApprovals((prev) => [...prev, { ...request, approved, at: Date.now() }])
    },
    [pending]
  )

  // 稍后决定：只收起弹窗，图仍停在 interrupt 上（不改变内核状态）
  const postpone = useCallback(() => {
    if (!pending) return
    setDeferred(pending)
    setPending(null)
    setApprovalRemaining(null)
    setPhase('paused')
  }, [pending])

  const reopenApproval = useCallback(() => {
    if (!deferred) return
    setPending(deferred)
    setPhase('approval')
    setApprovalRemaining(120)
  }, [deferred])

  useEffect(() => {
    return window.aw.onAgentEvent((payload: AgentPayload) => {
      if (payload.kind === 'event' && payload.event) {
        const ev = payload.event

        if (ev.type === 'transfer_progress') {
          setTransfer(ev)
          return
        }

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

        // 图在工具处 interrupt：内核已把弹窗请求单独发过来，这里只更新时间线提示
        if (ev.type === 'approval_pending') {
          setPhase('approval')
          return
        }

        if (ev.type === 'approval_decided') {
          setPhase('running')
          setApprovalRemaining(null)
          return
        }

        if (ev.type === 'approval_timeout') {
          setApprovalRemaining(null)
          setPending(null)
          setDeferred(null)
          setPhase('running')
          setItems((prev) => [
            ...prev,
            { kind: 'notice', id: nextId('notice'), text: `审批超时（${ev.tool}），已按拒绝处理` }
          ])
          return
        }

        return
      }

      if (payload.kind === 'interrupted') {
        setThreadId(payload.threadId ?? null)
        return
      }

      if (payload.kind === 'error') {
        setRunning(false)
        setPhase('idle')
        setApprovalRemaining(null)
        setItems((prev) => [
          ...prev,
          { kind: 'notice', id: nextId('notice'), text: `运行失败：${payload.message ?? '未知错误'}` }
        ])
        return
      }

      if (payload.kind === 'done') {
        setRunning(false)
        setPhase('idle')
        setApprovalRemaining(null)
        // 跑完一轮后刷新改动列表：会话里新出现的路径马上能点
        void refreshDiff()
      }
    })
  }, [nextId, refreshDiff])

  const handleSend = useCallback(
    async (text: string) => {
      if (!text.trim() || running) return
      setItems((prev) => [...prev, { kind: 'user', id: nextId('user'), text }])
      setRunning(true)
      setPhase('running')
      setTransfer(null)
      try {
        const res = await window.aw.agentRun(text)
        if ('error' in res) {
          setRunning(false)
          setPhase('idle')
          setItems((prev) => [...prev, { kind: 'notice', id: nextId('notice'), text: res.error }])
        } else {
          setThreadId(res.threadId)
        }
      } catch (err) {
        setRunning(false)
        setPhase('idle')
        setItems((prev) => [
          ...prev,
          { kind: 'notice', id: nextId('notice'), text: `发送失败：${String(err)}` }
        ])
      }
    },
    [nextId, running]
  )

  const changedPaths = useMemo(() => (diffList?.files ?? []).map((f) => f.path), [diffList])

  return (
    <div className="flex h-full flex-col">      <header className="flex items-center gap-4 border-b border-border bg-card px-4 py-2">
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
        {tab === 'session' && (
          <SessionPanel
            items={items}
            running={running}
            onSend={handleSend}
            changedPaths={changedPaths}
            onOpenPath={(path) => void openDiffPath(path)}
            transfer={transfer}
            phase={phase}
            threadId={threadId}
            pausedRequest={deferred}
            onReopenApproval={reopenApproval}
          />
        )}
        {tab === 'diff' && (
          <DiffPanel
            list={diffList}
            active={diffActive}
            onActive={setDiffActive}
            onRefresh={refreshDiff}
            jump={diffJump}
          />
        )}
        {tab === 'browser' && <BrowserPanel />}
        {tab === 'vm' && <VmPanel />}
        {tab === 'approval' && <ApprovalPanel records={approvals} />}
      </main>

      {pending && (
        <ApprovalDialog
          request={pending}
          onDecide={decide}
          onPostpone={postpone}
          remainingSec={approvalRemaining}
        />
      )}
    </div>
  )
}
