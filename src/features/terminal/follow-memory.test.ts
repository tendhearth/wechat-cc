import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeFollowedProjectMemory } from '../../adapters/store/followed-project-memory'
import { makeKeptLocal } from '../../adapters/store/kept-local'
import { makeOwnComputers } from '../../adapters/store/own-computers'
import { makeCliSessionStore } from '../../adapters/store/cli-session-store'
import { openTestDb } from '../../lib/db'
import { makeThreadsStore } from '../../lib/threads-store'
import { removeTempDir } from '../../lib/test-temp'
import { makeFollowHome } from './follow-home'
import { makeHandProjectMemory, PROJECT_MEMORY_TTL_MS } from './follow-memory'
import { keepFolder, makeHoldOf, makeLookAt } from './keeps-local'
import { makeProjectMemory } from './project-memory'

const cleanups: Array<() => void> = []
afterEach(() => { while (cleanups.length) cleanups.pop()!() })

function makeDir(base = homedir()) {
  const d = realpathSync.native(mkdtempSync(join(base, '.cc-follow-mem-')))
  cleanups.push(() => removeTempDir(d))
  return d
}

function makeGitRepo(parent: string, name: string, remoteUrl?: string) {
  const dir = join(parent, name)
  mkdirSync(join(dir, '.git'), { recursive: true })
  if (remoteUrl) writeFileSync(join(dir, '.git', 'config'), `[remote "origin"]\n\turl = ${remoteUrl}\n`)
  return dir
}

describe('follow-home.projectMemory (家里端)', () => {
  it('我的电脑按远端仓库拿到微信里定下的项目近况;帮手与已撤销的手一律回 not_own', async () => {
    const db = openTestDb()
    cleanups.push(() => db.close())
    const threads = makeThreadsStore(db)
    const tid = await threads.create({ chatId: 'owner', title: 'garden', aliases: [], summary: '', facets: [], tags: [], private: false, episodes: [] })
    await threads.addEntry({ threadId: tid, kind: 'decision', line: '定了:先种番茄再种辣椒' })

    const own = makeOwnComputers(db)
    own.add('laptop', 'tok-laptop')
    let activeToken: string | null = 'tok-laptop'

    const localMemory = makeProjectMemory({ db, config: () => ({ enabled: true, owner: 'owner' }), log: () => {} })
    const home = makeFollowHome({
      db, own, sessions: makeCliSessionStore(db), projectMemory: localMemory,
      credential: id => id === 'laptop' && activeToken ? { token: activeToken, name: '笔记本' } : id === 'helper' ? { token: 'tok-helper', name: '海外' } : null,
      known: id => id === 'laptop' || id === 'helper',
    })

    // 帮手电脑一律拒绝
    expect(await home.projectMemory('helper', { project: { repo: 'github.com/me/garden', folder: 'garden' } }))
      .toEqual({ ok: false, error: 'not_own' })

    // 我的电脑拿到项目近况
    const ok = await home.projectMemory('laptop', { project: { repo: 'github.com/me/garden', folder: 'my-local-folder' } })
    expect(ok).toMatchObject({ ok: true, reason: 'name', context: expect.stringContaining('先种番茄再种辣椒') })

    // 没有远端仓库的裸文件夹不靠同名误撞话题
    const nonGit = await home.projectMemory('laptop', { project: { folder: 'garden', folderId: 'abc123def456' } })
    expect(nonGit).toEqual({ ok: true, context: '', reason: 'no_match' })

    // 撤销后立刻拒
    own.remove('laptop')
    expect(await home.projectMemory('laptop', { project: { repo: 'github.com/me/garden', folder: 'garden' } }))
      .toEqual({ ok: false, error: 'not_own' })

    // 重新打开,但凭据换了(旧令牌失效)也拒
    own.add('laptop', 'tok-laptop')
    activeToken = 'tok-new'
    expect(await home.projectMemory('laptop', { project: { repo: 'github.com/me/garden', folder: 'garden' } }))
      .toEqual({ ok: false, error: 'not_own' })
  })

  it('家里 await 途中撤销「我的电脑」:绝不把近况发出去', async () => {
    const db = openTestDb()
    cleanups.push(() => db.close())
    const own = makeOwnComputers(db)
    own.add('laptop', 'tok-laptop')

    const home = makeFollowHome({
      db, own, sessions: makeCliSessionStore(db),
      projectMemory: async () => {
        own.remove('laptop')
        return { context: '私密近况', reason: 'name' }
      },
      credential: () => ({ token: 'tok-laptop', name: '笔记本' }),
      known: () => true,
    })

    expect(await home.projectMemory('laptop', { project: { repo: 'github.com/me/garden', folder: 'garden' } }))
      .toEqual({ ok: false, error: 'not_own' })
  })
})

describe('makeHandProjectMemory (手端缓存与预算)', () => {
  // 2026-12-27 起家里那台每次都查超时,把「超时」当成一份空近况发过来,这头 23 个项目存着的都被盖掉。
  it('家里没查完 / 出错 ⇒ 不算「没有近况」,这头存着的好的那份还在用', async () => {
    const db = openTestDb(), homeDb = openTestDb()
    cleanups.push(() => { db.close(); homeDb.close() })
    const repo = makeGitRepo(makeDir(), 'garden', 'git@github.com:me/garden.git')
    const own = makeOwnComputers(homeDb)
    own.add('laptop', 'tok-laptop')
    let found = { context: '近况:先种番茄', reason: 'name' }
    const asked: Array<number | undefined> = []
    const home = makeFollowHome({
      db: homeDb, own, sessions: makeCliSessionStore(homeDb),
      projectMemory: async (_request, budgetMs) => { asked.push(budgetMs); return found },
      credential: () => ({ token: 'tok-laptop', name: '笔记本' }), known: () => true,
    })
    const look = makeLookAt(), kept = makeKeptLocal(db)
    const handMem = makeHandProjectMemory({
      db, client: { ready: () => true, projectMemory: input => home.projectMemory('laptop', input) },
      config: () => ({ enabled: true }), holdOf: makeHoldOf(kept, look), look, hasKeptLocal: () => !kept.empty(), log: () => {},
    })
    expect(await handMem.read({ source: 'claude', session_id: 's1', cwd: repo })).toEqual({ context: '近况:先种番茄', reason: 'name' })
    for (const reason of ['timeout', 'error']) {
      found = { context: '', reason }
      expect(await handMem.read({ source: 'claude', session_id: 's2', cwd: repo })).toEqual({ context: '近况:先种番茄', reason: 'cache' })
    }
    // 真的没有了(话题删了)⇒ 照样换成空的
    found = { context: '', reason: 'no_match' }
    expect(await handMem.read({ source: 'claude', session_id: 's3', cwd: repo })).toEqual({ context: '', reason: 'no_match' })
    // 替别的电脑查,不受开会话那 400 毫秒的限制;但要在那头 10 秒的请求之内
    for (const ms of asked) { expect(ms).toBeGreaterThan(400); expect(ms).toBeLessThan(10_000) }
  })

  it('在线首次拉取与微信更新即时可见;离线读缓存;超过 7 天拒用', async () => {
    const db = openTestDb()
    cleanups.push(() => db.close())
    const root = makeDir()
    const repo = makeGitRepo(root, 'garden', 'git@github.com:me/garden.git')
    let clock = 1_000_000
    let online = true
    let answer = { ok: true as const, context: '近况一:先种番茄', reason: 'name' }
    const calls = vi.fn(async () => answer)

    const look = makeLookAt()
    const kept = makeKeptLocal(db)
    const handMem = makeHandProjectMemory({
      db,
      client: { ready: () => online, projectMemory: calls },
      config: () => ({ enabled: true }),
      holdOf: makeHoldOf(kept, look),
      look,
      hasKeptLocal: () => !kept.empty(),
      log: () => {},
      now: () => clock,
    })

    // 首次开 Claude 与 Codex 都拿到家里最新近况
    expect(await handMem.read({ source: 'claude', session_id: 's1', cwd: repo }))
      .toEqual({ context: '近况一:先种番茄', reason: 'name' })
    answer = { ok: true, context: '近况二:改种草莓', reason: 'name' }
    expect(await handMem.read({ source: 'codex', session_id: 's2', cwd: repo }))
      .toEqual({ context: '近况二:改种草莓', reason: 'name' })

    // 离线 7 天以内读缓存
    online = false
    clock += PROJECT_MEMORY_TTL_MS - 1_000
    expect(await handMem.read({ source: 'claude', session_id: 's3', cwd: repo }))
      .toEqual({ context: '近况二:改种草莓', reason: 'cache' })

    // 超过 7 天宁可没有
    clock += 2_000
    expect(await handMem.read({ source: 'codex', session_id: 's4', cwd: repo }))
      .toEqual({ context: '', reason: 'stale_cache' })
  })

  it('慢网超过等待上限:先按预算回缓存,后台跑完落库供下一次使用', async () => {
    const db = openTestDb()
    cleanups.push(() => db.close())
    const root = makeDir()
    const repo = makeGitRepo(root, 'garden', 'https://github.com/me/garden.git')
    const store = makeFollowedProjectMemory(db)
    store.put('repo:github.com/me/garden', { repo: 'github.com/me/garden', folder: 'garden' }, '旧缓存', 'name', 1_000)

    let release!: (v: unknown) => void
    const calls = vi.fn(() => new Promise(resolve => { release = resolve }))
    const look = makeLookAt()
    const kept = makeKeptLocal(db)
    const handMem = makeHandProjectMemory({
      db,
      client: { ready: () => true, projectMemory: calls },
      config: () => ({ enabled: true }),
      holdOf: makeHoldOf(kept, look),
      look,
      liveWaitMs: 30,
      timeoutMs: 200,
      log: () => {},
      now: () => 2_000,
    })

    // 慢网:30ms 后先回旧缓存
    expect(await handMem.read({ source: 'claude', session_id: 's1', cwd: repo }))
      .toEqual({ context: '旧缓存', reason: 'cache' })

    // 后台响应到达并落库
    release({ ok: true, context: '新近况', reason: 'name' })
    await new Promise(r => setTimeout(r, 10))
    expect(store.get('repo:github.com/me/garden')?.context).toBe('新近况')
  })

  it('keep-local 项目绝不外发请求并清除既有缓存', async () => {
    const db = openTestDb()
    cleanups.push(() => db.close())
    const root = makeDir()
    const repo = makeGitRepo(root, 'secret', 'https://github.com/me/secret.git')
    const store = makeFollowedProjectMemory(db)
    store.put('repo:github.com/me/secret', { repo: 'github.com/me/secret', folder: 'secret' }, '旧近况', 'name', 1_000)

    const kept = makeKeptLocal(db)
    await keepFolder(kept, repo)
    const calls = vi.fn(async () => ({ ok: true, context: '不应收到', reason: 'name' }))
    const look = makeLookAt()
    const handMem = makeHandProjectMemory({
      db,
      client: { ready: () => true, projectMemory: calls },
      config: () => ({ enabled: true }),
      holdOf: makeHoldOf(kept, look),
      look,
      hasKeptLocal: () => !kept.empty(),
      log: () => {},
      now: () => 2_000,
    })

    expect(await handMem.read({ source: 'claude', session_id: 's1', cwd: repo }))
      .toEqual({ context: '', reason: 'kept_local' })
    expect(calls).not.toHaveBeenCalled()
    expect(store.get('repo:github.com/me/secret')).toBeNull()
  })

  it('撤销(not_own)与断线后旧连接迟到数据绝不落库', async () => {
    const db = openTestDb()
    cleanups.push(() => db.close())
    const root = makeDir()
    const repo = makeGitRepo(root, 'garden', 'https://github.com/me/garden.git')
    const store = makeFollowedProjectMemory(db)

    let online = true
    let release!: (v: unknown) => void
    const calls = vi.fn(() => new Promise(resolve => { release = resolve }))
    const look = makeLookAt()
    const kept = makeKeptLocal(db)
    const handMem = makeHandProjectMemory({
      db,
      client: { ready: () => online, projectMemory: calls },
      config: () => ({ enabled: true }),
      holdOf: makeHoldOf(kept, look),
      look,
      liveWaitMs: 20,
      timeoutMs: 100,
      log: () => {},
      now: () => 2_000,
    })

    // 发起请求并在途超时
    expect(await handMem.read({ source: 'claude', session_id: 's1', cwd: repo }))
      .toEqual({ context: '', reason: 'timeout' })

    // 在途期间断线 + 撤销
    online = false
    handMem.revoke()

    // 旧连接的迟到响应到达:绝不能落库
    release({ ok: true, context: '迟到的旧数据', reason: 'name' })
    await new Promise(r => setTimeout(r, 10))
    expect(store.get('repo:github.com/me/garden')).toBeNull()
  })

  it('老主脑不认识 cli/project-memory(返回 unavailable/null):优雅降级不报错', async () => {
    const db = openTestDb()
    cleanups.push(() => db.close())
    const root = makeDir()
    const repo = makeGitRepo(root, 'garden', 'https://github.com/me/garden.git')
    const look = makeLookAt()
    const kept = makeKeptLocal(db)
    const handMem = makeHandProjectMemory({
      db,
      client: { ready: () => true, projectMemory: async () => ({ ok: false, error: 'unavailable' }) },
      config: () => ({ enabled: true }),
      holdOf: makeHoldOf(kept, look),
      look,
      log: () => {},
    })

    expect(await handMem.read({ source: 'codex', session_id: 's1', cwd: repo }))
      .toEqual({ context: '', reason: 'unavailable' })
  })
})
