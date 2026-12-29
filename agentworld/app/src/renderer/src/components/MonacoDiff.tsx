import { useEffect, useRef } from 'react'

import * as monaco from 'monaco-editor'

export type DiffMode = 'side' | 'inline'

interface Props {
  original: string
  modified: string
  path: string
  mode: DiffMode
}

let envReady = false

/**
 * Diff 视图不需要语言服务（TS/JSON 校验等），这里用一个空 worker 占位。
 * 原因：打包后页面是 file://，加载真实 worker 文件会因源限制失败；空 worker 不报错也不影响 diff 渲染。
 */
function setupMonacoEnv(): void {
  if (envReady) return
  envReady = true
  ;(self as unknown as { MonacoEnvironment: monaco.Environment }).MonacoEnvironment = {
    getWorker: () => {
      const blob = new Blob(['self.onmessage = function () {}'], { type: 'application/javascript' })
      return new Worker(URL.createObjectURL(blob))
    }
  }
}

const LANG_BY_EXT: Record<string, string> = {
  ts: 'typescript',
  tsx: 'typescript',
  js: 'javascript',
  jsx: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  json: 'json',
  css: 'css',
  html: 'html',
  md: 'markdown',
  yaml: 'yaml',
  yml: 'yaml',
  sh: 'shell',
  py: 'python',
  xml: 'xml',
  svg: 'xml',
  java: 'java',
  go: 'go',
  rs: 'rust',
  sql: 'sql'
}

function languageOf(path: string): string {
  const ext = path.split('.').pop()?.toLowerCase() ?? ''
  return LANG_BY_EXT[ext] ?? 'plaintext'
}

export function MonacoDiff({ original, modified, path, mode }: Props): React.JSX.Element {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const editorRef = useRef<monaco.editor.IStandaloneDiffEditor | null>(null)

  useEffect(() => {
    const host = containerRef.current
    if (!host) return

    setupMonacoEnv()
    const language = languageOf(path)

    const editor = monaco.editor.createDiffEditor(host, {
      automaticLayout: true,
      readOnly: true,
      renderSideBySide: mode === 'side',
      theme: 'vs-dark',
      fontSize: 12,
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
      renderOverviewRuler: false
    })
    editorRef.current = editor

    const originalModel = monaco.editor.createModel(original, language)
    const modifiedModel = monaco.editor.createModel(modified, language)
    editor.setModel({ original: originalModel, modified: modifiedModel })

    return () => {
      editor.setModel(null)
      originalModel.dispose()
      modifiedModel.dispose()
      editor.dispose()
      editorRef.current = null
    }
    // mode 只在下面单独同步，不参与重建
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [original, modified, path])

  useEffect(() => {
    editorRef.current?.updateOptions({ renderSideBySide: mode === 'side' })
  }, [mode])

  return <div ref={containerRef} className="h-full w-full" />
}
