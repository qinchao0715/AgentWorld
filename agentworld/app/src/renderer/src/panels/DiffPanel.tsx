import { useCallback, useEffect, useRef, useState } from 'react'
import { ArrowDownToLine, ArrowUpToLine, RefreshCw, Undo2 } from 'lucide-react'

import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { ScrollArea } from '@/components/ui/scroll-area'
import { MonacoDiff, type DiffMode, type DiffStats, type MonacoDiffHandle } from '@/components/MonacoDiff'
import { cn } from '@/lib/utils'
import type { ChangedFile, DiffListResult, DiffScope, FileDiff, GitAction } from '@/aw'

function statusLabel(file: ChangedFile): string {
  if (file.index === '?' && file.working === '?') return '新增'
  if (file.index === 'D' || file.working === 'D') return '删除'
  if (file.index === 'R') return '重命名'
  if (file.staged) return '已暂存'
  return '修改'
}

const ACTION_LABEL: Record<GitAction, string> = { stage: '暂存', unstage: '取消暂存', discard: '撤销' }

/** 增删行数的小徽标（+N / −M） */
function LineStat({ additions, deletions }: { additions: number; deletions: number }): React.JSX.Element {
  if (additions === 0 && deletions === 0) return <span className="text-[10px] text-muted-foreground">无行数变化</span>
  return (
    <span className="flex items-center gap-1 font-mono text-[10px]">
      <span className="text-emerald-500">+{additions}</span>
      <span className="text-rose-500">−{deletions}</span>
    </span>
  )
}

export interface DiffJump {
  path: string
  ok: boolean
}

interface Props {
  /** 列表与选中文件由 App 持有：会话页点路径跳过来时才能落到同一个文件上 */
  list: DiffListResult | null
  active: string | null
  onActive: (path: string | null) => void
  onRefresh: () => Promise<DiffListResult>
  jump: DiffJump | null
}

/** 多文件并排时按内容给高度（不再固定 380px）：行数多的高一点，但不超过可视范围 */
function blockHeight(original: string, modified: string): number {
  const lines = Math.max(original.split('\n').length, modified.split('\n').length)
  return Math.min(Math.max(lines * 18 + 24, 140), 560)
}

export function DiffPanel({ list, active, onActive, onRefresh, jump }: Props): React.JSX.Element {
  const [multi, setMulti] = useState<string[]>([])
  const [diffs, setDiffs] = useState<Record<string, FileDiff>>({})
  const [mode, setMode] = useState<DiffMode>('side')
  const [scope, setScope] = useState<DiffScope>('head')
  const [stats, setStats] = useState<DiffStats>({ count: 0, index: -1 })
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const [bulkBusy, setBulkBusy] = useState<'stage' | 'discard' | null>(null)
  const [confirmAll, setConfirmAll] = useState(false)
  const [confirming, setConfirming] = useState<string | null>(null)
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null)
  const [tick, setTick] = useState(0)
  const diffRef = useRef<MonacoDiffHandle | null>(null)

  const files = list?.files ?? []
  // 多选 ≥2 时进入「多文件并排」，否则只看当前单个文件
  const wanted = multi.length >= 2 ? multi : active ? [active] : []

  const refresh = useCallback(async () => {
    setLoading(true)
    const result = await onRefresh()
    setLoading(false)
    const next = result.files ?? []
    setMulti((prev) => prev.filter((p) => next.some((f) => f.path === p)))
    setTick((t) => t + 1)
  }, [onRefresh])

  useEffect(() => {
    void refresh()
    // 只在挂载时拉一次列表，后续用按钮/动作触发刷新
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    if (jump) setNotice({ ok: jump.ok, text: jump.ok ? `已定位：${jump.path}` : `改动列表里没有：${jump.path}` })
  }, [jump])


  const wantedKey = wanted.join('|')
  useEffect(() => {
    const targets = wantedKey ? wantedKey.split('|') : []
    if (targets.length === 0) {
      setDiffs({})
      return
    }
    let cancelled = false
    setStats({ count: 0, index: -1 })
    void Promise.all(targets.map((p) => window.aw.diffFile(p, scope))).then((results) => {
      if (cancelled) return
      const next: Record<string, FileDiff> = {}
      results.forEach((r, i) => {
        next[targets[i]] = r
      })
      setDiffs(next)
    })
    return () => {
      cancelled = true
    }
    // wanted 用其 join 结果作为依赖，避免数组每次渲染换引用导致死循环
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wantedKey, scope, tick])

  const runAction = useCallback(
    async (path: string, action: GitAction) => {
      setBusy(`${action}:${path}`)
      const result = await window.aw.diffAction(path, action)
      setBusy(null)
      setConfirming(null)
      if (result?.error) {
        setNotice({ ok: false, text: result.error })
        return
      }
      setNotice({ ok: true, text: `${ACTION_LABEL[action]}完成：${path}` })
      if (action === 'discard') setMulti((prev) => prev.filter((p) => p !== path))
      await refresh()
    },
    [refresh]
  )

  const runAll = useCallback(
    async (action: 'stage' | 'discard') => {
      setBulkBusy(action)
      const result = await window.aw.diffActionAll(action)
      setBulkBusy(null)
      setConfirmAll(false)
      if (result?.error) {
        setNotice({ ok: false, text: result.error })
        return
      }
      const label = action === 'stage' ? '全部暂存' : '全部撤销'
      const failed = result.failed ? `，失败 ${result.failed}` : ''
      setNotice({ ok: true, text: `${label}：${result.count ?? 0} 个文件${failed}（${result.ms ?? 0}ms）` })
      if (action === 'discard') setMulti([])
      await refresh()
    },
    [refresh]
  )

  const toggleMulti = (path: string): void => {
    setMulti((prev) => (prev.includes(path) ? prev.filter((p) => p !== path) : [...prev, path]))
  }

  const single = active ? diffs[active] : null
  const ready = !!single && single.path === active && !single.error
  const multiView = multi.length >= 2
  const activeFile = files.find((f) => f.path === active)

  return (
    <div className="flex h-full">
      <aside className="flex w-80 shrink-0 flex-col border-r border-border">
        <div className="flex items-center gap-2 border-b border-border px-3 py-2">
          <span className="text-xs font-medium">工作区改动</span>
          <Badge variant="outline">{files.length}</Badge>
          {list?.totals && <LineStat additions={list.totals.additions} deletions={list.totals.deletions} />}
          <Button size="icon-xs" variant="ghost" className="ml-auto" title="刷新" onClick={() => void refresh()} disabled={loading}>
            <RefreshCw className={cn('h-3 w-3', loading && 'animate-spin')} />
          </Button>
        </div>

        <div className="flex items-center gap-1 border-b border-border px-2 py-1.5">
          <span className="mr-1 text-[10px] text-muted-foreground">对比</span>
          <Button size="xs" variant={scope === 'head' ? 'secondary' : 'ghost'} onClick={() => setScope('head')}>
            HEAD
          </Button>
          <Button size="xs" variant={scope === 'index' ? 'secondary' : 'ghost'} onClick={() => setScope('index')}>
            暂存区
          </Button>
          {multi.length > 0 && (
            <Button size="xs" variant="ghost" className="ml-auto" onClick={() => setMulti([])}>
              清除多选 ({multi.length})
            </Button>
          )}
        </div>

        <div className="flex items-center gap-1 border-b border-border px-2 py-1.5">
          <Button
            size="xs"
            variant="ghost"
            disabled={bulkBusy !== null || files.length === 0}
            title="暂存所有改动（逐个文件 git add）"
            onClick={() => void runAll('stage')}
          >
            <ArrowUpToLine className="h-3 w-3" />
            全部暂存
          </Button>
          {confirmAll ? (
            <>
              <Button size="xs" variant="destructive" disabled={bulkBusy !== null} onClick={() => void runAll('discard')}>
                确认全部撤销
              </Button>
              <Button size="xs" variant="ghost" onClick={() => setConfirmAll(false)}>
                取消
              </Button>
            </>
          ) : (
            <Button
              size="xs"
              variant="ghost"
              disabled={bulkBusy !== null || files.length === 0}
              title="撤销所有改动（未跟踪文件会被删除，需二次确认）"
              onClick={() => setConfirmAll(true)}
            >
              <Undo2 className="h-3 w-3" />
              全部撤销
            </Button>
          )}
          {bulkBusy && <span className="ml-auto text-[10px] text-muted-foreground">处理中…</span>}
        </div>

        <ScrollArea className="min-h-0 flex-1">
          <div className="flex flex-col gap-0.5 p-2">
            {list?.error && <p className="p-2 text-xs text-destructive">{list.error}</p>}
            {!list?.error && files.length === 0 && (
              <p className="p-2 text-xs text-muted-foreground">工作区干净，没有可展示的改动。</p>
            )}
            {files.map((file) => {
              const checked = multi.includes(file.path)
              const isBusy = busy?.endsWith(`:${file.path}`) ?? false
              return (
                <div
                  key={file.path}
                  className={cn(
                    'flex items-start gap-1 rounded px-1.5 py-1 hover:bg-accent',
                    active === file.path && 'bg-accent'
                  )}
                >
                  <input
                    type="checkbox"
                    className="mt-1 h-3 w-3 shrink-0"
                    title="勾选多个文件可并排查看"
                    checked={checked}
                    onChange={() => toggleMulti(file.path)}
                  />
                  <button className="min-w-0 flex-1 text-left" onClick={() => onActive(file.path)}>
                    <span className="block truncate font-mono text-xs">{file.path}</span>
                    <span className="flex items-center gap-1.5 text-[10px] text-muted-foreground">
                      <span>{statusLabel(file)}</span>
                      <LineStat additions={file.additions} deletions={file.deletions} />
                    </span>
                  </button>
                  {confirming === file.path ? (
                    <div className="flex shrink-0 items-center gap-0.5">
                      <Button
                        size="xs"
                        variant="destructive"
                        disabled={isBusy}
                        onClick={() => void runAction(file.path, 'discard')}
                      >
                        确认撤销
                      </Button>
                      <Button size="xs" variant="ghost" onClick={() => setConfirming(null)}>
                        取消
                      </Button>
                    </div>
                  ) : (
                    <div className="flex shrink-0 items-center gap-0.5">
                      <Button
                        size="icon-xs"
                        variant="ghost"
                        title="暂存 (git add)"
                        disabled={isBusy || (file.index === '?' && file.working === '?')}
                        onClick={() => void runAction(file.path, 'stage')}
                      >
                        <ArrowUpToLine className="h-3 w-3" />
                      </Button>
                      <Button
                        size="icon-xs"
                        variant="ghost"
                        title="取消暂存 (git restore --staged)"
                        disabled={isBusy || !file.staged}
                        onClick={() => void runAction(file.path, 'unstage')}
                      >
                        <ArrowDownToLine className="h-3 w-3" />
                      </Button>
                      <Button
                        size="icon-xs"
                        variant="ghost"
                        title="撤销该文件全部改动（未跟踪文件会被删除）"
                        disabled={isBusy}
                        onClick={() => setConfirming(file.path)}
                      >
                        <Undo2 className="h-3 w-3" />
                      </Button>
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        </ScrollArea>

        {notice && (
          <div
            className={cn(
              'border-t border-border px-3 py-1.5 text-[10px]',
              notice.ok ? 'text-muted-foreground' : 'text-destructive'
            )}
          >
            {notice.text}
          </div>
        )}
        {list?.root && (
          <div className="border-t border-border px-3 py-2 text-[10px] break-all text-muted-foreground">{list.root}</div>
        )}
      </aside>

      <section className="flex min-w-0 flex-1 flex-col">
        <div className="flex items-center gap-2 border-b border-border px-3 py-2">
          <span className="truncate font-mono text-xs">
            {multiView ? `并排查看 ${multi.length} 个文件` : (active ?? '未选择文件')}
          </span>
          {!multiView && single?.truncated && <Badge variant="secondary">已截断</Badge>}
          {!multiView && single?.deleted && <Badge variant="destructive">已删除</Badge>}
          {!multiView && activeFile && <LineStat additions={activeFile.additions} deletions={activeFile.deletions} />}
          <div className="ml-auto flex items-center gap-1">
            {!multiView && (
              <>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => diffRef.current?.goTo(-1)}
                  disabled={!ready || stats.count === 0}
                >
                  上一处
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => diffRef.current?.goTo(1)}
                  disabled={!ready || stats.count === 0}
                >
                  下一处
                </Button>
                <span className="px-1 text-[10px] text-muted-foreground">
                  {!ready
                    ? '载入中…'
                    : stats.count === 0
                      ? '无差异'
                      : stats.index < 0
                        ? `共 ${stats.count} 处`
                        : `${stats.index + 1}/${stats.count} 处`}
                </span>
              </>
            )}
            <Button size="sm" variant={mode === 'side' ? 'secondary' : 'ghost'} onClick={() => setMode('side')}>
              并排
            </Button>
            <Button size="sm" variant={mode === 'inline' ? 'secondary' : 'ghost'} onClick={() => setMode('inline')}>
              内联
            </Button>
          </div>
        </div>

        <div className="min-h-0 flex-1">
          {!multiView && single?.error && <p className="p-3 text-xs text-destructive">{single.error}</p>}
          {!multiView && !single?.error && !active && (
            <p className="p-3 text-xs text-muted-foreground">选一个左侧文件查看 diff。</p>
          )}
          {!multiView && !single?.error && active && single && single.path === active && (
            <MonacoDiff
              key={`${single.path}:${single.scope}`}
              ref={diffRef}
              path={single.path}
              original={single.original}
              modified={single.modified}
              mode={mode}
              onStats={setStats}
            />
          )}
          {!multiView &&
            !single?.error &&
            active &&
            single &&
            single.path === active &&
            !single.deleted &&
            !single.original &&
            !single.modified && (
              <p className="p-3 text-xs text-muted-foreground">
                该文件没有可展示的文本内容（可能是空文件或二进制文件）。
              </p>
            )}

          {multiView && (
            <ScrollArea className="h-full">
              {multi.map((path) => {
                const d = diffs[path]
                const meta = files.find((f) => f.path === path)
                return (
                  <section key={path} className="border-b border-border">
                    <header className="sticky top-0 z-10 flex items-center gap-2 bg-muted/40 px-3 py-1.5 backdrop-blur">
                      <span className="truncate font-mono text-xs">{path}</span>
                      {meta && <LineStat additions={meta.additions} deletions={meta.deletions} />}
                      {d?.truncated && <Badge variant="secondary">已截断</Badge>}
                      {d?.deleted && <Badge variant="destructive">已删除</Badge>}
                      {!d && <span className="text-[10px] text-muted-foreground">载入中…</span>}
                    </header>
                    {d?.error ? (
                      <p className="p-3 text-xs text-destructive">{d.error}</p>
                    ) : d ? (
                      <div style={{ height: blockHeight(d.original, d.modified) }}>
                        <MonacoDiff
                          key={`${d.path}:${d.scope}`}
                          path={d.path}
                          original={d.original}
                          modified={d.modified}
                          mode={mode}
                        />
                      </div>
                    ) : null}
                  </section>
                )
              })}
            </ScrollArea>
          )}
        </div>
      </section>
    </div>
  )
}
