import { memo, useEffect, useMemo, useRef, useState } from 'react'
import { ArrowDownToLine, ArrowUpToLine } from 'lucide-react'

import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { ScrollArea } from '@/components/ui/scroll-area'
import { cn } from '@/lib/utils'
import type { ApprovalRequest, ThreadInfo, TransferProgress } from '@/aw'

/** 执行相位：空闲 / 跑着 / 弹窗等你决定 / 你点了「稍后决定」（图仍停在 interrupt） */
export type AgentPhase = 'idle' | 'running' | 'approval' | 'paused'

export type TimelineItem =
  | { kind: 'user'; id: string; text: string }
  | { kind: 'assistant'; id: string; text: string; streaming?: boolean }
  | { kind: 'notice'; id: string; text: string }
  | {
      kind: 'tool'
      id: string
      name: string
      args: Record<string, unknown>
      output: string
      pending: boolean
    }

interface Props {
  items: TimelineItem[]
  running: boolean
  onSend: (text: string) => void
  /** 当前工作区里真的有改动的文件；只有这些路径才做成可点击的跳转 */
  changedPaths: string[]
  onOpenPath: (path: string) => void
  /** M01 传输进度（没有传输时为 null） */
  transfer: TransferProgress | null
  /** LangGraph 迁移：执行相位（空闲/运行中/等待审批/已暂停） */
  phase: AgentPhase
  threadId: string | null
  /** 「稍后决定」的审批请求：图仍停在 interrupt 上，可以继续审批 */
  pausedRequest: ApprovalRequest | null
  onReopenApproval: () => void
  /** 第二步：重启后仍停在审批上的线程（从落盘 checkpointer 恢复） */
  pausedThread: ThreadInfo | null
  onResumeThread: () => void
}

function fmtBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return '0 B'
  if (n < 1024) return `${n} B`
  const units = ['KB', 'MB', 'GB']
  let v = n / 1024
  let i = 0
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i++
  }
  return `${v.toFixed(v >= 10 ? 0 : 1)} ${units[i]}`
}

/** M01：rsync 传输进度条（会话页底部常驻，跑完/失败后保留最终状态） */
function TransferBar({ transfer }: { transfer: TransferProgress }): React.JSX.Element {
  const up = transfer.direction === 'upload'
  const pct = Math.max(0, Math.min(100, Math.round(transfer.pct)))
  const state =
    transfer.phase === 'done' ? '已完成' : transfer.phase === 'error' ? '失败' : up ? '上传中' : '下载中'
  return (
    <div className="border-t border-border bg-muted/30 px-4 py-2">
      <div className="flex items-center gap-2 text-[11px]">
        {up ? <ArrowUpToLine className="h-3 w-3" /> : <ArrowDownToLine className="h-3 w-3" />}
        <span className="shrink-0">{up ? '上传到 guest' : '从 guest 下载'}</span>
        <span className="min-w-0 flex-1 truncate font-mono text-muted-foreground">{transfer.file}</span>
        <span className="shrink-0 font-mono">
          {pct}% · {fmtBytes(transfer.sent)} / {fmtBytes(transfer.totalBytes)}
        </span>
      </div>
      <div className="mt-1 h-1.5 w-full overflow-hidden rounded bg-border">
        <div
          className={cn(
            'h-full transition-all',
            transfer.phase === 'error' ? 'bg-destructive' : transfer.phase === 'done' ? 'bg-emerald-500' : 'bg-primary'
          )}
          style={{ width: `${pct}%` }}
        />
      </div>
      <div className="mt-0.5 text-[10px] text-muted-foreground">
        第 {transfer.index}/{transfer.files} 个文件 · {state}
      </div>
    </div>
  )
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * M06：把工具结果里出现的「已改动文件路径」渲染成可点击的按钮。
 * 只认 Diff 列表里存在的路径（点过去才有东西可看），长路径优先匹配，避免被短前缀切碎。
 */
const LinkedText = memo(function LinkedText({
  text,
  paths,
  onOpen
}: {
  text: string
  paths: string[]
  onOpen: (path: string) => void
}): React.JSX.Element {
  const parts = useMemo(() => {
    const out: Array<{ text: string; hit?: string }> = []
    if (!text) return out
    if (paths.length === 0) return [{ text }]

    const sorted = [...paths].sort((a, b) => b.length - a.length)
    const re = new RegExp(`(?:${sorted.map(escapeRe).join('|')})`, 'g')
    let last = 0
    for (const m of text.matchAll(re)) {
      const at = m.index ?? 0
      if (at > last) out.push({ text: text.slice(last, at) })
      out.push({ text: m[0], hit: m[0] })
      last = at + m[0].length
    }
    if (last < text.length) out.push({ text: text.slice(last) })
    return out
  }, [text, paths])

  return (
    <>
      {parts.map((part, i) =>
        part.hit ? (
          <button
            key={i}
            type="button"
            className="cursor-pointer text-primary underline decoration-dotted underline-offset-2 hover:decoration-solid"
            title={`在 Diff 页签查看 ${part.hit}`}
            onClick={() => onOpen(part.hit as string)}
          >
            {part.text}
          </button>
        ) : (
          <span key={i}>{part.text}</span>
        )
      )}
    </>
  )
})

export function SessionPanel({
  items,
  running,
  onSend,
  changedPaths,
  onOpenPath,
  transfer,
  phase,
  threadId,
  pausedRequest,
  onReopenApproval,
  pausedThread,
  onResumeThread
}: Props): React.JSX.Element {
  const [draft, setDraft] = useState('')
  const bottomRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ block: 'end' })
  }, [items])

  const submit = (): void => {
    const text = draft.trim()
    if (!text) return
    setDraft('')
    onSend(text)
  }

  // 输入框只在空闲时可写：运行中/等待审批/已暂停都还在同一条 thread 上
  const locked = phase !== 'idle'
  const placeholder =
    phase === 'paused'
      ? '已暂停：先处理上面的审批，再发新指令'
      : phase === 'approval'
        ? '等待你确认审批…'
        : running
          ? 'Agent 正在执行…'
          : '输入指令，回车发送'

  return (
    <div className="flex h-full flex-col">
      <ScrollArea className="min-h-0 flex-1">
        <div className="mx-auto flex max-w-3xl flex-col gap-3 px-4 py-4">
          {pausedThread && (
            <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs">
              <div className="flex items-center gap-2">
                <Badge variant="secondary">上次任务停在审批</Badge>
                <span className="font-mono text-muted-foreground">{pausedThread.threadId}</span>
                <Button size="xs" variant="secondary" className="ml-auto" onClick={onResumeThread}>
                  继续审批（{pausedThread.tool ?? '工具'}）
                </Button>
              </div>
              <p className="mt-1 text-[11px] text-muted-foreground">
                {pausedThread.message ? `任务：${pausedThread.message}` : '（任务描述不可用）'}
                {pausedThread.reason ? ` · ${pausedThread.reason}` : ''} · 状态已落盘，点「继续审批」会从暂停点接着跑
              </p>
            </div>
          )}
          {items.length === 0 && (
            <p className="text-sm text-muted-foreground">
              发一条消息，Agent 会通过 LiteLLM 调用本地模型，再经 MCP 工具在 guest 虚拟机里执行。
              例如：「在 guest 上看看 /home/agent 下有什么文件」。
            </p>
          )}

          {items.map((item) => {
            if (item.kind === 'user') {
              return (
                <div key={item.id} className="ml-auto max-w-[85%] rounded-lg bg-primary px-3 py-2 text-sm text-primary-foreground">
                  {item.text}
                </div>
              )
            }

            if (item.kind === 'assistant') {
              return (
                <div key={item.id} className="max-w-[85%] rounded-lg bg-secondary px-3 py-2 text-sm whitespace-pre-wrap">
                  {item.text}
                  {item.streaming && <span className="ml-0.5 animate-pulse text-primary">▍</span>}
                </div>
              )
            }

            if (item.kind === 'notice') {
              return (
                <div key={item.id} className="text-xs text-muted-foreground">
                  {item.text}
                </div>
              )
            }

            return (
              <Card key={item.id} className="gap-2 py-3">
                <CardHeader className="px-3">
                  <CardTitle className="flex items-center gap-2 text-xs font-medium">
                    <Badge variant={item.pending ? 'secondary' : 'outline'}>
                      {item.pending ? '执行中' : '已完成'}
                    </Badge>
                    <span className="font-mono">{item.name}</span>
                  </CardTitle>
                </CardHeader>
                <CardContent className="px-3">
                  <pre className="mb-2 overflow-x-auto rounded bg-background/60 p-2 text-[11px] text-muted-foreground">
                    <LinkedText text={JSON.stringify(item.args, null, 2)} paths={changedPaths} onOpen={onOpenPath} />
                  </pre>
                  {item.output && (
                    <pre className="max-h-64 overflow-auto rounded bg-background/60 p-2 text-[11px] whitespace-pre-wrap">
                      <LinkedText text={item.output} paths={changedPaths} onOpen={onOpenPath} />
                    </pre>
                  )}
                </CardContent>
              </Card>
            )
          })}
          <div ref={bottomRef} />
        </div>
      </ScrollArea>

      {transfer && <TransferBar transfer={transfer} />}

      {(phase !== 'idle' || threadId) && (
        <div className="flex items-center gap-2 border-t border-border bg-muted/30 px-4 py-1.5 text-[11px]">
          <Badge variant={phase === 'paused' || phase === 'approval' ? 'secondary' : 'outline'}>
            {phase === 'running' ? '运行中' : phase === 'approval' ? '等待审批' : phase === 'paused' ? '已暂停' : '空闲'}
          </Badge>
          {threadId && <span className="font-mono text-muted-foreground">{threadId}</span>}
          {phase === 'paused' && pausedRequest && (
            <Button size="xs" variant="secondary" className="ml-auto" onClick={onReopenApproval}>
              继续审批（{pausedRequest.tool}）
            </Button>
          )}
        </div>
      )}

      <div className="flex items-center gap-2 border-t border-border bg-card px-4 py-3">
        <Input
          value={draft}
          placeholder={placeholder}
          disabled={locked}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault()
              submit()
            }
          }}
        />
        <Button disabled={locked || !draft.trim()} onClick={submit}>
          {running ? '执行中' : '发送'}
        </Button>
      </div>
    </div>
  )
}
