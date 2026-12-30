import { useCallback, useEffect, useRef, useState } from 'react'

import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { ScrollArea } from '@/components/ui/scroll-area'
import { MonacoDiff, type DiffMode, type DiffStats, type MonacoDiffHandle } from '@/components/MonacoDiff'
import { cn } from '@/lib/utils'
import type { ChangedFile, DiffListResult, FileDiff } from '@/aw'

function statusLabel(file: ChangedFile): string {
  if (file.index === '?' && file.working === '?') return '新增'
  if (file.index === 'D' || file.working === 'D') return '删除'
  if (file.index === 'R') return '重命名'
  return '修改'
}

export function DiffPanel(): React.JSX.Element {
  const [list, setList] = useState<DiffListResult | null>(null)
  const [active, setActive] = useState<string | null>(null)
  const [diff, setDiff] = useState<FileDiff | null>(null)
  const [mode, setMode] = useState<DiffMode>('side')
  const [loading, setLoading] = useState(false)
  const [stats, setStats] = useState<DiffStats>({ count: 0, index: -1 })
  const diffRef = useRef<MonacoDiffHandle | null>(null)

  const refresh = useCallback(async () => {
    setLoading(true)
    const result = await window.aw.diffList()
    setList(result)
    setLoading(false)

    const files = result.files ?? []
    if (files.length === 0) {
      setActive(null)
      setDiff(null)
      return
    }
    const keep = active && files.some((f) => f.path === active) ? active : files[0].path
    setActive(keep)
  }, [active])

  useEffect(() => {
    void refresh()
    // 只在首次挂载时拉列表，后续用按钮刷新
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    if (!active) {
      setDiff(null)
      return
    }
    let cancelled = false
    setStats({ count: 0, index: -1 })
    void window.aw.diffFile(active).then((result) => {
      if (!cancelled) setDiff(result)
    })
    return () => {
      cancelled = true
    }
  }, [active])

  const files = list?.files ?? []
  const ready = !!diff && diff.path === active && !diff.error

  return (
    <div className="flex h-full">
      <aside className="flex w-72 shrink-0 flex-col border-r border-border">
        <div className="flex items-center gap-2 border-b border-border px-3 py-2">
          <span className="text-xs font-medium">工作区改动</span>
          <Badge variant="outline">{files.length}</Badge>
          <Button size="sm" variant="ghost" className="ml-auto" onClick={() => void refresh()} disabled={loading}>
            刷新
          </Button>
        </div>
        <ScrollArea className="min-h-0 flex-1">
          <div className="flex flex-col gap-0.5 p-2">
            {list?.error && <p className="p-2 text-xs text-destructive">{list.error}</p>}
            {!list?.error && files.length === 0 && (
              <p className="p-2 text-xs text-muted-foreground">工作区干净，没有可展示的改动。</p>
            )}
            {files.map((file) => (
              <button
                key={file.path}
                onClick={() => setActive(file.path)}
                className={cn(
                  'flex flex-col items-start gap-0.5 rounded px-2 py-1.5 text-left text-xs hover:bg-accent',
                  active === file.path && 'bg-accent'
                )}
              >
                <span className="w-full truncate font-mono">{file.path}</span>
                <span className="text-[10px] text-muted-foreground">{statusLabel(file)}</span>
              </button>
            ))}
          </div>
        </ScrollArea>
        {list?.root && (
          <div className="border-t border-border px-3 py-2 text-[10px] break-all text-muted-foreground">{list.root}</div>
        )}
      </aside>

      <section className="flex min-w-0 flex-1 flex-col">
        <div className="flex items-center gap-2 border-b border-border px-3 py-2">
          <span className="truncate font-mono text-xs">{active ?? '未选择文件'}</span>
          {diff?.truncated && <Badge variant="secondary">已截断</Badge>}
          {diff?.deleted && <Badge variant="destructive">已删除</Badge>}
          <div className="ml-auto flex items-center gap-1">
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
            <Button
              size="sm"
              variant={mode === 'side' ? 'secondary' : 'ghost'}
              onClick={() => setMode('side')}
            >
              并排
            </Button>
            <Button
              size="sm"
              variant={mode === 'inline' ? 'secondary' : 'ghost'}
              onClick={() => setMode('inline')}
            >
              内联
            </Button>
          </div>
        </div>

        <div className="min-h-0 flex-1">
          {diff?.error && <p className="p-3 text-xs text-destructive">{diff.error}</p>}
          {!diff?.error && !active && (
            <p className="p-3 text-xs text-muted-foreground">选一个左侧文件查看 diff。</p>
          )}
          {!diff?.error && active && diff && diff.path === active && (
            <MonacoDiff
              key={diff.path}
              ref={diffRef}
              path={diff.path}
              original={diff.original}
              modified={diff.modified}
              mode={mode}
              onStats={setStats}
            />
          )}
          {!diff?.error && active && diff && diff.path === active && !diff.deleted && !diff.original && !diff.modified && (
            <p className="p-3 text-xs text-muted-foreground">该文件没有可展示的文本内容（可能是空文件或二进制文件）。</p>
          )}
        </div>
      </section>
    </div>
  )
}
