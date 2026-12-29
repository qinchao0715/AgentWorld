import { useEffect, useState } from 'react'

import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'

export function VmPanel(): React.JSX.Element {
  const [url, setUrl] = useState('')
  const [src, setSrc] = useState('')

  useEffect(() => {
    void window.aw.vmConsoleUrl().then(setUrl)
  }, [])

  return (
    <div className="flex h-full flex-col gap-3 p-4">
      <p className="text-xs text-muted-foreground">
        虚拟机控制台：noVNC 嵌入 guest（127.0.0.1:6080 → QEMU VNC 127.0.0.1:5901）
      </p>
      <div className="flex items-center gap-2">
        <Input value={url} readOnly />
        <Button onClick={() => setSrc(url)}>连接</Button>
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
