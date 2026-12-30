import { readFile, unlink } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'

import { simpleGit } from 'simple-git'

// M03 的数据来源：AgentWorld 仓库本身（基线提交之后的所有改动都能被看到）。
// 主进程只做「读 diff + 三个明确的 git 动作（暂存/取消暂存/撤销）」，
// 不接受渲染层传来的任意命令——动作是枚举，路径必须落在仓库内且不在 .git 下。
const FALLBACK_ROOT = process.env.AW_REPO_ROOT ?? resolve(__dirname, '../../..')
const MAX_FILE_BYTES = 512 * 1024

/** 对比基线：head = HEAD vs 工作区（默认）；index = 暂存区 vs 工作区 */
export type DiffScope = 'head' | 'index'

export type GitAction = 'stage' | 'unstage' | 'discard'

export interface ChangedFile {
  path: string
  index: string
  working: string
  /** index 侧有改动（已暂存） */
  staged: boolean
  additions: number
  deletions: number
}

export interface DiffTotals {
  additions: number
  deletions: number
}

export interface FileDiff {
  path: string
  scope: DiffScope
  original: string
  modified: string
  deleted: boolean
  truncated: boolean
}

export interface GitActionResult {
  ok: true
  action: GitAction
  path: string
  ms: number
}

function git(baseDir = FALLBACK_ROOT) {
  return simpleGit({ baseDir, maxConcurrentProcesses: 1 })
}

// 仓库根必须从 git 自己问出来：打包后 __dirname 指向 out/main，按相对层级猜会偏
// （实测偏到 agentworld/，于是 "agentworld/eval/run.js" 被拼成 agentworld/agentworld/… 读不到 → 误判「已删除」）
let rootCache: string | null = null
async function repoRoot(): Promise<string> {
  if (rootCache) return rootCache
  if (process.env.AW_REPO_ROOT) {
    rootCache = process.env.AW_REPO_ROOT
    return rootCache
  }
  const top = (await git().revparse(['--show-toplevel'])).trim()
  rootCache = top || FALLBACK_ROOT
  return rootCache
}

/** 仓库内路径的统一护栏：越界 / 进 .git 一律拒绝 */
async function safeAbs(relPath: string): Promise<{ root: string; abs: string } | null> {
  if (typeof relPath !== 'string' || !relPath.trim()) return null
  const root = await repoRoot()
  const abs = resolve(join(root, relPath))
  if (!abs.startsWith(resolve(root) + sep)) return null
  if (relPath.split(/[\\/]/).some((p) => p === '.git')) return null
  return { root, abs }
}

/** `git diff --numstat HEAD`：一次拿到每个文件的增删行数（含已暂存 + 未暂存） */
async function numstat(root: string): Promise<Map<string, { additions: number; deletions: number }>> {
  const map = new Map<string, { additions: number; deletions: number }>()
  try {
    const out = await git(root).raw(['diff', '--numstat', 'HEAD'])
    for (const line of out.split('\n')) {
      const parts = line.split('\t')
      if (parts.length < 3) continue
      const [a, d] = parts
      const path = parts.slice(2).join('\t')
      const binary = a === '-' || d === '-'
      map.set(path, { additions: binary ? 0 : Number(a) || 0, deletions: binary ? 0 : Number(d) || 0 })
    }
  } catch {
    // 没有 HEAD（空仓库）或 git 报错：统计留空，不影响列表
  }
  return map
}

/** 未跟踪文件不在 numstat 里：自己数行（二进制/超大文件记 0） */
async function countLines(abs: string): Promise<number> {
  try {
    const buf = await readFile(abs)
    if (buf.byteLength > MAX_FILE_BYTES || buf.includes(0)) return 0
    const text = buf.toString('utf8')
    if (text === '') return 0
    return text.split('\n').length - (text.endsWith('\n') ? 1 : 0)
  } catch {
    return 0
  }
}

export async function listChangedFiles(): Promise<
  { root: string; files: ChangedFile[]; totals: DiffTotals } | { error: string }
> {
  try {
    const root = await repoRoot()
    const status = await git(root).status()
    const nums = await numstat(root)

    const files: ChangedFile[] = []
    for (const f of status.files) {
      const untracked = f.index === '?' && f.working_dir === '?'
      const stat = untracked
        ? { additions: await countLines(join(root, f.path)), deletions: 0 }
        : (nums.get(f.path) ?? { additions: 0, deletions: 0 })
      files.push({
        path: f.path,
        index: f.index,
        working: f.working_dir,
        staged: f.index !== ' ' && f.index !== '?',
        additions: stat.additions,
        deletions: stat.deletions
      })
    }

    const totals = files.reduce(
      (acc, f) => ({ additions: acc.additions + f.additions, deletions: acc.deletions + f.deletions }),
      { additions: 0, deletions: 0 }
    )
    return { root, files, totals }
  } catch (err) {
    return { error: `读取 git 状态失败：${(err as Error).message}` }
  }
}

export async function readFileDiff(relPath: string, scope: DiffScope = 'head'): Promise<FileDiff | { error: string }> {
  let target: { root: string; abs: string } | null
  try {
    target = await safeAbs(relPath)
  } catch (err) {
    return { error: `定位仓库根失败：${(err as Error).message}` }
  }
  if (!target) return { error: typeof relPath === 'string' && relPath.trim() ? '路径越界，拒绝读取' : '路径为空' }
  const { root, abs } = target

  let original = ''
  try {
    // scope=index 时基线换成暂存区里的那份（`git show :path`），用来回答「我到底暂存了什么」
    original = await git(root).show([scope === 'index' ? `:${relPath}` : `HEAD:${relPath}`])
  } catch {
    // 新增（未跟踪/未暂存）文件：基线侧留空
    original = ''
  }

  let modified = ''
  let deleted = false
  let truncated = false
  try {
    const buf = await readFile(abs)
    if (buf.byteLength > MAX_FILE_BYTES) {
      modified = buf.subarray(0, MAX_FILE_BYTES).toString('utf8')
      truncated = true
    } else {
      modified = buf.toString('utf8')
    }
  } catch {
    // 文件被删除：新侧留空
    deleted = true
  }

  if (original.length > MAX_FILE_BYTES) {
    original = original.slice(0, MAX_FILE_BYTES)
    truncated = true
  }

  return { path: relPath, scope, original, modified, deleted, truncated }
}

const ACTION_LABEL: Record<GitAction, string> = {
  stage: '暂存',
  unstage: '取消暂存',
  discard: '撤销'
}

/**
 * 三个明确的 git 动作（渲染层只能传这三个枚举值）：
 * - stage：`git add -- <path>`
 * - unstage：`git restore --staged -- <path>`
 * - discard：未跟踪文件直接删除；已跟踪文件用 `git restore --source=HEAD --staged --worktree` 一次清干净
 */
export async function applyGitAction(
  relPath: string,
  action: GitAction
): Promise<GitActionResult | { error: string }> {
  const label = ACTION_LABEL[action]
  if (!label) return { error: '未知动作' }

  let target: { root: string; abs: string } | null
  try {
    target = await safeAbs(relPath)
  } catch (err) {
    return { error: `定位仓库根失败：${(err as Error).message}` }
  }
  if (!target) return { error: '路径越界，拒绝操作' }
  const { root, abs } = target

  const started = Date.now()
  try {
    if (action === 'stage') {
      await git(root).add(['--', relPath])
    } else if (action === 'unstage') {
      await git(root).raw(['restore', '--staged', '--', relPath])
    } else {
      const porcelain = (await git(root).raw(['status', '--porcelain', '--', relPath])).trim()
      if (porcelain.startsWith('??')) {
        await unlink(abs)
      } else {
        await git(root).raw(['restore', '--source=HEAD', '--staged', '--worktree', '--', relPath])
      }
    }
    return { ok: true, action, path: relPath, ms: Date.now() - started }
  } catch (err) {
    return { error: `${label}失败：${(err as Error).message}` }
  }
}

export type GitBulkAction = 'stage' | 'discard'

/**
 * 全部暂存 / 全部撤销：逐个文件复用 applyGitAction（还是同一套路径护栏），
 * 不用 `git add -A` / `git clean -fd`——后者会顺手动到列表之外的路径。
 */
export async function applyGitActionAll(
  action: GitBulkAction
): Promise<{ ok: true; action: GitBulkAction; count: number; failed: number; ms: number } | { error: string }> {
  if (action !== 'stage' && action !== 'discard') return { error: '未知动作' }
  const listed = await listChangedFiles()
  if ('error' in listed) return { error: listed.error }
  if (listed.files.length === 0) return { error: '没有可操作的改动' }

  const started = Date.now()
  let count = 0
  let failed = 0
  for (const file of listed.files) {
    const r = await applyGitAction(file.path, action)
    if ('error' in r) failed += 1
    else count += 1
  }
  return { ok: true, action, count, failed, ms: Date.now() - started }
}
