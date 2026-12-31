import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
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
  const desk = terminal({ agentConfig: { yi_brain: { handId: 'laptop' } } as Bootstrap['agentConfig'], yiCli: hand.cli })
  const project = join(dir(homedir()), 'garden')
  mkdirSync(join(project, '.git'), { recursive: true })
  writeFileSync(join(project, '.git/config'), '[remote "origin"]\n url = git@github.com:me/garden.git\n')
  const session = { source: 'claude' as const, session_id: 's1', cwd: project, machine: hostname() }
  return { brain, desk, project, session, conn }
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
