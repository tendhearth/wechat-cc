import { describe, expect, it } from 'vitest'
import { GhError, makeGithub, pullOf, type Pull } from './github'
import { logTail, makePulls, type PullsDeps } from './pulls'
import { pullsRoutes } from './routes'

const A = 'a'.repeat(40), B = 'b'.repeat(40)
const pull = (o: Partial<Pull> = {}): Pull => ({
  repo: 'me/app', number: 7, title: '改登录', url: 'https://github.com/me/app/pull/7', head: A, branch: 'fix/login', base: 'dev', draft: false,
  created_at: 1_000_000, updated_at: 2_000_000, ci: 'fail', failing: ['unit'], failed: [{ name: 'unit', job: '99' }], merge: 'blocked', ...o,
})
function rig(first: Pull[], o: Partial<PullsDeps> = {}) {
  const s = { mine: first, one: first[0] ?? null as Pull | null, told: null as Record<string, string> | null, pushes: [] as string[], said: [] as Array<[string, string]>, merged: [] as string[], now: 5_000_000, down: null as GhError | null }
  const pulls = makePulls({
    github: {
      mine: async () => { if (s.down) throw s.down; return s.mine }, one: async () => { if (s.down) throw s.down; return s.one },
      failedLog: async () => 'unit\tRun tests\t2027-01-02T00:00:00.0Z expected 1\nunit\tRun tests\t2027-01-02T00:00:01.0Z token=ghp_secret\nunit\tRun tests\t2027-01-02T00:00:02.0Z ##[error]boom\nunit\tPost\t2027-01-02T00:00:03.0Z cleanup',
      merge: async (r, n, h) => { s.merged.push(`${r}#${n}@${h}`); return { ok: true, queued: false } },
    },
    trace: { scan() {}, of: (_r, n) => n === 7 ? 'sess-7' : null },
    session: id => ({ project: 'app', source: id === 'sess-7' ? 'claude' : 'codex' }),
    say: async (id, text) => { s.said.push([id, text]); return { ok: true } },
    push: p => { s.pushes.push(p.id) }, told: { load: () => s.told, save: v => { s.told = v } },
    redact: t => t.replace('ghp_secret', '***'), log() {}, now: () => s.now, ...o,
  })
  return { s, pulls }
}

describe('检查红了响一声', () => {
  it('第一次跑不补响;之后变红响一次,同一个 head 不重复,推了新的又红再响', async () => {
    const { s, pulls } = rig([pull()])
    await pulls.poll(); expect(s.pushes).toEqual([])
    s.mine = [pull(), pull({ number: 8 })]; await pulls.poll(); await pulls.poll()
    expect(s.pushes).toEqual(['me/app#8'])
    s.mine = [pull({ head: B, ci: 'running', failed: [] })]; await pulls.poll()
    s.mine = [pull({ head: B })]; await pulls.poll()
    expect(s.pushes).toEqual(['me/app#8', 'me/app#7'])
  })
  it('重跑同一个 head 时先变成在跑、又红:不再响', async () => {
    const { s, pulls } = rig([]); await pulls.poll()
    for (const ci of ['fail', 'running', 'fail'] as const) { s.mine = [pull({ ci })]; await pulls.poll() }
    expect(s.pushes).toEqual(['me/app#7'])
  })
  it('GitHub 连不上:不动记过的,也不把列表清空', async () => {
    const { s, pulls } = rig([pull()]); await pulls.poll()
    s.down = new GhError('gh_offline'); s.now += 60_000
    expect(await pulls.list()).toMatchObject({ ok: true, problem: 'gh_offline', pulls: [{ number: 7 }] })
    expect(s.told).toEqual({ 'me/app#7': A })
  })
  it('从没问到过就照实说为什么', async () => {
    const { s, pulls } = rig([]); s.down = new GhError('gh_auth')
    expect(await pulls.list()).toEqual({ ok: false, error: 'gh_auth' })
  })
})

describe('交回去修', () => {
  it('说给开它的那条会话,带没过的检查和打过码的日志,不叫它合并', async () => {
    const { s, pulls } = rig([pull()])
    expect(await pulls.fix('me/app', 7, A)).toEqual({ ok: true, session_id: 'sess-7' })
    const [id, text] = s.said[0]!
    expect(id).toBe('sess-7')
    expect(text).toContain('https://github.com/me/app/pull/7'); expect(text).toContain('不要合并')
    expect(text).toContain('expected 1\ntoken=***\n##[error]boom'); expect(text).not.toContain('cleanup')
  })
  it('认不出会话、已经不红、推过新的、不在了:都不说话', async () => {
    const { s, pulls } = rig([pull()])
    expect(await pulls.fix('me/app', 7, B)).toEqual({ ok: false, error: 'pull_moved' })
    s.one = pull({ ci: 'pass' }); expect(await pulls.fix('me/app', 7, A)).toEqual({ ok: false, error: 'pull_not_red' })
    s.one = pull({ number: 9 }); expect(await pulls.fix('me/app', 9, A)).toEqual({ ok: false, error: 'pull_no_session' })
    s.one = null; expect(await pulls.fix('me/app', 7, A)).toEqual({ ok: false, error: 'not_found' })
    expect(s.said).toEqual([])
  })
  it('连点两下只说一次', async () => {
    const { s, pulls } = rig([pull()])
    const r = await Promise.all([pulls.fix('me/app', 7, A), pulls.fix('me/app', 7, A)])
    expect(r[1]).toEqual({ ok: false, error: 'pull_busy' }); expect(s.said).toHaveLength(1)
  })
})

describe('合并', () => {
  it('现查一遍:能合才合,钉死看到的那个 head', async () => {
    const { s, pulls } = rig([pull({ ci: 'pass', merge: 'ready' })])
    expect(await pulls.merge('me/app', 7, B)).toEqual({ ok: false, error: 'pull_moved' })
    expect(await pulls.merge('me/app', 7, A)).toEqual({ ok: true })
    for (const merge of ['blocked', 'conflict', 'unknown'] as const) { s.one = pull({ merge }); expect(await pulls.merge('me/app', 7, A)).toEqual({ ok: false, error: 'pull_not_ready' }) }
    expect(s.merged).toEqual([`me/app#7@${A}`])
  })
  it('合并命令带上 head,不带 --admin;命令报错但其实合了,算合了', async () => {
    const calls: string[][] = []
    const gh = makeGithub(async args => {
      calls.push(args)
      if (args[0] === 'pr') throw new GhError('gh_offline')
      return JSON.stringify({ data: { viewer: { login: 'me' }, repository: { pullRequest: null } } })
    })
    expect(await gh.merge('me/app', 7, A)).toEqual({ ok: true, queued: false })
    expect(calls[0]).toEqual(['pr', 'merge', '7', '-R', 'me/app', '--squash', '--match-head-commit', A])
  })
})

describe('路由', () => {
  const body = { repo: 'me/app', number: 7, head: A }
  it('只认主人的手机和桌面,形状不对不动手', async () => {
    const { s, pulls } = rig([pull({ ci: 'pass', merge: 'ready' })]), routes = pullsRoutes(pulls), q = new URLSearchParams()
    const call = (b: unknown, origin: string) => routes['POST /v1/pulls/merge']!(q, b, { tier: 'admin', origin } as never)
    for (const origin of ['link', 'session', 'file']) expect((await call(body, origin)).status).toBe(403)
    for (const bad of [null, { ...body, x: 1 }, { ...body, repo: '--admin/x' }, { ...body, repo: 'me/..' }, { ...body, number: 1.5 }, { ...body, head: '--admin' }]) expect((await call(bad, 'device')).status).toBe(400)
    expect(s.merged).toEqual([])
    expect(await call(body, 'device')).toEqual({ status: 200, body: { ok: true } })
  })
})

describe('GitHub 的一条 → 手机的一条', () => {
  const raw = (nodes: unknown[], o: object = {}) => pullOf({
    number: 7, title: 't', url: 'u', isDraft: false, createdAt: '2027-01-01T00:00:00Z', updatedAt: '2027-01-01T00:00:00Z', headRefOid: A, headRefName: 'h', baseRefName: 'dev',
    mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', repository: { nameWithOwner: 'me/app', isArchived: false },
    commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { pageInfo: { hasNextPage: false }, nodes: nodes as never } } } }] }, ...o,
  })
  const run = (name: string, conclusion: string | null, startedAt = '2027-01-01T00:00:00Z') => ({ __typename: 'CheckRun', name, status: conclusion ? 'COMPLETED' : 'IN_PROGRESS', conclusion, startedAt, detailsUrl: 'https://github.com/me/app/actions/runs/1/job/42' })
  it('红、在跑、绿', () => {
    expect(raw([run('a', 'FAILURE'), run('b', null)])).toMatchObject({ ci: 'fail', failing: ['a'], failed: [{ name: 'a', job: '42' }], merge: 'blocked' })
    expect(raw([run('a', 'SUCCESS'), run('b', null)])).toMatchObject({ ci: 'running', merge: 'blocked' })
    expect(raw([run('a', 'SUCCESS'), run('b', 'SKIPPED')])).toMatchObject({ ci: 'pass', merge: 'ready' })
  })
  it('重跑过的只认最后那次', () => expect(raw([run('a', 'SUCCESS', '2027-01-01T02:00:00Z'), run('a', 'FAILURE')]).ci).toBe('pass'))
  it('草稿、规则没过、有冲突、检查一页装不下:都不给合', () => {
    const ok = [run('a', 'SUCCESS')]
    expect(raw(ok, { isDraft: true }).merge).toBe('blocked')
    expect(raw(ok, { mergeStateStatus: 'BLOCKED' }).merge).toBe('blocked')
    expect(raw(ok, { mergeable: 'CONFLICTING' }).merge).toBe('conflict')
    expect(raw(ok, { commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { pageInfo: { hasNextPage: true }, nodes: ok as never } } } }] } }).merge).toBe('blocked')
  })
})

it('没有 ##[error] 就取最后几行,不超长', () => {
  expect(logTail('j\ts\t2027-01-01T00:00:00.1Z 一\nj\ts\t2027-01-01T00:00:00.1Z 二', 100)).toBe('一\n二')
  expect(logTail(Array.from({ length: 500 }, (_, i) => `j\ts\tline ${i}`).join('\n'), 200).length).toBeLessThanOrEqual(200)
})
