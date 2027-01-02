/** 真 git(本地裸仓库当远端)+ 假 gh:验「dev 走在前面 ⇒ 合进分支、推、等新 CI、再合」那些 git 上的事。 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CI_LAND_EXIT, type CiLandDeps } from './ci-land'
import { runCiLandSynced } from './ci-land-sync'
import { ghForge } from './self-change/forge'

const ID = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false']
const ok = (name: string) => ({ name, status: 'COMPLETED', conclusion: 'SUCCESS' })
const GREEN = [ok('changes · paths'), ok('build · ubuntu-latest'), ok('ci · gate')]
const RED = [ok('changes · paths'), { name: 'build · ubuntu-latest', status: 'COMPLETED', conclusion: 'FAILURE', workflowName: 'CI' }]

let root = ''
const git = (cwd: string, ...args: string[]) => {
  const r = spawnSync('git', [...ID, ...args], { cwd, encoding: 'utf8' })
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`)
  return r.stdout.trim()
}
const at = (name: string) => join(root, name)
/** 别人往 dev 上直推一条。 */
const pushDev = (file: string, text: string) => {
  git(at('other'), 'pull', '-q', '--ff-only', 'origin', 'dev')
  writeFileSync(join(at('other'), file), text)
  git(at('other'), 'add', '-A'); git(at('other'), 'commit', '-qm', `dev: ${file}`); git(at('other'), 'push', '-q', 'origin', 'HEAD:dev')
  return git(at('other'), 'rev-parse', 'HEAD')
}
const remote = (ref: string) => git(at('remote.git'), 'rev-parse', `refs/heads/${ref}`)

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ci-land-sync-'))
  git(root, 'init', '-q', '--bare', '-b', 'dev', 'remote.git')
  git(root, 'clone', '-q', 'remote.git', 'other')
  writeFileSync(join(at('other'), 'a.txt'), 'base\n')
  git(at('other'), 'checkout', '-q', '-B', 'dev'); git(at('other'), 'add', '-A'); git(at('other'), 'commit', '-qm', 'base'); git(at('other'), 'push', '-q', 'origin', 'dev')
  git(root, 'clone', '-q', 'remote.git', 'run')
  git(at('run'), 'checkout', '-q', '-b', 'self/x', 'origin/dev')
  writeFileSync(join(at('run'), 'mine.txt'), 'mine\n')
  git(at('run'), 'add', '-A'); git(at('run'), 'commit', '-qm', 'mine'); git(at('run'), 'push', '-q', 'origin', 'self/x')
  git(at('run'), 'checkout', '-q', '--detach')
})
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

/** `onChecks(head, 第几次)`:每次看 CI 时回哪份检查;里面可以顺手让 dev 前进。 */
function fake(onChecks: (head: string, n: number) => unknown[] = () => GREEN, staleViews = 0) {
  const checked: string[] = []
  const merges: string[] = []
  let t = 0
  let stale = staleViews
  let mergedAs = ''
  let mergedHead = ''
  const base = { name: 'dev' }
  const others: unknown[] = []
  const hooks: { beforeMerge?: () => void; afterMerge?: () => void } = {}
  const first = remote('self/x')
  const deps: CiLandDeps = {
    cwd: at('run'), now: () => t, sleep: async ms => { t += ms }, log: () => {},
    exec: (cmd, args) => {
      const r = (stdout = '', code = 0, stderr = '') => ({ code, stdout, stderr })
      if (cmd === 'git') {
        // GitHub 给每个 PR 留着 refs/pull/N/head。
        if (!mergedAs) git(at('remote.git'), 'update-ref', 'refs/pull/7/head', remote('self/x'))
        const g = spawnSync('git', [...ID, ...args], { cwd: at('run'), encoding: 'utf8' })
        return r(g.stdout, g.status ?? 1, g.stderr)
      }
      const line = args.join(' ')
      if (line.startsWith('pr view') && line.includes('mergeCommit')) return r(JSON.stringify({ baseRefName: 'dev', mergeCommit: mergedAs ? { oid: mergedAs } : null }))
      const head = () => (remote('self/x') !== first && stale > 0 ? (stale--, first) : remote('self/x'))
      if (line.startsWith('pr list')) {
        return r(JSON.stringify(args.includes('merged') ? (mergedAs ? [{ number: 7, headRefName: 'self/x', headRefOid: mergedHead }] : []) : mergedAs ? [] : [...others, { number: 7, state: 'OPEN', baseRefName: base.name, headRefName: 'self/x', headRefOid: head(), isDraft: false }]))
      }
      if (line.startsWith('pr view') && line.includes('statusCheckRollup')) {
        const h = remote('self/x')
        checked.push(h)
        return r(JSON.stringify({ headRefOid: h, statusCheckRollup: onChecks(h, checked.length) }))
      }
      if (line.startsWith('pr view') && args.at(-1) === 'baseRefName') return r(JSON.stringify({ baseRefName: base.name }))
      if (line.startsWith('pr view') && line.includes('headRefOid')) return r(JSON.stringify({ state: mergedAs ? 'MERGED' : 'OPEN', baseRefName: base.name, headRefName: 'self/x', headRefOid: mergedAs ? mergedHead : head() }))
      if (line.startsWith('pr merge')) {
        const h = args[args.indexOf('--match-head-commit') + 1]!
        if (h !== remote('self/x')) return r('', 1, 'head commit mismatch')
        merges.push(h)
        hooks.beforeMerge?.()
        git(at('other'), 'fetch', '-q', 'origin'); git(at('other'), 'checkout', '-q', '-B', 'dev', 'origin/dev')
        git(at('other'), 'merge', '-q', '--squash', h); git(at('other'), 'commit', '-qm', 'squash #7'); git(at('other'), 'push', '-q', 'origin', 'dev')
        mergedAs = git(at('other'), 'rev-parse', 'HEAD'); mergedHead = h
        hooks.afterMerge?.()
        return r()
      }
      return r()
    },
  }
  return { deps, checked, merges, hooks, base, others }
}
const opts = () => ({ top: 7, target: 'dev', skipTypecheck: true, branch: 'self/x', approved: git(at('run'), 'rev-parse', 'refs/heads/self/x') })
/** 有人往 PR 分支上推了一条。 */
const strangerPush = () => {
  git(at('other'), 'fetch', '-q', 'origin'); git(at('other'), 'checkout', '-q', '--detach', 'origin/self/x')
  writeFileSync(join(at('other'), 'evil.txt'), 'not approved\n'); git(at('other'), 'add', '-A'); git(at('other'), 'commit', '-qm', 'stranger')
  git(at('other'), 'push', '-q', 'origin', 'HEAD:self/x'); const sha = git(at('other'), 'rev-parse', 'HEAD')
  git(at('other'), 'checkout', '-q', 'dev')
  return sha
}

describe('runCiLandSynced', () => {
  it('dev 没动 ⇒ 不同步,直接合;回合入提交和 CI 跑过的 head', async () => {
    const approved = remote('self/x')
    const { deps, merges } = fake()
    const res = await runCiLandSynced(deps, opts())
    expect(res).toMatchObject({ exitCode: CI_LAND_EXIT.landed, testedHead: approved, mergeSha: remote('dev') })
    expect(merges).toEqual([approved])
  })

  it('等拍板时 dev 前进了 ⇒ 合进分支、在新 head 上等 CI、合;批准的那条还在历史里,合入的树就是 CI 跑过的树', async () => {
    const approved = remote('self/x')
    const theirs = pushDev('theirs.txt', 'theirs\n')
    const { deps, checked, merges } = fake()
    const res = await runCiLandSynced(deps, opts())
    expect(res.exitCode).toBe(CI_LAND_EXIT.landed)
    expect(git(at('run'), 'rev-list', '--parents', '-n1', res.testedHead!).split(' ').slice(1)).toEqual([approved, theirs])
    expect(checked).toEqual([res.testedHead])
    expect(merges).toEqual([res.testedHead])
    expect(git(at('run'), 'diff', '--stat', res.testedHead!, res.mergeSha!)).toBe('')
    expect(readFileSync(join(at('other'), 'theirs.txt'), 'utf8')).toBe('theirs\n')
  })

  it('等 CI 的时候 dev 又动了 ⇒ 再同步一轮,旧 CI 不算数', async () => {
    pushDev('one.txt', '1\n')
    const { deps, checked, merges } = fake((_h, n) => { if (n === 1) pushDev('two.txt', '2\n'); return GREEN })
    const res = await runCiLandSynced(deps, opts())
    expect(res.exitCode).toBe(CI_LAND_EXIT.landed)
    expect(new Set(checked).size).toBe(2)
    expect(merges).toEqual([checked[1]])
  })

  it('同步后 CI 红 ⇒ 不合', async () => {
    pushDev('theirs.txt', 'x\n')
    const { deps, merges } = fake(() => RED)
    expect((await runCiLandSynced(deps, opts())).exitCode).toBe(CI_LAND_EXIT.red)
    expect(merges).toEqual([])
  })

  it('跟 dev 冲突 ⇒ 停,点名文件;分支和工作树都没动', async () => {
    const approved = remote('self/x')
    pushDev('mine.txt', 'not mine\n')
    const { deps, merges } = fake()
    const res = await runCiLandSynced(deps, opts())
    expect(res.exitCode).toBe(CI_LAND_EXIT.conflict)
    expect(res.message).toContain('mine.txt')
    expect(merges).toEqual([])
    expect(remote('self/x')).toBe(approved)
    expect(git(at('run'), 'status', '--porcelain')).toBe('')
    expect(git(at('run'), 'rev-parse', 'HEAD')).toBe(approved)
  })

  it('同步时分支被别人推过 ⇒ 不盖掉,停', async () => {
    pushDev('theirs.txt', 'x\n')
    const { deps, merges } = fake()
    const real = deps.exec
    let stranger = ''
    deps.exec = (cmd, args, o) => {
      if (cmd === 'git' && args[0] === 'push') {
        stranger = strangerPush()
      }
      return real(cmd, args, o)
    }
    const res = await runCiLandSynced(deps, opts())
    expect(res.exitCode).toBe(CI_LAND_EXIT.moved)
    expect(remote('self/x')).toBe(stranger)
    expect(merges).toEqual([])
  })

  it('GitHub 慢半拍、还报旧 head ⇒ 等它认到新 head 再接着来,不多同步一遍', async () => {
    pushDev('theirs.txt', 'x\n')
    const { deps, merges } = fake(() => GREEN, 3)
    const res = await runCiLandSynced(deps, opts())
    expect(res.exitCode).toBe(CI_LAND_EXIT.landed)
    expect(merges).toEqual([res.testedHead])
  })

  it('两轮之间有人往 PR 上推了没批准的提交 ⇒ 不合(哪怕 CI 绿、哪怕同时 dev 又动了)', async () => {
    pushDev('one.txt', '1\n')
    const { deps, merges } = fake((_h, n) => { if (n === 1) { strangerPush(); pushDev('two.txt', '2\n') } return GREEN })
    const res = await runCiLandSynced(deps, opts())
    expect(res.exitCode).toBe(CI_LAND_EXIT.moved)
    expect(merges).toEqual([])
  })

  it('一上来 PR 上就有没批准的提交 ⇒ 不合,说清楚', async () => {
    const approved = opts()
    strangerPush()
    const { deps, merges } = fake()
    const res = await runCiLandSynced(deps, approved)
    expect(res.exitCode).toBe(CI_LAND_EXIT.moved)
    expect(res.message).toContain('没批准')
    expect(merges).toEqual([])
  })

  it('没批准的内容夹在合并提交里(父提交都对、树不是自动合出来的)⇒ 也认得出', async () => {
    const o = opts()
    const theirs = pushDev('theirs.txt', 'x\n')
    git(at('other'), 'fetch', '-q', 'origin'); git(at('other'), 'checkout', '-q', '--detach', 'origin/self/x')
    git(at('other'), 'merge', '-q', '--no-ff', '--no-commit', theirs)
    writeFileSync(join(at('other'), 'evil.txt'), 'hidden\n'); git(at('other'), 'add', '-A'); git(at('other'), 'commit', '-qm', 'merge'); git(at('other'), 'push', '-q', 'origin', 'HEAD:self/x')
    const { deps, merges } = fake()
    expect((await runCiLandSynced(deps, o)).exitCode).toBe(CI_LAND_EXIT.moved)
    expect(merges).toEqual([])
  })

  it('上一次同步完就被杀了 ⇒ 重跑认得出那条是自己同步的,接着合', async () => {
    const o = opts()
    pushDev('theirs.txt', 'x\n')
    const a = fake()
    const real = a.deps.exec
    a.deps.exec = (c, args, x) => { if (c === 'gh' && args.includes('headRefOid,statusCheckRollup')) throw new Error('killed'); return real(c, args, x) }
    await expect(runCiLandSynced(a.deps, o)).rejects.toThrow('killed')
    expect(remote('self/x')).not.toBe(o.approved)
    const synced = remote('self/x')
    const b = fake()
    expect(await runCiLandSynced(b.deps, o)).toMatchObject({ exitCode: CI_LAND_EXIT.landed, testedHead: synced })
  })

  it('PR 的 base 被改到别的 PR 上 ⇒ 不合,也不顺带合那一条', async () => {
    const { deps, merges, base, others } = fake()
    base.name = 'feat/other'
    others.push({ number: 8, state: 'OPEN', baseRefName: 'dev', headRefName: 'feat/other', headRefOid: 'f'.repeat(40), isDraft: false })
    expect((await runCiLandSynced(deps, opts())).exitCode).toBe(CI_LAND_EXIT.moved)
    expect(merges).toEqual([])
  })

  it('等 CI 的时候 base 被改掉 ⇒ 合之前再核一次,不合进别的分支', async () => {
    const f = fake(() => { f.base.name = 'feat/other'; return GREEN })
    const res = await runCiLandSynced(f.deps, opts())
    expect(res.exitCode).toBe(CI_LAND_EXIT.moved)
    expect(res.message).toContain('feat/other')
    expect(f.merges).toEqual([])
  })

  it('合完就被杀了 ⇒ 重跑认得已经合了:带合入提交和合进去的 head,但不冒充 CI 跑过', async () => {
    const o = opts()
    pushDev('theirs.txt', 'x\n')
    const f = fake()
    await runCiLandSynced(f.deps, o)
    pushDev('later.txt', 'x\n')
    const again = await runCiLandSynced(f.deps, o)
    expect(again).toMatchObject({ exitCode: CI_LAND_EXIT.landed, mergedHead: f.merges[0] })
    expect(again.testedHead).toBeUndefined()
    expect(again.mergeSha).toBeTruthy()
    expect(again.mergeSha).not.toBe(remote('dev'))
  })

  it('机器上没配 git 身份 ⇒ 照样能同步', async () => {
    pushDev('theirs.txt', 'x\n')
    const { deps } = fake()
    const real = deps.exec
    const seen: string[][] = []
    deps.exec = (c, a, x) => {
      if (c === 'git' && a[0] === 'config' && a[1] === '--get') return { code: 1, stdout: '', stderr: '' }
      if (c === 'git' && a.includes('commit-tree')) seen.push(a)
      return real(c, a, x)
    }
    expect((await runCiLandSynced(deps, opts())).exitCode).toBe(CI_LAND_EXIT.landed)
    expect(seen[0]!.join(' ')).toContain('user.name=wechat-cc self-change')
  })

  it('刚合完别人就直推 ⇒ 照样算合成,认的是自己那条合入提交,不是 dev 顶端', async () => {
    const { deps, hooks } = fake()
    let tip = ''
    let mine = ''
    hooks.afterMerge = () => { mine = remote('dev'); tip = pushDev('after.txt', 'x\n') }
    const res = await runCiLandSynced(deps, opts())
    expect(res).toMatchObject({ exitCode: CI_LAND_EXIT.landed, mergeSha: mine })
    expect(mine).not.toBe(tip)
    expect(git(at('run'), 'diff', '--stat', res.testedHead!, mine)).toBe('')
  })

  it('最后一瞬间 dev 动了、合出来的组合没测过 ⇒ 回的两条树不一样,调用方看得出来', async () => {
    const { deps, hooks } = fake()
    hooks.beforeMerge = () => { pushDev('race.txt', 'x\n') }
    const res = await runCiLandSynced(deps, opts())
    expect(res.exitCode).toBe(CI_LAND_EXIT.landed)
    expect(git(at('run'), 'diff', '--name-only', res.testedHead!, res.mergeSha!)).toBe('race.txt')
  })

  it('自改走的就是这条路:dev 没有合并队列 ⇒ 同步、重等 CI、合,带回合入提交和跑过 CI 的 head', async () => {
    const approved = remote('self/x')
    pushDev('theirs.txt', 'x\n')
    const { deps, merges } = fake()
    const res = await ghForge(() => deps).land({ cwd: at('run'), pr: 7, base: 'dev', branch: 'self/x', approved })
    expect(res).toMatchObject({ exitCode: CI_LAND_EXIT.landed, mergeSha: remote('dev') })
    expect(res.testedHead).not.toBe(approved)
    expect(merges).toEqual([res.testedHead])
  })

  it('dev 一直在动 ⇒ 到上限停下,不无限追', async () => {
    pushDev('n0.txt', '0\n')
    const { deps, merges } = fake((_h, n) => { pushDev(`n${n}.txt`, `${n}\n`); return GREEN })
    const res = await runCiLandSynced(deps, opts(), 2)
    expect(res.exitCode).toBe(CI_LAND_EXIT.moved)
    expect(res.message).toContain('同步了 2 次')
    expect(merges).toEqual([])
  })
})
