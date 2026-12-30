import { forwardRef, useEffect, useImperativeHandle, useRef } from 'react'

import * as monaco from 'monaco-editor'
// 真 worker（内联成 blob，file:// 下可用）。此前用空 worker 占位，
// 但 Monaco 的文本 diff 就在 worker 里算，空 worker 会导致永远算不出差异、
// 页面上一条增删高亮都没有（CDP 实测 .line-insert/.line-delete 均为 0）。
import EditorWorker from '../workers/monaco-editor.worker?worker&inline'

export type DiffMode = 'side' | 'inline'

export interface DiffStats {
  count: number
  /** -1 表示尚未跳转；否则为当前改动序号（0 起） */
  index: number
}

export interface MonacoDiffHandle {
  goTo(delta: 1 | -1): void
}

interface Props {
  original: string
  modified: string
  path: string
  mode: DiffMode
  onStats?: (stats: DiffStats) => void
}

let envReady = false
const THEME = 'aw-diff-dark'

/**
 * Monaco 环境：给 worker 传真正的 editor.worker（?worker&inline → blob，file:// 可用）。
 * 关键点：diff 计算、词法分析都在 worker 里；用空 worker 会静默丢差异高亮。
 */
function setupMonacoEnv(): void {
  if (envReady) return
  envReady = true
  ;(self as unknown as { MonacoEnvironment: monaco.Environment }).MonacoEnvironment = {
    getWorker: () => new EditorWorker()
  }

  // 默认 vs-dark 的增删底色偏暗，投影/缩放屏上几乎看不见；这里显式加浓
  monaco.editor.defineTheme(THEME, {
    base: 'vs-dark',
    inherit: true,
    rules: [],
    colors: {
      'diffEditor.insertedLineBackground': '#1c3d24',
      'diffEditor.removedLineBackground': '#43201f',
      'diffEditor.insertedTextBackground': '#2ea04366',
      'diffEditor.removedTextBackground': '#f8514966',
      'diffEditorGutter.insertedLineBackground': '#2ea04344',
      'diffEditorGutter.removedLineBackground': '#f8514944',
      'diffEditorOverview.insertedMarkerForeground': '#3fb950',
      'diffEditorOverview.removedMarkerForeground': '#f85149',
      'diffEditor.border': '#3a3a3a'
    }
  })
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

export const MonacoDiff = forwardRef<MonacoDiffHandle, Props>(function MonacoDiff(
  { original, modified, path, mode, onStats },
  ref
): React.JSX.Element {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const editorRef = useRef<monaco.editor.IStandaloneDiffEditor | null>(null)
  const changesRef = useRef<monaco.editor.ILineChange[]>([])
  const indexRef = useRef(-1)
  const onStatsRef = useRef(onStats)

  useEffect(() => {
    onStatsRef.current = onStats
  }, [onStats])

  useImperativeHandle(
    ref,
    () => ({
      goTo(delta: 1 | -1): void {
        const diffEditor = editorRef.current
        const changes = changesRef.current
        if (!diffEditor || changes.length === 0) return

        let next = indexRef.current
        next = next < 0 ? (delta > 0 ? 0 : changes.length - 1) : (next + delta + changes.length) % changes.length
        indexRef.current = next

        const change = changes[next]
        const isDeletionOnly = change.modifiedEndLineNumber < change.modifiedStartLineNumber
        const editor = isDeletionOnly ? diffEditor.getOriginalEditor() : diffEditor.getModifiedEditor()
        const start = isDeletionOnly ? change.originalStartLineNumber : change.modifiedStartLineNumber
        const end = isDeletionOnly ? change.originalEndLineNumber : change.modifiedEndLineNumber

        editor.revealLineInCenter(Math.max(start, 1))
        editor.setSelection({ startLineNumber: start, startColumn: 1, endLineNumber: Math.max(end, start), endColumn: 1 })
        editor.focus()
        onStatsRef.current?.({ count: changes.length, index: next })
      }
    }),
    []
  )

  useEffect(() => {
    const host = containerRef.current
    if (!host) return

    setupMonacoEnv()
    const language = languageOf(path)

    const editor = monaco.editor.createDiffEditor(host, {
      automaticLayout: true,
      readOnly: true,
      renderSideBySide: mode === 'side',
      theme: THEME,
      fontSize: 12,
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
      renderOverviewRuler: false,
      renderIndicators: true,
      diffWordWrap: 'off'
    })
    editorRef.current = editor

    const originalModel = monaco.editor.createModel(original, language)
    const modifiedModel = monaco.editor.createModel(modified, language)
    editor.setModel({ original: originalModel, modified: modifiedModel })

    const syncStats = (): void => {
      const current = editorRef.current
      if (!current) return
      const raw = current.getLineChanges() ?? []
      changesRef.current = [...raw].sort((a, b) => {
        const ak = a.modifiedStartLineNumber || a.originalStartLineNumber
        const bk = b.modifiedStartLineNumber || b.originalStartLineNumber
        return ak - bk
      })
      indexRef.current = -1
      onStatsRef.current?.({ count: changesRef.current.length, index: -1 })
    }
    const sub = editor.onDidUpdateDiff(syncStats)
    syncStats()

    return () => {
      sub.dispose()
      changesRef.current = []
      indexRef.current = -1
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
})
