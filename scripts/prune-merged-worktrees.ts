#!/usr/bin/env bun
/**
 * 清理已 100% 合入 dev 且工作区干净的陈旧 git worktree:
 *   bun run worktree:prune          只列出可清理项(默认 dry-run)
 *   bun run worktree:prune --apply  执行 git worktree remove 并删除已合并的本地分支
 *
 * 安全铁律:
 *  - 永不碰主检出与当前 cwd 所在 worktree;
 *  - 永不碰任何 dirty(未提交 / 未跟踪)worktree;
 *  - 只清理 HEAD 是 origin/dev 祖先,或 HEAD 精确等于已 MERGED PR headRefOid 的 worktree。
 */
import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'

export interface WorktreeEntry {
  path: string
  head: string
  branch: string | null
}

export function parseWorktreeList(porcelain: string): WorktreeEntry[] {
  const entries: WorktreeEntry[] = []
  let cur: Partial<WorktreeEntry> | null = null
  for (const raw of porcelain.split('\n')) {
    const line = raw.trim()
    if (!line) {
      if (cur?.path && cur.head) entries.push({ path: cur.path, head: cur.head, branch: cur.branch ?? null })
      cur = null
      continue
    }
    if (line.startsWith('worktree ')) cur = { path: line.slice('worktree '.length), branch: null }
    else if (cur && line.startsWith('HEAD ')) cur.head = line.slice('HEAD '.length)
    else if (cur && line.startsWith('branch refs/heads/')) cur.branch = line.slice('branch refs/heads/'.length)
  }
  if (cur?.path && cur.head) entries.push({ path: cur.path, head: cur.head, branch: cur.branch ?? null })
  return entries
}

export interface PruneDecision {
  entry: WorktreeEntry
  action: 'prune' | 'skip'
  reason: string
}

export interface PruneInspectors {
  mainPath: string
  cwdPath: string
  isDirty: (path: string) => boolean
  isAncestorOfDev: (head: string) => boolean
  mergedPrByBranch: ReadonlyMap<string, { number: number; headRefOid: string }>
}

export function classifyWorktree(entry: WorktreeEntry, ins: PruneInspectors): PruneDecision {
  const p = resolve(entry.path)
  if (p === resolve(ins.mainPath)) return { entry, action: 'skip', reason: '主检出' }
  if (p === resolve(ins.cwdPath)) return { entry, action: 'skip', reason: '当前工作区' }
  if (ins.isDirty(p)) return { entry, action: 'skip', reason: '有未提交改动' }
  if (ins.isAncestorOfDev(entry.head)) return { entry, action: 'prune', reason: 'HEAD 已在 origin/dev 历史内' }
  if (entry.branch) {
    const pr = ins.mergedPrByBranch.get(entry.branch)
    if (pr && pr.headRefOid === entry.head) {
      return { entry, action: 'prune', reason: `PR #${pr.number} 已合入且无新提交` }
    }
  }
  return { entry, action: 'skip', reason: '含未合入提交' }
}

function run(cmd: string, args: string[], cwd: string) {
  return spawnSync(cmd, args, { cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
}

if (import.meta.main) {
  const apply = process.argv.includes('--apply')
  const cwd = process.cwd()
  const listRes = run('git', ['worktree', 'list', '--porcelain'], cwd)
  if (listRes.status !== 0) {
    console.error(`✗ git worktree list 失败: ${listRes.stderr.trim()}`)
    process.exit(1)
  }
  const entries = parseWorktreeList(listRes.stdout)
  const mainPath = entries[0]?.path ?? cwd
  const mergedPrByBranch = new Map<string, { number: number; headRefOid: string }>()
  const ghRes = run('gh', ['pr', 'list', '--state', 'merged', '--limit', '300', '--json', 'number,headRefName,headRefOid'], cwd)
  if (ghRes.status === 0 && ghRes.stdout.trim()) {
    try {
      const rows = JSON.parse(ghRes.stdout) as Array<{ number: number; headRefName: string; headRefOid: string }>
      for (const r of rows) {
        if (r.headRefName && r.headRefOid && !mergedPrByBranch.has(r.headRefName)) {
          mergedPrByBranch.set(r.headRefName, { number: r.number, headRefOid: r.headRefOid })
        }
      }
    } catch { /* ignore malformed JSON */ }
  }

  const decisions = entries.map(entry => classifyWorktree(entry, {
    mainPath,
    cwdPath: cwd,
    isDirty: (p) => run('git', ['-C', p, 'status', '--porcelain'], cwd).stdout.trim().length > 0,
    isAncestorOfDev: (head) => run('git', ['merge-base', '--is-ancestor', head, 'origin/dev'], cwd).status === 0,
    mergedPrByBranch,
  }))

  const toPrune = decisions.filter(d => d.action === 'prune')
  const kept = decisions.filter(d => d.action === 'skip')
  console.log(`可安全清理 ${toPrune.length} 个,保留 ${kept.length} 个${apply ? '' : '(演练模式,加 --apply 执行)'}:`)
  for (const d of toPrune) {
    console.log(`  ${apply ? '×' : '-'} ${d.entry.path} [${d.entry.branch ?? 'detached'}@${d.entry.head.slice(0, 8)}] — ${d.reason}`)
    if (apply) {
      const rm = run('git', ['worktree', 'remove', d.entry.path], cwd)
      if (rm.status !== 0) console.error(`    ⚠️ 移除失败: ${rm.stderr.trim()}`)
      else if (d.entry.branch) run('git', ['branch', '-D', d.entry.branch], cwd)
    }
  }
  for (const d of kept) {
    console.log(`  · 保留 ${d.entry.path} [${d.entry.branch ?? 'detached'}] — ${d.reason}`)
  }
}
