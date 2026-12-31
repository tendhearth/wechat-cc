import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createYiHand } from '../../app/yi-hand'
import { createYiHub, type YiHub } from '../../app/yi-hub'
import { HOOK_ABSENT_MS } from '../../app/cli-permission-relay'
import { CLAUDE_RELAY_TOTAL_MS, RELAY_POLL_MS, relayPermission, terminalStillAsks } from '../../cli/hook'
import type { Bootstrap } from '../../daemon/bootstrap'
import { PendingPermissions } from '../../daemon/pending-permissions'
import { attachYiHandStream, connectYiHandTransport } from '../../daemon/yi-stream-transport'
import { buildNotification, buildRequest, parseMessage } from '../../domain/yi-protocol'
import { openTestDb } from '../../lib/db'
import { OPEN_NETWORK_GATE } from '../../lib/network-gate'
import { removeTempDir } from '../../lib/test-temp'
import { streamPair } from '../../test-support/yi-stream'
import { AWAY_SAY_MS, makeAwaySay, makeAwaySayHandler } from './away-say'
import { terminalRoutes } from './routes'
import { wireTerminal } from './wire'

const session = { source: 'claude' as const, session_id: 'abc123', cwd: '/work', machine: '工位', idle_s: 900 }
const req = { ...session, tool_name: 'Bash', command: 'pwd', summary: 'pwd' }
/** Claude Code 的 hook：说自己等 12 小时。 */
const longReq = () => ({ ...req, deadline_at: Date.now() + CLAUDE_RELAY_TOTAL_MS })
const stops: Array<() => unknown> = []

beforeEach(() => {
  vi.useFakeTimers()
  const dir = mkdtempSync(join(tmpdir(), 'cc-yi-cli-'))
  vi.stubEnv('WECHAT_STATE_DIR', dir)
  stops.push(() => removeTempDir(dir))
})
afterEach(async () => {
  try { while (stops.length) await stops.pop()!() }
  finally { vi.useRealTimers(); vi.unstubAllEnvs() }
})

function terminal(boot: Partial<Bootstrap>) {
  const stateDir = mkdtempSync(join(tmpdir(), 'cc-terminal-'))
  const db = openTestDb()
  stops.push(() => removeTempDir(stateDir), () => db.close())
  const pending = new PendingPermissions()
  const terminal = wireTerminal({
    stateDir, dangerously: false, db, boot: boot as Bootstrap, networkGate: OPEN_NETWORK_GATE,
    projects: { list: () => [] }, own: (_name, stop) => { stops.push(stop) },
    isOwner: () => true, resolvePermission: (hash, decision) => pending.consume(hash, decision),
    speech: () => null, workbench: () => null, jobsSince: () => ({ ran: 0, spoke: 0, paused: [] }),
    appPush: () => boot.yiHub ? () => ({ sent: 1, online: 0 }) : null,
    ilink: {
      sendMessage: vi.fn(), sharePage: vi.fn(), proactiveClosedSince: () => null, askUser: vi.fn(),
      registerPendingPermission: (hash, ms, meta, opts) => pending.register(hash, ms, meta, undefined, opts?.deadline),
      pendingPermissionCodeOf: hash => pending.codeOf(hash),
      sweepPendingPermissions: () => pending.sweep(),
    },
  })
  return { ...terminal, pending }
}

async function connect(hub: YiHub, handId: string) {
  const [b, h] = streamPair()
  attachYiHandStream(hub, handId, b)
  const hand = createYiHand({ handId, authToken: '', capabilities: [], onExec: vi.fn() })
  const conn = await connectYiHandTransport({ hand, openRelay: async () => h })
  stops.push(conn.close)
  await vi.advanceTimersByTimeAsync(0)
  return { hand, stream: h, conn }
}

async function setup() {
  const hub = createYiHub()
  stops.push(() => hub.dispose())
  const brain = terminal({ yiHub: hub })
  const { hand, stream, conn } = await connect(hub, 'home')
  const desk = terminal({
    agentConfig: { yi_brain: { handId: 'home' } } as Bootstrap['agentConfig'],
    yiCli: hand.cli,
  })
  return { hub, brain, desk: { ...desk, hand }, stream, conn }
}

describe('工位和主脑共用一条加密流', () => {
  it.each(['allow', 'deny', 'unknown'] as const)('人不在时主脑登记待批码，手等到的结果是 %s', async decision => {
    const { desk, brain } = await setup()
    await desk.routes.cliEvents.ingest({ ...session, kind: 'prompt' })
    const opened = await desk.routes.cliPermissions.open({ ...req, deadline_at: Date.now() + 35_000 }, { ownerHook: true })
    if (opened.status !== 'pending') throw Error('没有开出待批码')
    const row = brain.cliSessionViews()[0]
    expect(row).toMatchObject({
      session_id: 'abc123', origin_agent: 'home', machine: '工位', status: 'waiting',
      pending: { hash: opened.hash, tool: 'Bash', summary: 'pwd', reply_code: expect.stringMatching(/^\d\d$/) },
    })
    const hash = brain.pending.hashOfCode(row!.pending!.reply_code!)
    expect(hash).toBe(opened.hash)
    expect(brain.pending.list()[0]?.prompt).toContain('Bash: pwd')
    const wait = () => desk.routes.cliPermissions.wait(opened.hash, RELAY_POLL_MS)
    let result = wait()
    if (decision === 'unknown') {
      await vi.advanceTimersByTimeAsync(RELAY_POLL_MS)
      expect(await result).toBe('pending')
      result = wait()
    }
    await vi.advanceTimersByTimeAsync(15_000)
    // 和微信回 y 码、n 码走同一个登记处，按两位码找到原来的请求再拍板。
    if (decision !== 'unknown') expect(brain.pending.consume(hash!, decision)).toBe(true)
    expect(await result).toBe(decision)
    expect(brain.cliSessionViews()[0]?.pending).toBeNull()
    expect(desk.cliSessionViews()[0]?.pending).toBeNull()
  })

  it('伪造来源的事件和登记都只认连接认证的手', async () => {
    const { brain, stream } = await setup()
    const forged = { agent_id: 'office', origin_agent: 'office' }
    stream.send(buildNotification('cli/event', { ...session, kind: 'prompt', ...forged }))
    stream.send(buildRequest(42, 'cli/permission', { ...req, session_id: 'def456', ...forged }))
    await vi.advanceTimersByTimeAsync(0)
    expect(brain.cliSessionViews()).toMatchObject([
      { session_id: 'def456', status: 'waiting', origin_agent: 'home' },
      { session_id: 'abc123', origin_agent: 'home' },
    ])
  })

  it('钩子退出不再轮询，工位到原定期限也会收起待批项', async () => {
    const { desk } = await setup()
    const opened = await desk.routes.cliPermissions.open({ ...req, deadline_at: Date.now() + 12_000 })
    expect(opened.status).toBe('pending')
    expect(desk.cliSessionViews()[0]?.status).toBe('waiting')
    await vi.advanceTimersByTimeAsync(12_000)
    expect(desk.cliSessionViews()[0]?.pending).toBeNull()
  })

  it('终端已答过的旧码立即失效，旧期限到了不能收掉新卡', async () => {
    const { desk, brain } = await setup()
    const a = await desk.routes.cliPermissions.open({ ...req, deadline_at: Date.now() + 1000 })
    if (a.status !== 'pending') throw Error('没有开出待批码')
    await vi.advanceTimersByTimeAsync(100)
    await desk.routes.cliEvents.ingest({ ...session, kind: 'prompt' })
    expect(brain.pending.consume(a.hash, 'allow')).toBe(false)
    const b = await desk.routes.cliPermissions.open({ ...req, tool_name: 'Read' })
    if (b.status !== 'pending') throw Error('没有开出待批码')
    await vi.advanceTimersByTimeAsync(1000)
    expect(brain.cliSessionViews()[0]?.pending).toMatchObject({ hash: b.hash, tool: 'Read' })
    expect(desk.cliSessionViews()[0]?.pending).toMatchObject({ tool: 'Read' })
  })

  it('另一只手用同一个会话号发结束或开新码，不能顶替原来的待批项', async () => {
    const { hub, desk, brain } = await setup()
    const other = await connect(hub, 'office')
    const opened = await desk.routes.cliPermissions.open(req)
    if (opened.status !== 'pending') throw Error('没有开出待批码')
    other.hand.cli.event({ ...session, kind: 'session_end' })
    const result = await other.hand.cli.permission({ ...req, summary: '别的命令' }, 1000)
    expect(result).not.toMatchObject({ status: 'pending' })
    expect(brain.cliSessionViews()[0]).toMatchObject({
      origin_agent: 'home', status: 'waiting', pending: { hash: opened.hash, summary: 'pwd' },
    })
    expect(brain.pending.consume(opened.hash, 'deny')).toBe(true)
    expect(await desk.routes.cliPermissions.wait(opened.hash, 1000)).toBe('deny')
  })

  it('两只手同时拿同一个会话号登记时，卡片和回复码都只给先到的那只', async () => {
    const { hub, desk, brain } = await setup()
    const other = await connect(hub, 'office')
    const [first, second] = await Promise.all([
      desk.routes.cliPermissions.open(req),
      other.hand.cli.permission({ ...req, command: 'ls', summary: 'ls' }, 1000),
    ])
    if (first.status !== 'pending') throw Error('没有开出待批码')
    expect(second).not.toMatchObject({ status: 'pending' })
    expect(brain.pending.list()).toHaveLength(1)
    expect(brain.cliSessionViews()[0]).toMatchObject({
      origin_agent: 'home', pending: { hash: first.hash, summary: 'pwd' },
    })
  })

  it('等的时候断一下：重连后主人照样批得了，只答原来那条，不会答到新请求上', async () => {
    const { hub, desk, brain, conn } = await setup()
    const opened = await desk.routes.cliPermissions.open(longReq())
    if (opened.status !== 'pending') throw Error('没有开出待批码')
    const poll = desk.routes.cliPermissions.wait(opened.hash, RELAY_POLL_MS)
    await vi.advanceTimersByTimeAsync(0)
    conn.close()
    await vi.advanceTimersByTimeAsync(3000)
    expect(await poll).toBe('pending')
    expect(desk.cliSessionViews()[0]?.pending).toMatchObject({ tool: 'Bash' })
    // 同一台电脑重新连上（真机上是同一个 hand，换一条流）
    const [b, h] = streamPair()
    attachYiHandStream(hub, 'home', b)
    stops.push((await connectYiHandTransport({ hand: desk.hand, openRelay: async () => h })).close)
    await vi.advanceTimersByTimeAsync(0)
    const next = await desk.routes.cliPermissions.open({ ...longReq(), session_id: 'def456', tool_name: 'Read' })
    if (next.status !== 'pending') throw Error('没有开出待批码')
    expect(brain.pending.consume(opened.hash, 'allow')).toBe(true)
    expect(await desk.routes.cliPermissions.wait(opened.hash, 1000)).toBe('allow')
    expect(brain.cliPermissions.status(next.hash)).toBe('pending')
  })

  it('断线一直连不回来 ⇒ 两头都收掉，交还终端', async () => {
    const { desk, brain, conn } = await setup()
    const opened = await desk.routes.cliPermissions.open(longReq())
    if (opened.status !== 'pending') throw Error('没有开出待批码')
    conn.close()
    let status = 'pending'
    const t0 = Date.now()
    while (status === 'pending' && Date.now() - t0 < 2 * HOOK_ABSENT_MS) {
      const poll = desk.routes.cliPermissions.wait(opened.hash, RELAY_POLL_MS)
      await vi.advanceTimersByTimeAsync(3000)
      status = await poll
    }
    expect(status).toBe('unknown')
    expect(desk.cliSessionViews()[0]?.pending).toBeNull()
    expect(brain.pending.consume(opened.hash, 'allow')).toBe(false)
    expect(brain.cliSessionViews()[0]?.pending).toBeNull()
  })

  it('三小时后主人才看手机：卡还在、会话还显示等你，批了就放行', async () => {
    const { desk, brain } = await setup()
    const opened = await desk.routes.cliPermissions.open(longReq(), { ownerHook: true })
    if (opened.status !== 'pending') throw Error('没有开出待批码')
    for (let i = 0; i < 540; i++) {
      const poll = desk.routes.cliPermissions.wait(opened.hash, RELAY_POLL_MS)
      await vi.advanceTimersByTimeAsync(RELAY_POLL_MS)
      expect(await poll).toBe('pending')
    }
    for (const t of [brain, desk]) expect(t.cliSessionViews()[0]).toMatchObject({ status: 'waiting', stale: false, pending: { tool: 'Bash' } })
    expect(brain.pending.consume(opened.hash, 'allow')).toBe(true)
    expect(await desk.routes.cliPermissions.wait(opened.hash, 1000)).toBe('allow')
  })

  it.each(['回到那台电脑前', '人在那台前，一轮做完了'])('%s ⇒ 家里的卡马上收掉；别的电脑收不掉它', async how => {
    const { hub, desk, brain } = await setup()
    const other = await connect(hub, 'office')
    const opened = await desk.routes.cliPermissions.open(longReq())
    if (opened.status !== 'pending') throw Error('没有开出待批码')
    await other.hand.cli.permission({ hash: opened.hash, wait_ms: 0, abandon: '1' }, 1000)
    expect(brain.cliPermissions.status(opened.hash)).toBe('pending')
    if (how === '回到那台电脑前') desk.routes.cliPermissions.expire(opened.hash)
    else await desk.routes.cliEvents.ingest({ ...session, kind: 'stop', idle_s: 3 })
    await vi.advanceTimersByTimeAsync(0)
    expect(brain.cliPermissions.status(opened.hash)).toBe('timeout')
    expect(brain.pending.list()).toHaveLength(0)
    expect(brain.cliSessionViews()[0]?.pending).toBeNull()
    expect(brain.pending.consume(opened.hash, 'allow')).toBe(false)
  })

  it('同一条会话同时问两件事：显示的是哪条，放行的就是哪条；答完一条，另一条还在', async () => {
    const { desk, brain } = await setup()
    const a = await desk.routes.cliPermissions.open({ ...longReq(), summary: 'rm -rf dist', command: 'rm -rf dist' })
    const b = await desk.routes.cliPermissions.open({ ...longReq(), summary: 'ls', command: 'ls' })
    if (a.status !== 'pending' || b.status !== 'pending') throw Error('没有开出待批码')
    for (const [hash, summary] of [[b.hash, 'ls'], [a.hash, 'rm -rf dist']] as const) {
      expect(brain.cliSessionViews()[0]?.pending).toMatchObject({ hash, summary })
      expect(desk.cliSessionViews()[0]?.pending).toMatchObject({ summary })
      const poll = desk.routes.cliPermissions.wait(hash, 1000)
      expect(brain.pending.consume(hash, 'deny')).toBe(true)
      expect(await poll).toBe('deny')
    }
    for (const t of [brain, desk]) expect(t.cliSessionViews()[0]?.pending).toBeNull()
  })

  it.each([[true, 'allow'], [false, 'owner_present']] as const)('主人刚在手机上批了（%s）就回到电脑前 ⇒ 以批的为准：%s', async (approved, status) => {
    const { desk, brain } = await setup()
    vi.useRealTimers()
    const routes = terminalRoutes(desk.routes)
    const file = { origin: 'file', tier: 'trusted' } as never
    const fetchImpl = async (url: string, init: RequestInit) => {
      const u = new URL(url)
      const r = await routes[`${init.method} ${u.pathname}`]!(u.searchParams, init.body ? JSON.parse(String(init.body)) : undefined, file)
      return Response.json(r.body)
    }
    const dir = process.env['WECHAT_STATE_DIR']!
    writeFileSync(join(dir, 'tok'), 'test')
    writeFileSync(join(dir, 'internal-api-info.json'), JSON.stringify({ baseUrl: 'http://127.0.0.1:1', tokenFilePath: join(dir, 'tok') }))
    const idle = async () => {
      if (approved) brain.pending.consume(brain.pending.list()[0]!.hash, 'allow')
      return 3
    }
    expect((await relayPermission(dir, req, { fetchImpl: fetchImpl as unknown as typeof fetch, pollMs: 20, idle })).status).toBe(status)
    expect(brain.pending.list()).toHaveLength(0)
  })

  it('码还没回来那一轮就做完了 ⇒ 两台都不留卡', async () => {
    const { desk, brain } = await setup()
    const opening = desk.routes.cliPermissions.open(longReq())
    await desk.routes.cliEvents.ingest({ ...session, kind: 'stop', idle_s: 3 })
    const opened = await opening
    if (opened.status !== 'pending') throw Error('没有开出待批码')
    expect(await desk.routes.cliPermissions.wait(opened.hash, 1000)).toBe('timeout')
    await vi.advanceTimersByTimeAsync(0)
    for (const t of [brain, desk]) expect(t.cliSessionViews()[0]?.pending ?? null).toBeNull()
    expect(brain.cliPermissions.status(opened.hash)).toBe('timeout')
  })

  it('hook 被杀，没人来问了 ⇒ 两台都收掉', async () => {
    const { desk, brain } = await setup()
    const opened = await desk.routes.cliPermissions.open(longReq())
    if (opened.status !== 'pending') throw Error('没有开出待批码')
    await vi.advanceTimersByTimeAsync(HOOK_ABSENT_MS)
    for (const t of [brain, desk]) expect(t.cliSessionViews()[0]?.pending).toBeNull()
  })

  it('主人的决定回给 hook 的路上丢了 ⇒ 再问一次还是同一个答案', async () => {
    const { desk, brain } = await setup()
    const opened = await desk.routes.cliPermissions.open(longReq())
    if (opened.status !== 'pending') throw Error('没有开出待批码')
    brain.pending.consume(opened.hash, 'allow')
    await vi.advanceTimersByTimeAsync(0)
    for (let i = 0; i < 2; i++) expect(await desk.routes.cliPermissions.wait(opened.hash, 1000)).toBe('allow')
  })

  it('等着的时候那一轮做完了 ⇒ hook 知道是收掉的，不是没答，不会再把会话挂成等你', async () => {
    const { desk } = await setup()
    const opened = await desk.routes.cliPermissions.open(longReq())
    if (opened.status !== 'pending') throw Error('没有开出待批码')
    const poll = desk.routes.cliPermissions.wait(opened.hash, RELAY_POLL_MS)
    await desk.routes.cliEvents.ingest({ ...session, kind: 'stop' })
    await vi.advanceTimersByTimeAsync(RELAY_POLL_MS)
    expect(await poll).toBe('timeout')
    expect(terminalStillAsks('timeout', 'claude', RELAY_POLL_MS)).toBe(false)
  })

  it('另一只手即使知道码也不能查、不能替主人拍板，决定只回原来的手', async () => {
    const { hub, desk, brain } = await setup()
    const other = await connect(hub, 'office')
    const opened = await desk.routes.cliPermissions.open(req)
    if (opened.status !== 'pending') throw Error('没有开出待批码')
    const { hash } = opened
    const poll = desk.routes.cliPermissions.wait(hash, RELAY_POLL_MS)
    const replies: unknown[] = []
    other.stream.onMessage(raw => replies.push(parseMessage(raw)))
    other.stream.send(buildRequest(17, 'cli/permission', { hash, agent_id: 'home', wait_ms: 20_000, decision: 'allow' }))
    await vi.advanceTimersByTimeAsync(0)
    expect(replies).toEqual([{ kind: 'response', id: 17, result: { hash, status: 'unknown' } }])
    expect(brain.cliPermissions.status(hash)).toBe('pending')
    expect(brain.pending.consume(hash, 'deny')).toBe(true)
    expect(await poll).toBe('deny')
    expect(await other.hand.cli.permission({ hash, wait_ms: 0 }, 1000)).toEqual({ hash, status: 'unknown' })
  })
})

describe('手机对另一台电脑上的会话说一句', () => {
  /** 家里认识这条会话、开关开着;工位那台按自己的规矩收。 */
  async function away(on: (raw: unknown) => Promise<unknown>, mine = true) {
    const { hub, desk, conn } = await setup()
    desk.hand.cli.onSay!(on)
    const say = makeAwaySay({ hub, mine: () => mine })
    return { hub, conn, say, s: { source: 'claude' as const, session_id: 'abc123', cwd: '/v', origin_agent: 'home', lastSeenAt: 0 } }
  }

  it('原话到那台、收下才回;那台说忙就说忙;不是主人自己的电脑一个字不送', async () => {
    const got: unknown[] = []
    const a = await away(async raw => { got.push(raw); return got.length === 1 ? { ok: true } : { ok: false, error: 'cli_session_busy' } })
    expect(await a.say.say(a.s, '接着做')).toEqual({ state: 'accepted' })
    expect(await a.say.say(a.s, '再来')).toEqual({ state: 'refused', error: 'cli_session_busy' })
    expect(got).toEqual([{ session_id: 'abc123', text: '接着做' }, { session_id: 'abc123', text: '再来' }])
    const b = await away(async raw => { got.push(raw); return { ok: true } }, false)
    expect(await b.say.say(b.s, 'x')).toEqual({ state: 'refused', error: 'cli_session_remote' })
    expect(got).toHaveLength(2)
  })

  it('没连上 ⇒ 说没送出;送出去后断了 / 没回音 ⇒ 说不准,重连也不再送一遍', async () => {
    let calls = 0
    const a = await away(() => { calls++; return new Promise(() => {}) })
    const waiting = a.say.say(a.s, 'x')
    await vi.advanceTimersByTimeAsync(0)
    a.conn.close()
    expect(await waiting).toEqual({ state: 'silent' })
    expect(await a.say.say(a.s, 'y')).toEqual({ state: 'refused', error: 'cli_computer_offline' })
    await connect(a.hub, 'home')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(calls).toBe(1)
    const b = await away(() => new Promise(() => {}))
    const slow = b.say.say(b.s, 'x')
    await vi.advanceTimersByTimeAsync(AWAY_SAY_MS)
    expect(await slow).toEqual({ state: 'silent' })
  })

  it('老版本的手没说自己接得住 ⇒ 不送,照旧说在别的电脑上', async () => {
    const hub = createYiHub(), sent: string[] = []
    stops.push(() => hub.dispose())
    hub.attach('home', raw => { sent.push(raw) })
    hub.reconcileHand('home', { capabilities: ['exec'] })
    const say = makeAwaySay({ hub, mine: () => true })
    expect(await say.say({ source: 'claude', session_id: 'abc123', cwd: '/v', origin_agent: 'home', lastSeenAt: 0 }, 'x')).toEqual({ state: 'refused', error: 'cli_session_remote' })
    expect(sent.some(f => f.includes('cli/say'))).toBe(false)
  })

  it('送进窗口的那句:等那台有了结果再说送到没有', async () => {
    let last: { id: string; state: 'sending' | 'sent'; at: number } = { id: 'w1', state: 'sending', at: 0 }
    const cancelled: string[] = []
    const a = await away(makeAwaySayHandler({
      actions: { say: () => ({ ok: true, say_id: 'w1' }), lastSay: () => last }, starting: id => () => { cancelled.push(id) },
    }))
    expect(await a.say.say(a.s, 'x')).toEqual({ state: 'accepted', say_id: 'w1' })
    expect(cancelled).toEqual(['abc123'])
    const settled = a.say.settled(a.s, 'w1')
    await vi.advanceTimersByTimeAsync(2_000)
    last = { ...last, state: 'sent' }
    await vi.advanceTimersByTimeAsync(1_000)
    expect(await settled).toEqual({ state: 'sent' })
    expect(await a.say.settled(a.s, '别的一句')).toBeNull()
  })
})
