import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'

interface Props {
  title: string
  hint: string
}

export function PlaceholderPanel({ title, hint }: Props): React.JSX.Element {
  return (
    <div className="p-4">
      <Card>
        <CardHeader>
          <CardTitle className="text-sm">{title}</CardTitle>
          <CardDescription>{hint}</CardDescription>
        </CardHeader>
        <CardContent className="text-xs text-muted-foreground">未接入</CardContent>
      </Card>
    </div>
  )
}
