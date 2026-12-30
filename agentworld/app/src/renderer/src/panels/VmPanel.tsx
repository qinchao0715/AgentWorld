import { useCallback, useEffect, useState } from 'react'
import { Camera, Loader2, Play, Plus, RefreshCw, Square, Trash2 } from 'lucide-react'

import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/utils'
import type { VmInfo } from '@/aw'

const STATE_LABEL: Record<string, string> = {
  running: '运行中',
  'shut off': '已关机',
  paused: '已暂停',
  crashed: '已崩溃'
}

export function VmPanel(): React.JSX.Element {
  const [url, setUrl] = useState('')
  const [src, setSrc] = useState('')
  const [vms, setVms] = useState<VmInfo[]>([])
  const [newName, setNewName] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null)
  const [confirming, setConfirming] = useState<string | null>(null)

  useEffect(() => {
    void window.aw.vmConsoleUrl().then(setUrl)
  }, [])

  const refresh = useCallback(async (): Promise<void> => {
    const r = await window.aw.vmList()
    if (r.ok) setVms(r.data ?? [])
    else setNote({ ok: false, text: r.error ?? '读取虚拟机列表失败' })
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  /** 所有动作共用：进入忙碌态 → 调主进程 → 展示结果 → 刷新列表 */
  const run = useCallback(
    async (key: string, label: string, fn: () => Promise<{ ok: boolean; error?: string }>): Promise<void> => {
      setBusy(key)
      setNote(null)
      try {
        const r = await fn()
        setNote({ ok: r.ok, text: r.ok ? `${label} 完成` : `${label} 失败：${r.error ?? '未知错误'}` })
      } finally {
        setBusy(null)
        await refresh()
      }
    },
    [refresh]
  )

  return (
    <div className="flex h-full min-h-0 flex-col gap-3 p-4">
      <div className="flex items-center justify-between gap-3">
        <p className="text-xs text-muted-foreground">
          任务虚拟机：从 golden 模板克隆的一次性 VM（静态 IP .101-.199）。主 guest agentworld-guest 只读，不可启停/销毁。
        </p>
        <Button size="sm" variant="outline" onClick={() => void refresh()} disabled={busy !== null}>
          <RefreshCw className={cn('size-3.5', busy === 'refresh' && 'animate-spin')} />
          刷新
        </Button>
      </div>

      <div className="flex items-center gap-2">
        <Input
          value={newName}
          onChange={(e) => setNewName(e.target.value)}
          placeholder="任务 VM 名称（留空自动生成）"
          className="max-w-xs"
        />
        <Button
          size="sm"
          disabled={busy !== null}
          onClick={() =>
            void run('create', '创建', () =>
              window.aw.vmCreate({ name: newName.trim() || undefined, memoryMiB: 2048 })
            ).then(() => setNewName(''))
          }
        >
          {busy === 'create' ? <Loader2 className="size-3.5 animate-spin" /> : <Plus className="size-3.5" />}
          创建
        </Button>
      </div>

      {note && (
        <div
          className={cn(
            'rounded-md border px-3 py-2 text-xs',
            note.ok ? 'border-border text-muted-foreground' : 'border-destructive/40 text-destructive'
          )}
        >
          {note.text}
        </div>
      )}

      <div className="min-h-0 overflow-auto rounded-md border border-border">
        <table className="w-full text-xs">
          <thead className="bg-muted/60 text-left text-muted-foreground">
            <tr>
              <th className="px-3 py-2 font-medium">名称</th>
              <th className="px-3 py-2 font-medium">状态</th>
              <th className="px-3 py-2 font-medium">IP</th>
              <th className="px-3 py-2 font-medium">操作</th>
            </tr>
          </thead>
          <tbody>
            {vms.length === 0 && (
              <tr>
                <td className="px-3 py-4 text-muted-foreground" colSpan={4}>
                  没有虚拟机
                </td>
              </tr>
            )}
            {vms.map((vm) => (
              <tr key={vm.name} className="border-t border-border">
                <td className="px-3 py-2">
                  <div className="flex items-center gap-2">
                    <span className="font-medium">{vm.name}</span>
                    {vm.main && <Badge variant="secondary">主</Badge>}
                    {!vm.main && vm.managed && <Badge variant="outline">任务</Badge>}
                  </div>
                </td>
                <td className="px-3 py-2">{STATE_LABEL[vm.state] ?? vm.state}</td>
                <td className="px-3 py-2 text-muted-foreground">{vm.ip || '-'}</td>
                <td className="px-3 py-2">
                  {vm.main || !vm.managed ? (
                    <span className="text-muted-foreground">受保护</span>
                  ) : confirming === vm.name ? (
                    <div className="flex items-center gap-2">
                      <span className="text-destructive">确认销毁（默认归档）？</span>
                      <Button
                        size="sm"
                        variant="destructive"
                        disabled={busy !== null}
                        onClick={() =>
                          void run(`destroy:${vm.name}`, `销毁 ${vm.name}`, async () => {
                            setConfirming(null)
                            return window.aw.vmDestroy(vm.name)
                          })
                        }
                      >
                        确认
                      </Button>
                      <Button size="sm" variant="ghost" onClick={() => setConfirming(null)}>
                        取消
                      </Button>
                    </div>
                  ) : (
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busy !== null || vm.state === 'running'}
                        onClick={() => void run(`start:${vm.name}`, `启动 ${vm.name}`, () => window.aw.vmStart(vm.name))}
                      >
                        <Play className="size-3.5" />
                        启动
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busy !== null || vm.state !== 'running'}
                        onClick={() => void run(`stop:${vm.name}`, `关闭 ${vm.name}`, () => window.aw.vmStop(vm.name))}
                      >
                        <Square className="size-3.5" />
                        关闭
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busy !== null}
                        onClick={() =>
                          void run(`shot:${vm.name}`, `截图 ${vm.name}`, () => window.aw.vmScreenshot(vm.name))
                        }
                      >
                        <Camera className="size-3.5" />
                        截图
                      </Button>
                      <Button size="sm" variant="ghost" onClick={() => setConfirming(vm.name)} disabled={busy !== null}>
                        <Trash2 className="size-3.5" />
                        销毁
                      </Button>
                    </div>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="flex items-center gap-2">
        <Input value={url} readOnly />
        <Button onClick={() => setSrc(url)}>连接控制台</Button>
      </div>
      <iframe
        title="VM console"
        src={src}
        className="min-h-0 flex-1 rounded-md border border-border bg-black"
        sandbox="allow-scripts allow-same-origin"
      />
    </div>
  )
}
