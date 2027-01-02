import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { classifyWorktree, parseWorktreeList, worktreeIdleMs } from './prune-merged-worktrees'

const DAY = 24 * 60 * 60_000

describe('prune-merged-worktrees', () => {
  it('闲了多久 = 离最近一次动它;读不到当刚动过', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wt-idle-'))
    try {
      const now = Date.now()
      mkdirSync(join(dir, 'logs'))
      for (const [f, days] of [['HEAD', 9], ['index', 5], ['logs/HEAD', 2], ['gitdir', 9]] as const) {
        writeFileSync(join(dir, f), 'x')
        utimesSync(join(dir, f), new Date(now - days * DAY), new Date(now - days * DAY))
      }
      expect(Math.round(worktreeIdleMs(dir, now) / DAY)).toBe(2)
      expect(worktreeIdleMs(join(dir, 'missing'), now)).toBe(0)
      expect(worktreeIdleMs(null, now)).toBe(0)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('解析 git worktree list --porcelain', () => {
    const out = parseWorktreeList([
      'worktree /repo',
      'HEAD 1111111111111111111111111111111111111111',
      'branch refs/heads/dev',
      '',
      'worktree /wt-1',
      'HEAD 2222222222222222222222222222222222222222',
      'detached',
      '',
    ].join('\n'))
    expect(out).toEqual([
      { path: '/repo', head: '1111111111111111111111111111111111111111', branch: 'dev' },
      { path: '/wt-1', head: '2222222222222222222222222222222222222222', branch: null },
    ])
  })

  it('只清理干净且已合入的 worktree,绝不碰主检出、当前目录、脏树与未合入提交', () => {
    const base = {
      mainPath: '/repo',
      cwdPath: '/wt-cur',
      isDirty: (p: string) => p === '/wt-dirty',
      idleMs: (p: string) => (p === '/wt-fresh' ? 60_000 : 3 * DAY),
      isAncestorOfDev: (h: string) => h === 'anc',
      mergedPrByBranch: new Map([['feat/done', { number: 42, headRefOid: 'prsha' }]]),
    }
    expect(classifyWorktree({ path: '/repo', head: 'anc', branch: 'dev' }, base).action).toBe('skip')
    expect(classifyWorktree({ path: '/wt-cur', head: 'anc', branch: null }, base).action).toBe('skip')
    expect(classifyWorktree({ path: '/wt-dirty', head: 'anc', branch: null }, base).action).toBe('skip')
    expect(classifyWorktree({ path: '/wt-unmerged', head: 'newsha', branch: 'feat/wip' }, base).action).toBe('skip')
    expect(classifyWorktree({ path: '/wt-moved', head: 'newer', branch: 'feat/done' }, base).action).toBe('skip')
    // 别的 agent 刚从 dev 建好、还没动手:HEAD 就在 dev 上,看着像「已合入」
    expect(classifyWorktree({ path: '/wt-fresh', head: 'anc', branch: 'feat/new' }, base)).toMatchObject({ action: 'skip', reason: expect.stringContaining('24 小时') })
    expect(classifyWorktree({ path: '/wt-anc', head: 'anc', branch: null }, base).action).toBe('prune')
    expect(classifyWorktree({ path: '/wt-pr', head: 'prsha', branch: 'feat/done' }, base)).toMatchObject({ action: 'prune', reason: expect.stringContaining('#42') })
  })
})
