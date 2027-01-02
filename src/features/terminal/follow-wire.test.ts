import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { homedir, hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeFollowedProjectMemory } from '../../adapters/store/followed-project-memory'
import { makeKeptLocal } from '../../adapters/store/kept-local'
import { makeMatterLog } from '../../adapters/store/matter-log'
import { makeMatterStore } from '../../adapters/store/matters-store'
import { makeOwnComputers } from '../../adapters/store/own-computers'
import { saveCompanionConfig } from '../../lib/companion-config'
import { makeThreadsStore } from '../../lib/threads-store'
import { createYiHand } from '../../app/yi-hand'
import { createYiHub } from '../../app/yi-hub'
import type { Bootstrap } from '../../daemon/bootstrap'
import { PendingPermissions } from '../../daemon/pending-permissions'
import { attachYiHandStream, connectYiHandTransport } from '../../daemon/yi-stream-transport'
import { saveAgentConfig } from '../../lib/agent-config'
import { openTestDb } from '../../lib/db'
import { OPEN_NETWORK_GATE } from '../../lib/network-gate'
import { removeTempDir } from '../../lib/test-temp'
import { streamPair } from '../../test-support/yi-stream'
import { FOLLOW_SWEEP_MS } from './follow-hand'
import { keepFolder } from './keeps-local'
import { terminalOwnerHandlers } from './phone-routes'
import { routePhone } from '../../lib/phone-route-table'
import { wireTerminal } from './wire'

// 两台真接起来的后台:钩子事件、权限、会话三条路走同一条加密流。
const TOKEN = 'token-of-the-laptop-0000'
const stops: Array<() => unknown> = []
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
  vi.stubEnv('WECHAT_STATE_DIR', dir(tmpdir()))
})
afterEach(async () => {
  try { while (stops.length) await stops.pop()!() } finally { vi.useRealTimers(); vi.unstubAllEnvs() }
})
function dir(base: string) { const d = realpathSync.native(mkdtempSync(join(base, '.cc-follow-wire-'))); stops.push(() => removeTempDir(d)); return d }

function terminal(boot: Partial<Bootstrap>) {
  const stateDir = dir(tmpdir()), db = openTestDb(), pending = new PendingPermissions()
  stops.push(() => db.close())
  const push = vi.fn(() => ({ sent: 1, online: 0 }))
  const t = wireTerminal({
    stateDir, dangerously: false, db, boot: { holdBusy: () => () => {}, ...boot } as Bootstrap, networkGate: OPEN_NETWORK_GATE,
    projects: { list: () => [] }, own: (_name, stop) => { stops.push(stop) },
    isOwner: () => true, resolvePermission: (hash, decision) => pending.consume(hash, decision),
    speech: () => null, workbench: () => null, jobsSince: () => ({ ran: 0, spoke: 0, paused: [] }),
    appPush: () => boot.yiHub ? push : null,
    ilink: {
      sendMessage: vi.fn(), sharePage: vi.fn(), proactiveClosedSince: () => null, askUser: vi.fn(),
      registerPendingPermission: (hash, ms, meta, opts) => pending.register(hash, ms, meta, undefined, opts?.deadline),
      pendingPermissionCodeOf: hash => pending.codeOf(hash), sweepPendingPermissions: () => pending.sweep(),
    },
  })
  // 模块容器里的 ctx.interval(index.ts)
  if (t.followSweep) { const h = setInterval(() => void t.followSweep!(), FOLLOW_SWEEP_MS); stops.push(() => clearInterval(h)) }
  return { ...t, db, stateDir, push, matters: makeMatterStore(db), log: makeMatterLog(db) }
}
const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms)
/** 认项目读的是真磁盘,钟是假的:等它的时候钟不走,不然 2 秒的上限会先到。 */
async function until(ready: () => boolean) {
  for (const end = performance.now() + 5_000; !ready() && performance.now() < end;) await new Promise(r => setImmediate(r))
}

async function pair(mine: boolean) {
  const hub = createYiHub()
  stops.push(() => hub.dispose())
  const brain = terminal({ yiHub: hub })
  saveAgentConfig(brain.stateDir, { provider: 'claude', dangerouslySkipPermissions: false, autoStart: false, closeStopsDaemon: false, yi_hands: [{ handId: 'laptop', name: '笔记本', authToken: TOKEN }] } as never)
  if (mine) makeOwnComputers(brain.db).add('laptop', TOKEN)
  const [b, h] = streamPair()
  attachYiHandStream(hub, 'laptop', b)
  const hand = createYiHand({ handId: 'laptop', authToken: '', capabilities: [], onExec: vi.fn() })
  const conn = await connectYiHandTransport({ hand, openRelay: async () => h })
  stops.push(conn.close)
  const reconnect = async () => {
    conn.close()
    const [b2, h2] = streamPair()
    attachYiHandStream(hub, 'laptop', b2)
    stops.push((await connectYiHandTransport({ hand, openRelay: async () => h2 })).close)
    await tick(0)
  }
  const desk = terminal({ agentConfig: { yi_brain: { handId: 'laptop' } } as Bootstrap['agentConfig'], yiCli: hand.cli })
  const project = join(dir(homedir()), 'garden')
  mkdirSync(join(project, '.git'), { recursive: true })
  writeFileSync(join(project, '.git/config'), '[remote "origin"]\n url = git@github.com:me/garden.git\n')
  const session = { source: 'claude' as const, session_id: 's1', cwd: project, machine: hostname() }
  return { brain, desk, project, session, conn, hub, reconnect }
}

it('我的电脑:家里有说过的话和权限卡,只有一份,主人不在时照常收到推送', async () => {
  const { brain, desk, project, session } = await pair(true)
  await tick(61_000) // 连上以后问过一次
  await desk.routes.cliEvents.ingest({ ...session, kind: 'prompt' })
  const opened = await desk.routes.cliPermissions.open({ ...session, idle_s: 900, tool_name: 'Bash', command: 'pwd', summary: 'pwd' })
  expect(opened.status).toBe('pending')
  expect(brain.cliSessionViews()[0]).toMatchObject({ session_id: 's1', status: 'waiting', machine: '笔记本', origin_agent: 'laptop' })
  await desk.routes.cliEvents.ingest({ ...session, kind: 'stop', text: '定了:先种番茄', idle_s: 900 })
  await tick(1_000)
  await until(() => brain.log.items(brain.matters.findBySurface('cli', 's1')!.id).some(i => i.kind === 'agent_message'))
  await tick(120_000)
  const matter = brain.matters.findBySurface('cli', 's1')!
  expect(matter).toMatchObject({ projectPath: '/.cc-computers/repo/github.com/me/garden', state: 'open' })
  expect(brain.log.turns(matter.id)).toMatchObject([{ status: 'completed' }])
  expect(brain.log.items(matter.id).filter(i => i.kind === 'agent_message').map(i => i.payload.text)).toEqual(['定了:先种番茄'])
  expect(brain.cliSessionViews()[0]).toMatchObject({ status: 'idle', pending: null, cwd: matter.projectPath })
  const stored = JSON.stringify([brain.db.query('SELECT * FROM cli_sessions').all(), brain.db.query('SELECT * FROM matters').all(), brain.db.query('SELECT policy_json FROM matter_turns').all()])
  expect(stored).not.toContain(project)
  expect(brain.push).toHaveBeenCalled()
})

it('补送过来的会话不推通知', async () => {
  const { brain, desk, session } = await pair(true)
  // 人就在笔记本前:钩子那条路不转,只有同步把话送过去
  await desk.routes.cliEvents.ingest({ ...session, kind: 'prompt' })
  await desk.routes.cliEvents.ingest({ ...session, kind: 'stop', text: '写完了', idle_s: 1 })
  await tick(1_000)
  await until(() => brain.db.query('SELECT 1 FROM followed_matters').get() !== null)
  await tick(400_000)
  expect(brain.log.items(brain.matters.findBySurface('cli', 's1')!.id).map(i => i.payload.text)).toContain('写完了')
  expect(brain.push).not.toHaveBeenCalled()
})

it('帮手:和以前一样只有钩子那一份,进不了记忆', async () => {
  const { brain, desk, project, session } = await pair(false)
  await tick(61_000)
  await desk.routes.cliEvents.ingest({ ...session, kind: 'prompt' })
  await desk.routes.cliEvents.ingest({ ...session, kind: 'stop', text: '答', idle_s: 900 })
  await tick(400_000)
  expect(brain.matters.findBySurface('cli', 's1')).toMatchObject({ projectPath: project })
  expect(brain.db.query('SELECT count(*) AS n FROM followed_matters').get()).toEqual({ n: 0 })
})

it('只留在这台的项目:话、停下的通知、权限请求都不出去', async () => {
  const { brain, desk, project, session } = await pair(true)
  await keepFolder(makeKeptLocal(desk.db), project)
  await desk.routes.cliEvents.ingest({ ...session, kind: 'prompt' })
  void desk.routes.cliPermissions.open({ ...session, idle_s: 900, tool_name: 'Bash', command: 'pwd', summary: 'pwd' })
  // 同一时间还有一个照常送的会话:它到了,说明这一趟真的送过
  const open = { ...session, session_id: 's2', cwd: join(project, '../open') }
  mkdirSync(join(open.cwd, '.git'), { recursive: true })
  await desk.routes.cliEvents.ingest({ ...open, kind: 'prompt' })
  const stopped = desk.routes.cliEvents.ingest({ ...session, kind: 'stop', text: '答', idle_s: 900 })
  await tick(1_000)
  await until(() => brain.matters.findBySurface('cli', 's2') !== null)
  await stopped
  await tick(400_000)
  expect(brain.db.query('SELECT session_id FROM cli_sessions').all()).toEqual([{ session_id: 's2' }])
  // s2 的钩子赶在第一次接上之前到:先按老办法记了一份,接上后收起来换成完整的。哪一份都和只留在这台的项目无关
  const all = brain.db.query<{ title: string; archived: number }, []>('SELECT title, archived_at IS NOT NULL AS archived FROM matters ORDER BY archived').all()
  expect(all.filter(m => !m.archived)).toHaveLength(1)
  expect(new Set(all.map(m => m.title))).toEqual(new Set(['open']))
  expect(brain.push).not.toHaveBeenCalled()
})

it('我的电脑项目近况回流:微信定下的事,笔记本开 Claude 和 Codex 都知道;断线读缓存;撤销后重连清缓存', async () => {
  const { brain, desk, project, conn } = await pair(true)
  saveCompanionConfig(brain.stateDir, { default_chat_id: 'owner' } as never)
  const threads = makeThreadsStore(brain.db)
  const tid = await threads.create({ chatId: 'owner', title: 'garden', aliases: [], summary: '', facets: [], tags: [], private: false, episodes: [] })
  await threads.addEntry({ threadId: tid, kind: 'decision', line: '定了:先种番茄' })

  const r1 = await desk.routes.projectMemory({ source: 'claude', session_id: 'c1', cwd: project })
  expect(r1.context).toContain('先种番茄')
  const r2 = await desk.routes.projectMemory({ source: 'codex', session_id: 'c2', cwd: project })
  expect(r2.context).toContain('先种番茄')

  // 断线后离线再开:仍从本地只读缓存拿到
  conn.close()
  const r3 = await desk.routes.projectMemory({ source: 'claude', session_id: 'c3', cwd: project })
  expect(r3).toMatchObject({ reason: 'cache', context: expect.stringContaining('先种番茄') })

  // 帮手电脑:家里拒绝,拿不到近况
  const helper = await pair(false)
  saveCompanionConfig(helper.brain.stateDir, { default_chat_id: 'owner' } as never)
  const ht = makeThreadsStore(helper.brain.db)
  const htid = await ht.create({ chatId: 'owner', title: 'garden', aliases: [], summary: '', facets: [], tags: [], private: false, episodes: [] })
  await ht.addEntry({ threadId: htid, kind: 'decision', line: '帮手不该看到' })
  const r4 = await helper.desk.routes.projectMemory({ source: 'claude', session_id: 'h1', cwd: helper.project })
  expect(r4).toEqual({ context: '', reason: 'not_own' })
  expect(makeFollowedProjectMemory(helper.desk.db).listRecent(10)).toEqual([])
})

// 替身是个 sh 脚本
it.skipIf(process.platform === 'win32')('手机对笔记本上的会话说一句:笔记本接着跑,家里看得到它在跑、跑完了;在跑时照笔记本说的拒', async () => {
  const bin = dir(tmpdir()), args = join(bin, 'args'), go = join(bin, 'go'), stub = join(bin, 'claude')
  writeFileSync(stub, `#!/bin/sh\nprintf '%s\\n' "$@" >> '${args}'\nwhile [ ! -e '${go}' ]; do sleep 0.05; done\necho 浇好了\n`, { mode: 0o755 })
  vi.stubEnv('CLAUDE_CODE_EXECUTABLE', stub)
  const { brain, desk, session } = await pair(true)
  await tick(61_000)
  await desk.routes.cliEvents.ingest({ ...session, kind: 'prompt' })
  await tick(0)
  // 笔记本上这一轮还没完
  expect(await brain.phoneActions.say('s1', '先等等')).toEqual({ ok: false, error: 'cli_session_busy' })
  expect(existsSync(args)).toBe(false)
  await desk.routes.cliEvents.ingest({ ...session, kind: 'stop', text: '定了:先种番茄', idle_s: 900 })
  await tick(1_000)
  const status = () => brain.cliSessionViews()[0]?.status
  expect(status()).toBe('idle')

  expect(await brain.phoneActions.say('s1', '浇点水')).toEqual({ ok: true })
  await until(() => existsSync(args) && readFileSync(args, 'utf8').includes('浇点水'))
  expect(readFileSync(args, 'utf8').trim().split('\n')).toEqual(['-p', '--resume', 's1', '--', '浇点水'])
  await until(() => status() === 'running')
  expect(status()).toBe('running')
  expect(await brain.phoneActions.say('s1', '再来一句')).toEqual({ ok: false, error: 'cli_session_busy' })
  writeFileSync(go, '')
  await until(() => desk.cliSessionViews()[0]?.status === 'idle')
  // 这台机器此刻有没有人在用,测试管不着:有人 ⇒ 停下那一声不送,靠跟到家里的那份收尾
  for (let i = 0; i < 20 && status() !== 'idle'; i++) { await tick(30_000); await new Promise(r => setImmediate(r)) }
  expect(status()).toBe('idle')
  expect(readFileSync(args, 'utf8').split('--resume')).toHaveLength(2)
}, 30_000)

/** 手机那样问:带图的那一步从「看着它跑」来,再按块把图读完。 */
async function pictures(brain: Awaited<ReturnType<typeof pair>>['brain']) {
  const ask = async (path: string) => {
    const r = (await routePhone(terminalOwnerHandlers({ cliActions: brain.phoneActions }), new URL('http://x' + path), new Request('http://x' + path), { operator: false }))!
    return { status: r.status, body: await r.json() as Record<string, any> }
  }
  const steps = async () => (await ask('/v1/cli/activity?session_id=s1')).body.items as Array<{ kind: string; text: string; id?: string; images?: number }>
  const part = (id: string, i = 0, offset = 0) => ask(`/v1/cli/session-image?session_id=s1&id=${id}&i=${i}&offset=${offset}`)
  return { steps, part }
}
const line = (content: unknown) => JSON.stringify({ type: 'user', sessionId: 's1', timestamp: new Date().toISOString(), message: { content } }) + '\n'
const pasted = (b: Buffer) => ({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: b.toString('base64') } })

it('笔记本上的会话里贴的图:手机从家里看得到,图不留在家里;两台编号不同也不会拿错;不是「我的电脑」了那台自己也不给', async () => {
  const { brain, desk, session, hub, reconnect } = await pair(true)
  const file = join(dir(tmpdir()), 's1.jsonl'), one = Buffer.alloc(300_000, 7), two = Buffer.from('second picture'), later = Buffer.from('a later picture')
  await tick(61_000)
  const withFile = { ...session, transcript_path: file }
  writeFileSync(file, line('先看看'))
  await desk.routes.cliEvents.ingest({ ...withFile, kind: 'prompt' })
  // 「恢复了上下文」只记在笔记本上、不送回家:从这里起,同一步在两台上的编号差一个
  const resumed = JSON.stringify({ type: 'user', isCompactSummary: true, sessionId: 's1', timestamp: new Date().toISOString(), message: { content: 'This session is being continued' } }) + '\n'
  writeFileSync(file, resumed + line([{ type: 'text', text: '[Image #1] [Image #2] 为什么这样' }, pasted(one), pasted(two)]) + line([{ type: 'text', text: '再看这张' }, pasted(later)]), { flag: 'a' })
  await desk.routes.cliEvents.ingest({ ...withFile, kind: 'stop', text: '好', idle_s: 900 })
  await tick(1_000)
  const { steps, part } = await pictures(brain)
  let seen: Awaited<ReturnType<typeof steps>> = []
  for (const end = performance.now() + 5_000; !seen.some(s => s.images) && performance.now() < end;) { await new Promise(r => setImmediate(r)); seen = await steps() ?? [] }
  const mine = seen.find(s => s.images)!
  expect(mine).toMatchObject({ kind: 'you', text: '[Image #1] [Image #2] 为什么这样', images: 2, id: expect.stringMatching(/^h\.[0-9a-z]+$/) })
  const after = seen.find(s => s.text === '再看这张')!
  expect(seen.filter(s => s.id)).toHaveLength(2)

  const whole = async (i: number) => {
    const parts: Buffer[] = []
    for (let offset = 0; ;) {
      const { status, body } = await part(mine.id!, i, offset)
      expect(status).toBe(200)
      parts.push(Buffer.from(body.contentBase64, 'base64')); offset = body.nextOffset
      if (offset >= body.size) return { bytes: Buffer.concat(parts), sha256: body.sha256 as string, blocks: parts.length }
    }
  }
  const first = await whole(0), second = await whole(1)
  expect(first.blocks).toBe(3)
  for (const [got, want] of [[first, one], [second, two]] as const) {
    expect(got.bytes.equals(want)).toBe(true)
    expect(got.sha256).toBe(createHash('sha256').update(want).digest('hex'))
  }
  // 家里只多了「有几张」
  expect(brain.db.query<{ n: number }, []>('SELECT max(length(payload_json)) n FROM matter_items').get()!.n).toBeLessThan(1_000)
  expect((await part(mine.id!, 2)).status).toBe(404)
  // 同一个数字在两台上是两张图。不带记号 = 那台自己的编号:家里不答,让那台读自己的;带记号的那台不认
  const number = after.id!.slice(2), own = await pictures(desk)
  expect(Buffer.from((await part(after.id!)).body.contentBase64, 'base64').equals(later)).toBe(true)
  expect(await part(number)).toMatchObject({ status: 409, body: { error: 'cli_session_remote' } })
  expect((await own.part(number)).body.size).toBe(one.length)
  expect((await own.part(after.id!)).status).toBe(404)

  // 家里不守规矩、绕过自己那道检查直接来要:主人没把这台设成「我的电脑」时,那台自己也不给
  const key = brain.db.query<{ k: string }, []>("SELECT item_key AS k FROM matter_items WHERE payload_json LIKE '%再看这张%'").get()!.k
  const ask = async () => { const r = hub.cliImage('laptop', { session_id: 's1', key, i: 0, offset: 0 }, 60_000); return await r as any }
  expect((await ask()).result.ok).toBe(true)
  makeOwnComputers(brain.db).remove('laptop')
  await reconnect()
  await tick(31_000)
  expect(await ask()).toEqual({ sent: true, result: { ok: false, error: 'not_ready' } })
}, 30_000)

it('图:后来设成只留在这台就不给了;断线照实说', async () => {
  const { brain, desk, project, session, conn } = await pair(true)
  const file = join(dir(tmpdir()), 's1.jsonl'), withFile = { ...session, transcript_path: file }
  await tick(61_000)
  writeFileSync(file, line([{ type: 'text', text: '看图' }, pasted(Buffer.from('x'))]))
  await desk.routes.cliEvents.ingest({ ...withFile, kind: 'prompt' })
  await tick(1_000)
  const { steps, part } = await pictures(brain)
  let mine: Awaited<ReturnType<typeof steps>>[number] | undefined
  for (const end = performance.now() + 5_000; !mine && performance.now() < end;) { await new Promise(r => setImmediate(r)); mine = (await steps() ?? []).find(s => s.images) }
  expect((await part(mine!.id!)).status).toBe(200)
  // 正在认项目的当口改的:这一块也不给
  const asking = part(mine!.id!)
  makeKeptLocal(desk.db).add(project, { key: null, repo: null, own: [] })
  expect((await asking).status).toBe(404)
  await keepFolder(makeKeptLocal(desk.db), project)
  expect((await part(mine!.id!)).status).toBe(404)
  conn.close()
  await tick(0)
  expect(await part(mine!.id!)).toMatchObject({ status: 409, body: { error: 'cli_computer_offline' } })
}, 30_000)

it('帮手电脑上的会话:不去取图', async () => {
  const { brain } = await pair(false)
  const hub = { cliImage: vi.fn() }
  const { makeAwayImage } = await import('./away-picture')
  expect(await makeAwayImage({ hub, mine: () => false })({ session_id: 's1', origin_agent: 'laptop' }, 't:0:0:0', 0, 0)).toEqual({ ok: false, error: 'cli_session_remote' })
  expect(hub.cliImage).not.toHaveBeenCalled()
  expect(brain.cliSessionViews()).toEqual([])
})
