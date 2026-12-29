import { Badge } from '@/components/ui/badge'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { ScrollArea } from '@/components/ui/scroll-area'
import type { ApprovalRecord } from '@/aw'

interface Props {
  records: ApprovalRecord[]
}

function commandOf(record: ApprovalRecord): string {
  const cmd = record.args?.command
  if (typeof cmd === 'string') return cmd
  return JSON.stringify(record.args)
}

export function ApprovalPanel({ records }: Props): React.JSX.Element {
  return (
    <div className="flex h-full flex-col gap-3 p-4">
      <p className="text-xs text-muted-foreground">
        高危操作二次确认记录（本次会话）。每一次批准/拒绝都会写入审计日志
        <span className="font-mono"> agentworld\logs\audit.log</span>。
      </p>

      {records.length === 0 ? (
        <Card>
          <CardHeader>
            <CardTitle className="text-sm">暂无审批记录</CardTitle>
          </CardHeader>
          <CardContent className="text-xs text-muted-foreground">
            Agent 执行 rm / chmod / systemctl 这类命令时会先弹窗询问。
          </CardContent>
        </Card>
      ) : (
        <ScrollArea className="min-h-0 flex-1">
          <div className="flex flex-col gap-2">
            {records.map((record) => (
              <Card key={record.requestId} className="gap-2 py-3">
                <CardHeader className="px-3">
                  <CardTitle className="flex items-center gap-2 text-xs">
                    <Badge variant={record.approved ? 'default' : 'destructive'}>
                      {record.approved ? '已批准' : '已拒绝'}
                    </Badge>
                    <span className="font-mono">{record.tool}</span>
                    <span className="ml-auto text-[10px] text-muted-foreground">
                      {new Date(record.at).toLocaleTimeString()}
                    </span>
                  </CardTitle>
                </CardHeader>
                <CardContent className="px-3">
                  <pre className="max-h-32 overflow-auto rounded bg-background/60 p-2 font-mono text-[11px] whitespace-pre-wrap">
                    {commandOf(record)}
                  </pre>
                  <p className="mt-1 text-[11px] text-muted-foreground">{record.reason}</p>
                </CardContent>
              </Card>
            ))}
          </div>
        </ScrollArea>
      )}
    </div>
  )
}
