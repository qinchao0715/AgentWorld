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
import type { AgentPayload, ApprovalRecord, ApprovalRequest, DiffListResult, ThreadInfo, TransferProgress } from './aw'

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
  // 第二步：线程快照（重启后能看到「上次停在哪个审批上」）
  const [threads, setThreads] = useState<ThreadInfo[]>([])
  // 流式输出的气泡 id（token 事件持续往里追加，assistant 事件负责收尾）
  const streamId = useRef<string | null>(null)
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
    // 第二步：启动时问内核要线程快照（暂停中的线程可以从这里接着审批）
    void window.aw.agentThreads().then((list) => setThreads((list ?? []) as ThreadInfo[]))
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
      setRunning(true)
      // 跨重启恢复：requestId 为空表示这是从线程快照里恢复的暂停审批
      if (!request.requestId && request.threadId) {
        const threadId = request.threadId
        setThreadId(threadId)
        void window.aw.agentResumeThread(threadId, approved).then((res) => {
          if (res?.error) {
            setRunning(false)
            setPhase('idle')
            setItems((prev) => [...prev, { kind: 'notice', id: nextId('notice'), text: `恢复失败：${res.error}` }])
          }
        })
        setApprovals((prev) => [...prev, { ...request, approved, at: Date.now() }])
        return
      }
      void window.aw.approvalRespond(request.requestId, approved)
      setApprovals((prev) => [...prev, { ...request, approved, at: Date.now() }])
    },
    [nextId, pending]
  )

  /** 从线程快照恢复：把暂停的审批重新提到弹窗里 */
  const resumeThread = useCallback((info: ThreadInfo) => {
    const request: ApprovalRequest = {
      requestId: '',
      threadId: info.threadId,
      tool: info.tool ?? '(未知工具)',
      args: info.args ?? {},
      reason: info.reason ?? '上次运行停在这里（客户端已重启）'
    }
    setPending(request)
    setPhase('approval')
    setApprovalRemaining(null)
  }, [])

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

        // 第二步：token 级流式——同一个气泡里持续追加，assistant 事件负责收尾
        if (ev.type === 'token') {
          const text = ev.text ?? ''
          if (!text) return
          setItems((prev) => {
            const id = streamId.current ?? nextId('assistant')
            streamId.current = id
            const at = prev.findIndex((it) => it.kind === 'assistant' && it.id === id)
            if (at < 0) return [...prev, { kind: 'assistant', id, text, streaming: true }]
            const copy = [...prev]
            const target = copy[at]
            if (target.kind === 'assistant') copy[at] = { ...target, text: target.text + text }
            return copy
          })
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
            // 跨重启恢复时 execute 节点是「重入」的，不会再发 tool_call，这里补一张已完成卡片
            if (idx < 0) {
              return [
                ...prev,
                { kind: 'tool', id: nextId('tool'), name: ev.name, args: {}, output: ev.output, pending: false }
              ]
            }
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
          // 有流式气泡就把它收尾成最终文本（避免出现两个回答），否则新起一条
          const id = streamId.current
          streamId.current = null
          setItems((prev) => {
            const at = id ? prev.findIndex((it) => it.kind === 'assistant' && it.id === id) : -1
            if (at >= 0) {
              const copy = [...prev]
              const target = copy[at]
              if (target.kind === 'assistant') copy[at] = { ...target, text: ev.text || target.text, streaming: false }
              return copy
            }
            return [...prev, { kind: 'assistant', id: nextId('assistant'), text: ev.text || '(空回复)' }]
          })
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

      if (payload.kind === 'threads') {
        setThreads(payload.threads ?? [])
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
      streamId.current = null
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
  // 重启后仍停在审批上的线程（只提示最近一个）
  const pausedThread = useMemo(() => threads.find((t) => t.status === 'paused') ?? null, [threads])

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
            pausedThread={pausedThread}
            onResumeThread={() => pausedThread && resumeThread(pausedThread)}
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
