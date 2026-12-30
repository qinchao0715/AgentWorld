import { readFile } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'

import { simpleGit } from 'simple-git'

// M03 的数据来源：AgentWorld 仓库本身（基线提交之后的所有改动都能被看到）。
// 主进程只负责「读」，不写任何文件。
const FALLBACK_ROOT = process.env.AW_REPO_ROOT ?? resolve(__dirname, '../../..')
const MAX_FILE_BYTES = 512 * 1024

export interface ChangedFile {
  path: string
  index: string
  working: string
}

export interface FileDiff {
  path: string
  original: string
  modified: string
  deleted: boolean
  truncated: boolean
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

export async function listChangedFiles(): Promise<{ root: string; files: ChangedFile[] } | { error: string }> {
  try {
    const root = await repoRoot()
    const status = await git(root).status()
    return {
      root,
      files: status.files.map((f) => ({
        path: f.path,
        index: f.index,
        working: f.working_dir
      }))
    }
  } catch (err) {
    return { error: `读取 git 状态失败：${(err as Error).message}` }
  }
}

export async function readFileDiff(relPath: string): Promise<FileDiff | { error: string }> {
  if (typeof relPath !== 'string' || !relPath.trim()) return { error: '路径为空' }

  let root: string
  try {
    root = await repoRoot()
  } catch (err) {
    return { error: `定位仓库根失败：${(err as Error).message}` }
  }

  const abs = resolve(join(root, relPath))
  // 越界防护：只允许读仓库内的文件
  if (!abs.startsWith(resolve(root) + sep)) return { error: '路径越界，拒绝读取' }

  let original = ''
  try {
    original = await git(root).show([`HEAD:${relPath}`])
  } catch {
    // 新增（未跟踪）文件：HEAD 里没有，原侧留空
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

  return { path: relPath, original, modified, deleted, truncated }
}
