import { describe, expect, it } from 'vitest'
import { classifyWorktree, parseWorktreeList } from './prune-merged-worktrees'

describe('prune-merged-worktrees', () => {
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
      isAncestorOfDev: (h: string) => h === 'anc',
      mergedPrByBranch: new Map([['feat/done', { number: 42, headRefOid: 'prsha' }]]),
    }
    expect(classifyWorktree({ path: '/repo', head: 'anc', branch: 'dev' }, base).action).toBe('skip')
    expect(classifyWorktree({ path: '/wt-cur', head: 'anc', branch: null }, base).action).toBe('skip')
    expect(classifyWorktree({ path: '/wt-dirty', head: 'anc', branch: null }, base).action).toBe('skip')
    expect(classifyWorktree({ path: '/wt-unmerged', head: 'newsha', branch: 'feat/wip' }, base).action).toBe('skip')
    expect(classifyWorktree({ path: '/wt-moved', head: 'newer', branch: 'feat/done' }, base).action).toBe('skip')
    expect(classifyWorktree({ path: '/wt-anc', head: 'anc', branch: null }, base).action).toBe('prune')
    expect(classifyWorktree({ path: '/wt-pr', head: 'prsha', branch: 'feat/done' }, base)).toMatchObject({ action: 'prune', reason: expect.stringContaining('#42') })
  })
})
