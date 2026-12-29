import { useEffect, useRef, useState } from 'react'

import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { ScrollArea } from '@/components/ui/scroll-area'

export type TimelineItem =
  | { kind: 'user'; id: string; text: string }
  | { kind: 'assistant'; id: string; text: string }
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
}

export function SessionPanel({ items, running, onSend }: Props): React.JSX.Element {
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

  return (
    <div className="flex h-full flex-col">
      <ScrollArea className="min-h-0 flex-1">
        <div className="mx-auto flex max-w-3xl flex-col gap-3 px-4 py-4">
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
                    {JSON.stringify(item.args, null, 2)}
                  </pre>
                  {item.output && (
                    <pre className="max-h-64 overflow-auto rounded bg-background/60 p-2 text-[11px] whitespace-pre-wrap">
                      {item.output}
                    </pre>
                  )}
                </CardContent>
              </Card>
            )
          })}
          <div ref={bottomRef} />
        </div>
      </ScrollArea>

      <div className="flex items-center gap-2 border-t border-border bg-card px-4 py-3">
        <Input
          value={draft}
          placeholder={running ? 'Agent 正在执行…' : '输入指令，回车发送'}
          disabled={running}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault()
              submit()
            }
          }}
        />
        <Button disabled={running || !draft.trim()} onClick={submit}>
          {running ? '执行中' : '发送'}
        </Button>
      </div>
    </div>
  )
}
