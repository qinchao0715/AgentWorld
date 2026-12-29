import { Button } from '@/components/ui/button'
import type { ApprovalRequest } from '@/aw'

interface Props {
  request: ApprovalRequest
  onDecide: (approved: boolean) => void
}

/**
 * 高危命令审批（硬约束 4）：Agent 想执行会改变系统状态的命令时，
 * 这里必须由用户明确点「批准」才会真正执行；直接关掉等同拒绝。
 */
export function ApprovalDialog({ request, onDecide }: Props): React.JSX.Element {
  const command = typeof request.args?.command === 'string' ? request.args.command : JSON.stringify(request.args)

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60">
      <div className="w-[560px] max-w-[92vw] rounded-lg border border-border bg-card p-5 shadow-xl">
        <h3 className="text-sm font-semibold">Agent 请求执行需要确认的操作</h3>
        <p className="mt-1 text-xs text-muted-foreground">{request.reason}</p>

        <div className="mt-3">
          <p className="text-[11px] text-muted-foreground">工具</p>
          <p className="font-mono text-xs">{request.tool}</p>
        </div>

        <div className="mt-2">
          <p className="text-[11px] text-muted-foreground">即将在 guest 内执行的命令</p>
          <pre className="mt-1 max-h-40 overflow-auto rounded bg-background/60 p-2 font-mono text-[11px] whitespace-pre-wrap">
            {command}
          </pre>
        </div>

        <div className="mt-4 flex justify-end gap-2">
          <Button variant="ghost" onClick={() => onDecide(false)}>
            拒绝
          </Button>
          <Button variant="destructive" onClick={() => onDecide(true)}>
            批准并执行
          </Button>
        </div>
      </div>
    </div>
  )
}
