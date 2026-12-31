import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CliActivityPage, PHONE_API_SCHEMAS } from '@wechat-cc/protocol'
import { openDb, type Db } from '../../lib/db'
import { makeCliEventHub, type CliEventHub } from '../../app/cli-events'
import { makeCliSessionStore } from '../../adapters/store/cli-session-store'
import { makeCliPermissionRelay, type CliPermissionRelay } from '../../app/cli-permission-relay'
import { makeCliReplyCore, type RunResult } from './reply-handler'
import { makeCliPhoneActions, PHONE_CLI_SAY_MAX } from './phone-actions'
import { makeTerminalSteps } from './terminal-steps'
import { makeTerminalStepStore } from '../../adapters/store/terminal-steps'
import { makeTerminalTurnLog } from '../../adapters/store/terminal-turns'
import { makeMatterLog } from '../../adapters/store/matter-log'
import { makeMatterStore } from '../../adapters/store/matters-store'
import { terminalOwnerHandlers } from './phone-routes'
import { phoneCliSessionRows } from './phone-sessions'
import { framedTooLargeFor, PHONE_FRAME_BUDGET_BYTES } from '../../domain/matters/phone-scope'
import { legacyRoutes } from '../phone/legacy-routes'
import { routePhone } from '../../lib/phone-route-table'
import { appendFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * 手机拍板 / 说一句,拿真的 hub + 登记处 + 中继 + core 拼起来:只把「微信」(askUser 与它的
 * PendingPermissions)和「起进程」换成假的。拍板走的就是微信 y/n 那一份 consume。
 */
let db: Db
let hub: CliEventHub
let relay: CliPermissionRelay
let presence: 'present' | 'away'
let waiting: Map<string, (d: 'allow' | 'deny' | 'timeout' | 'undelivered') => void>
let runs: { args: string[]; done: (r: RunResult) => void }[]
let other: Map<string, boolean>

beforeEach(() => {
  db = openDb({ path: ':memory:' })
  // 同生产(wire.ts):登记处 + 那件事的轮与步一起接(M4d 第 2 步起状态只从那件事推)
  hub = makeCliEventHub({ send: async () => 'sent', projectName: (c) => c.split('/').pop()!, log: () => {}, store: makeCliSessionStore(db), turns: makeTerminalTurnLog({ db, log: makeMatterLog(db), matters: makeMatterStore(db) }) })
  presence = 'away'
  waiting = new Map()
  other = new Map([['selfx', true]])   // 别的待批(比如自改流水线)—— 手机这口不许碰
  runs = []
  relay = makeCliPermissionRelay({
    ask: (_p, hash) => new Promise(r => { waiting.set(hash, r) }),
    presence: async () => presence,
    projectName: (c) => c, onRelayed: () => {}, log: () => {},
    onAsked: (req, hash) => hub.permissionAsked({ ...req, hash }),
    onSettled: (s, st, _o, hash) => hub.permissionSettled(s, st, undefined, hash),
  })
})
afterEach(() => { relay.dispose(); hub.dispose(); db.close() })

let windows: Map<string, string>
let relayed: { name: string; text: string }[]
let relayResult: { ok: true } | { ok: false; error: string }
let busy: string[]
beforeEach(() => { windows = new Map(); relayed = []; relayResult = { ok: true }; busy = [] })

function actions(extra: Partial<Omit<Parameters<typeof makeCliPhoneActions>[0], 'steps'>> & { steps?: Pick<ReturnType<typeof makeTerminalSteps>, 'view'> & Partial<Pick<ReturnType<typeof makeTerminalSteps>, 'storedPage'>> } = {}) {
  const core = makeCliReplyCore({
    hub, log: () => {}, dangerously: false,
    holdBusy: (l) => { busy.push(`+${l}`); return () => busy.push(`-${l}`) },
    run: (_cmd, args) => new Promise(done => { runs.push({ args, done }) }),
    liveWindow: {
      find: (s) => windows.has(s.session_id) ? { pid: 1, name: windows.get(s.session_id)!, kind: 'interactive' } : null,
      relay: async (w, text) => { relayed.push({ name: w.name, text }); return relayResult },
    },
    startCwd: () => '/w/start',
  })
  // 生产的步(wire.ts 同款):钩子没来过的会话第一次看时当场建那件事、导入一次(M6d);钩子来过的已经有了
  const log = makeMatterLog(db), matters = makeMatterStore(db)
  const steps = makeTerminalSteps({ store: makeTerminalStepStore({ db, log, matters }), turns: makeTerminalTurnLog({ db, log, matters }) })
  return makeCliPhoneActions({
    hub, relay, core, localMachine: 'mac', log: () => {}, liveIds: () => new Set(windows.keys()),
    // = ilink.resolvePermission:consume 一条待批(哪一种都行),回 true/false
    resolve: (h, d) => {
      if (d === 'allow_always') return false
      const w = waiting.get(h)
      if (w) { waiting.delete(h); w(d); return true }
      return other.delete(h)
    },
    ...extra,
    steps: { ...steps, ...extra.steps },
  })
}

const ask = (session_id: string) => relay.open({ source: 'claude', session_id, cwd: '/w/proj', tool_name: 'Bash', summary: 'rm -rf ./tmp' })
const status = (id: string) => hub.list({ includeEnded: true }).find(v => v.session_id === id)?.status
const flush = () => new Promise(r => setTimeout(r, 0))

describe('手机拍板终端会话的待批(同微信 y/n)', () => {
  it('主人不在 ⇒ 中继开了码:按卡片上的码拍 ⇒ 回 running;再拍 ⇒ stale', async () => {
    hub.ingest({ source: 'claude', kind: 'prompt', session_id: 'S1', cwd: '/w/proj' })
    await ask('S1')
    expect(status('S1')).toBe('waiting')
    const a = actions()
    const hash = a.pendingHash('S1')
    expect(hash).toMatch(/^[a-z0-9]{5}$/)
    // 只说会话、不说是哪一条 ⇒ 不猜
    expect(a.permission({ session_id: 'S1' }, 'allow')).toEqual({ ok: false, error: 'cli_permission_stale' })
    expect(a.permission({ session_id: 'S1', hash: hash! }, 'allow')).toEqual({ ok: true })
    await flush()
    expect(status('S1')).toBe('running')
    expect(a.permission({ hash: hash! }, 'deny')).toEqual({ ok: false, error: 'cli_permission_stale' })
  })
  it('主人在场 ⇒ 终端自己问,没有码,也不挂「等你批准」(主人在终端前答完不会再有事件,评审 10-15 #1)', async () => {
    hub.ingest({ source: 'claude', kind: 'prompt', session_id: 'S2', cwd: '/w/proj', machine: 'mac' })
    presence = 'present'
    await ask('S2')
    const a = actions()
    expect(status('S2')).toBe('running')
    expect(a.pendingHash('S2')).toBeNull()
    expect(a.permission({ session_id: 'S2' }, 'allow')).toEqual({ ok: false, error: 'not_found' })
    expect(a.permission({ session_id: 'nope' }, 'allow')).toEqual({ ok: false, error: 'not_found' })
  })
  it('只认终端中继开的码:别的待批(自改)手机这口批不了;码与会话对不上也不行', async () => {
    await ask('S3')
    const a = actions()
    expect(a.permission({ hash: 'selfx' }, 'allow')).toEqual({ ok: false, error: 'cli_permission_stale' })
    expect(other.has('selfx')).toBe(true)
    await ask('S4')
    expect(a.permission({ hash: a.pendingHash('S3')!, session_id: 'S4' }, 'allow')).toEqual({ ok: false, error: 'cli_permission_stale' })
  })
})

describe('手机对终端会话说一句(同微信 @码)', () => {
  it('歇着 ⇒ 收下;开跑即 running(再说 ⇒ busy);跑完结果成为下一句 last_summary', async () => {
    hub.ingest({ source: 'claude', kind: 'prompt', session_id: 'T1', cwd: '/w/proj', machine: 'mac' })
    hub.ingest({ source: 'claude', kind: 'stop', session_id: 'T1', cwd: '/w/proj', machine: 'mac', text: '上一轮' })
    const a = actions()
    expect(a.say('T1', '再跑一次测试')).toMatchObject({ ok: true })
    expect(status('T1')).toBe('running')
    expect(a.say('T1', '又一句')).toEqual({ ok: false, error: 'cli_session_busy' })
    await vi.waitFor(() => expect(runs).toHaveLength(1))
    expect(runs[0]!.args).toContain('再跑一次测试')
    runs[0]!.done({ code: 0, stdout: '**全绿** 了', stderr: '', timedOut: false })
    await vi.waitFor(() => expect(status('T1')).toBe('idle'))
    expect(hub.list().find(v => v.session_id === 'T1')!.last_summary).toBe('全绿 了')
  })
  it('30 分钟没动静被折算成 idle(stale)⇒ 仍算 busy:可能只是一步长构建还在跑(评审 10-15 #2)', () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(new Date('2026-10-15T00:00:00Z'))
      hub.ingest({ source: 'claude', kind: 'prompt', session_id: 'T9', cwd: '/w/proj', machine: 'mac' })
      vi.setSystemTime(new Date('2026-10-15T00:31:00Z'))
      expect(hub.list().find(v => v.session_id === 'T9')).toMatchObject({ status: 'idle', stale: true })
      expect(actions().say('T9', 'x')).toEqual({ ok: false, error: 'cli_session_busy' })
      expect(runs).toHaveLength(0)
    } finally { vi.useRealTimers() }
  })
  it('手机的终端会话列表不带 agy 的对话(装着的手机只认钩子来的三种来源)', () => {
    hub.ingest({ source: 'claude', kind: 'stop', session_id: 'C1', cwd: '/w/proj', machine: 'mac' })
    makeCliSessionStore(db).touch({ session_id: 'A2', source: 'agy', cwd: '/w/proj', machine: 'mac' }, Date.now())
    const rows = phoneCliSessionRows({ list: () => hub.list(), actions: actions() })
    expect(rows.map(r => r.session_id)).toContain('C1')
    expect(rows.map(r => r.session_id)).not.toContain('A2')
  })
  it('agy 的对话(读库记下的,没有钩子)⇒ 接不着说,当结束了的', () => {
    makeCliSessionStore(db).touch({ session_id: 'A1', source: 'agy', cwd: '/w/proj', machine: 'mac' }, Date.now())
    makeTerminalTurnLog({ db, log: makeMatterLog(db), matters: makeMatterStore(db) }).ensure({ source: 'agy', session_id: 'A1', cwd: '/w/proj' })
    expect(actions().say('A1', 'x')).toEqual({ ok: false, error: 'cli_session_ended' })
    expect(runs).toHaveLength(0)
  })
  it('在等批准 ⇒ busy;结束 ⇒ ended;没见过 ⇒ not_found;那边的会话 ⇒ remote_session', async () => {
    await ask('T2')
    const a = actions()
    expect(a.say('T2', 'x')).toEqual({ ok: false, error: 'cli_session_busy' })
    hub.ingest({ source: 'codex', kind: 'session_end', session_id: 'T3', cwd: '/w/proj' })
    expect(a.say('T3', 'x')).toEqual({ ok: false, error: 'cli_session_ended' })
    expect(a.say('nope', 'x')).toEqual({ ok: false, error: 'not_found' })
    hub.ingest({ source: 'claude', kind: 'stop', session_id: 'T4', cwd: '/w/proj', machine: 'win-test' })
    expect(a.say('T4', 'x')).toEqual({ ok: false, error: 'cli_session_remote' })
    expect(runs).toHaveLength(0)
  })
})

describe('结束了的会话接着说(2026-12-26):重新打开原来那条', () => {
  const finished = (session_id: string, machine = 'mac') => {
    hub.ingest({ source: 'codex', kind: 'prompt', session_id, cwd: '/w/proj', machine })
    hub.ingest({ source: 'codex', kind: 'session_end', session_id, cwd: '/w/proj', machine })
    expect(status(session_id)).toBe('ended')
  }
  const exactSession = (id: string) => makeCliSessionStore(db).get(id)
  it('收下,接原来那条跑;又变回在跑,跑完歇着', async () => {
    finished('E1')
    const reopened: string[] = []
    const a = actions({ exactSession, reopen: s => { reopened.push(s.session_id); return { ok: true, session: { ...s, transcript_path: '/t/E1.jsonl' } } } })
    expect(a.say('E1', '接着做')).toEqual({ ok: true })
    expect(reopened).toEqual(['E1'])
    await vi.waitFor(() => expect(runs).toHaveLength(1))
    expect(runs[0]!.args).toEqual(['exec', '--skip-git-repo-check', 'resume', '--', 'E1', '接着做'])
    expect(status('E1')).toBe('running')
    expect(exactSession('E1')?.transcript_path).toBe('/t/E1.jsonl')
    expect(a.say('E1', '又一句')).toEqual({ ok: false, error: 'cli_session_busy' })
    runs[0]!.done({ code: 0, stdout: '好了', stderr: '', timedOut: false })
    await vi.waitFor(() => expect(status('E1')).toBe('idle'))
  })
  it('原来的记录或文件夹没了 ⇒ 说清是哪样,不起进程、不改状态;别的电脑上的 ⇒ remote', () => {
    finished('E2'); finished('E3', 'laptop')
    for (const error of ['cli_session_gone', 'cli_folder_gone'] as const)
      expect(actions({ exactSession, reopen: () => ({ ok: false, error }) }).say('E2', 'x')).toEqual({ ok: false, error })
    const reopen = vi.fn()
    expect(actions({ exactSession, reopen }).say('E3', 'x')).toEqual({ ok: false, error: 'cli_session_remote' })
    expect(reopen).not.toHaveBeenCalled()
    expect(runs).toHaveLength(0)
    expect(status('E2')).toBe('ended')
  })
})

it('登记说结束了、窗口其实开着的 Claude 会话:送进那个窗口,不另起一份', async () => {
  const s = { source: 'claude' as const, session_id: 'E4', cwd: '/w/proj', machine: 'mac' }
  hub.ingest({ ...s, kind: 'prompt' }); hub.ingest({ ...s, kind: 'session_end' })
  windows.set('E4', 'proj-e4')
  expect(actions({ exactSession: id => makeCliSessionStore(db).get(id) }).say('E4', '接着说')).toMatchObject({ ok: true, say_id: expect.any(String) })
  await vi.waitFor(() => expect(relayed).toEqual([{ name: 'proj-e4', text: '接着说' }]))
  expect(runs).toHaveLength(0)
})

describe('开在电脑窗口里的 Claude 会话(2026-10-18):话送进窗口,不起 resume 副本', () => {
  it('在跑也能说;送进窗口;不改登记处状态(窗口自己的 hooks 报)', async () => {
    hub.ingest({ source: 'claude', kind: 'prompt', session_id: 'W1', cwd: '/w/proj/.claude/worktrees/x', machine: 'mac' })
    windows.set('W1', 'proj-fd')
    const a = actions()
    expect(a.say('W1', '手机上的一句')).toMatchObject({ ok: true })
    await vi.waitFor(() => expect(relayed).toEqual([{ name: 'proj-fd', text: '手机上的一句' }]))
    expect(runs).toHaveLength(0)
    expect(status('W1')).toBe('running')
    expect(a.say('W1', '又一句')).toMatchObject({ ok: true })   // 不排他:窗口按顺序读
  })
  it('登记已结束但窗口仍可送达时，设备和桌面都送进窗口', async () => {
    const session_id = 'W-ended'
    const identity = { source: 'claude' as const, session_id, cwd: '/w/proj', machine: 'mac' }
    hub.ingest({ ...identity, kind: 'prompt' })
    const windowSession = hub.lookup(session_id)
    hub.ingest({ ...identity, kind: 'session_end' })
    expect(hub.list({ includeEnded: true }).find(row => row.session_id === session_id)?.status).toBe('ended')
    const lookup = vi.spyOn(hub, 'lookup').mockReturnValue(windowSession)
    try {
      windows.set(session_id, 'proj-ended')
      const handlers = terminalOwnerHandlers({ cliActions: actions() })
      const say = (operator: boolean) => {
        const url = new URL('http://x/v1/cli/session-say')
        return routePhone(handlers, url, new Request(url, {
          method: 'POST', body: JSON.stringify({ session_id, text: '接着说' }),
        }), { operator })
      }
      for (const operator of [true, false]) {
        const reply = await say(operator)
        expect(reply?.status).toBe(200)
        expect(await reply?.json()).toEqual({ ok: true, accepted: true, say_id: expect.any(String) })
      }
      await vi.waitFor(() => expect(relayed).toEqual([{ name: 'proj-ended', text: '接着说' }, { name: 'proj-ended', text: '接着说' }]))
      expect(runs).toHaveLength(0)
    } finally { lookup.mockRestore() }
  })
  it('发信小进程跑着时登记 busy,完了就放(空闲自动重启别杀在半路,评审 10-19 #2)', async () => {
    hub.ingest({ source: 'claude', kind: 'stop', session_id: 'W5', cwd: '/w/proj', machine: 'mac', text: '上一轮' })
    windows.set('W5', 'proj-w5')
    expect(actions().say('W5', '一句')).toMatchObject({ ok: true })
    await vi.waitFor(() => expect(busy).toEqual(['+cli-relay:W5', '-cli-relay:W5']))
  })
  it('没送进窗口 ⇒ 歇着的会话下一句写明没送到;在跑的不改状态(评审 10-19 #3)', async () => {
    relayResult = { ok: false, error: 'no RELAY_SENT' }
    hub.ingest({ source: 'claude', kind: 'stop', session_id: 'W6', cwd: '/w/proj', machine: 'mac', text: '上一轮' })
    windows.set('W6', 'proj-w6')
    expect(actions().say('W6', '一句')).toMatchObject({ ok: true })
    await vi.waitFor(() => expect(hub.list({ includeEnded: true }).find(v => v.session_id === 'W6')?.last_summary).toContain('手机上那句没送到'))
    expect(status('W6')).toBe('idle')
    hub.ingest({ source: 'claude', kind: 'prompt', session_id: 'W7', cwd: '/w/proj', machine: 'mac' })
    windows.set('W7', 'proj-w7')
    expect(actions().say('W7', '一句')).toMatchObject({ ok: true })
    await vi.waitFor(() => expect(relayed.map(r => r.name)).toContain('proj-w7'))
    await flush(); await flush()
    expect(status('W7')).toBe('running')
    expect(hub.list({ includeEnded: true }).find(v => v.session_id === 'W7')?.last_summary ?? '').not.toContain('没送到')
  })
  it('同一条会话连着两句 ⇒ 一句送完才送下一句(评审 10-19 #8)', async () => {
    hub.ingest({ source: 'claude', kind: 'stop', session_id: 'W8', cwd: '/w/proj', machine: 'mac', text: '上一轮' })
    windows.set('W8', 'proj-w8')
    let inFlight = 0, maxInFlight = 0
    const gates: (() => void)[] = []
    const core = makeCliReplyCore({
      hub, log: () => {}, dangerously: false, run: async () => ({ code: 0, stdout: '', stderr: '', timedOut: false }),
      liveWindow: {
        find: (s) => windows.has(s.session_id) ? { pid: 1, name: windows.get(s.session_id)!, kind: 'interactive' } : null,
        relay: async (_w, text) => { inFlight++; maxInFlight = Math.max(maxInFlight, inFlight); relayed.push({ name: 'w8', text }); await new Promise<void>(r => gates.push(r)); inFlight--; return { ok: true } },
      },
    })
    const s = hub.lookup('W8')!
    const one = core.resume(s, '第一句'), two = core.resume(s, '第二句')
    await vi.waitFor(() => expect(gates).toHaveLength(1))
    await flush()
    expect(relayed.map(r => r.text)).toEqual(['第一句'])
    gates.shift()!()
    await vi.waitFor(() => expect(gates).toHaveLength(1))
    gates.shift()!()
    await Promise.all([one, two])
    expect(relayed.map(r => r.text)).toEqual(['第一句', '第二句'])
    expect(maxInFlight).toBe(1)
  })
  it('窗口关了 ⇒ 照旧 resume,而且在会话起点的文件夹里起', async () => {
    hub.ingest({ source: 'claude', kind: 'stop', session_id: 'W2', cwd: '/w/proj/.claude/worktrees/x', machine: 'mac', text: '上一轮' })
    const a = actions()
    expect(a.say('W2', '接着')).toMatchObject({ ok: true })
    await vi.waitFor(() => expect(runs).toHaveLength(1))
    expect(relayed).toHaveLength(0)
    runs[0]!.done({ code: 0, stdout: 'ok', stderr: '', timedOut: false })
  })
  it('keeps decisions in a full phone list and reads an exact preview for one session', () => {
    const display = { body: { kind: 'command' as const, command: '示'.repeat(8192) } }
    const cwd = '/sample/project', ids = Array.from({ length: 24 }, (_, i) => `preview-${i}`)
    for (const session_id of ids) hub.permissionAsked({ source: 'claude', cwd, session_id,
      tool_name: 'Bash', summary: 'summary', display, execution_cwd: cwd, truncated: false })
    const read = (sessionId?: string) => phoneCliSessionRows({
      frameBudget: PHONE_FRAME_BUDGET_BYTES, list: () => hub.list({ limit: 50 }).filter(row => !sessionId || row.session_id === sessionId),
    })
    const list = read()
    expect(list).toHaveLength(ids.length)
    expect(framedTooLargeFor(JSON.stringify({ ok: true, sessions: list }), PHONE_FRAME_BUDGET_BYTES)).toBe(false)
    expect(list.every(row => row.pending?.summary === 'summary' && row.pending.truncated === false && !row.pending.display)).toBe(true)
    const single = read(ids[0])[0]?.pending
    expect(single?.display?.body.kind === 'command' && single.display.body.command === display.body.command && single.cwd === cwd).toBe(true)
  })

  it('列表里带 live_window(只给 Claude 会话),过 schema', async () => {
    hub.ingest({ source: 'claude', kind: 'stop', session_id: 'W3', cwd: '/w/proj' })
    hub.ingest({ source: 'codex', kind: 'stop', session_id: 'W4', cwd: '/w/proj' })
    windows.set('W3', 'a'); windows.set('W4', 'b')
    // 手机那一份列表(P3c-2 起是 GET /v1/cli/sessions 按 caller 回的;旧路径 /m/api/cli/sessions 是它的别名)
    const body = { ok: true, sessions: phoneCliSessionRows({ list: () => hub.list(), actions: actions() }) as any[] }
    PHONE_API_SCHEMAS['GET /m/api/cli/sessions']!.parse(body)
    const by = (id: string) => body.sessions.find((s: { session_id: string }) => s.session_id === id)
    expect(by('W3').live_window).toBe(true)
    expect(by('W4').live_window).toBeUndefined()
  })
})

describe('POST /m/api/cli/permission、/m/api/cli/say 与列表里的码', () => {
  const post = async (cliActions: ReturnType<typeof actions> | undefined, path: string, body: unknown, method = 'POST') => {
    if (path === '/m/api/cli/sessions') return { status: 200, body: { ok: true, sessions: phoneCliSessionRows({ list: () => hub.list({ limit: 50 }), ...(cliActions ? { actions: cliActions } : {}) }) } as any }
    // 直接查终端那张表:P3d-3 起两条登记在不撞名的新键上(老路径是面板里的纯改名别名,legacy-renames.test.ts 比过一样)
    const url = 'http://x' + path.replace('/m/api/cli/permission', '/v1/cli/decide').replace('/m/api/cli/say', '/v1/cli/session-say')
    const r = await routePhone(terminalOwnerHandlers({ ...(cliActions ? { cliActions } : {}) }), new URL(url), new Request(url, { method, ...(method === 'POST' ? { body: JSON.stringify(body) } : {}) }))
    return { status: r!.status, body: await r!.json() as any }
  }
  it('列表:开了码 ⇒ pending.hash + actionable;在场 ⇒ 不挂 pending;过 schema', async () => {
    await ask('L1')
    hub.ingest({ source: 'claude', kind: 'prompt', session_id: 'L2', cwd: '/w/proj', machine: 'mac' })
    presence = 'present'
    await ask('L2')
    const a = actions()
    const r = await post(a, '/m/api/cli/sessions', null, 'GET')
    PHONE_API_SCHEMAS['GET /m/api/cli/sessions']!.parse(r.body)
    const by = (id: string) => r.body.sessions.find((s: any) => s.session_id === id)
    expect(by('L1').pending).toMatchObject({ tool: 'Bash', hash: a.pendingHash('L1'), actionable: true })
    expect(by('L2')).toMatchObject({ status: 'running', pending: null })
  })
  it('拍板:200 / 409 / 404 / 400 / 405 / 503,过 schema', async () => {
    await ask('P1')
    const a = actions()
    const s = PHONE_API_SCHEMAS['POST /m/api/cli/permission']!
    const ok = await post(a, '/m/api/cli/permission', { session_id: 'P1', hash: a.pendingHash('P1'), decision: 'allow' })
    expect(ok).toEqual({ status: 200, body: { ok: true } }); s.parse(ok.body)
    const stale = await post(a, '/m/api/cli/permission', { hash: 'abcde', decision: 'allow' })
    expect(stale.status).toBe(409); s.parse(stale.body)
    expect((await post(a, '/m/api/cli/permission', { session_id: 'nope', decision: 'deny' })).status).toBe(404)
    expect((await post(a, '/m/api/cli/permission', { session_id: 'P1', decision: 'maybe' })).status).toBe(400)
    expect((await post(a, '/m/api/cli/permission', { decision: 'allow' })).status).toBe(400)
    expect((await post(a, '/m/api/cli/permission', { hash: 'NOT-A-HASH', decision: 'allow' })).status).toBe(400)
    expect((await post(a, '/m/api/cli/permission', null, 'GET')).status).toBe(405)
    expect((await post(undefined, '/m/api/cli/permission', { session_id: 'P1', decision: 'allow' })).status).toBe(503)
  })
  it('说一句:收下 200 accepted;busy 409;空 / 太长 400;过 schema', async () => {
    hub.ingest({ source: 'claude', kind: 'stop', session_id: 'Y1', cwd: '/w/proj' })
    const a = actions()
    const s = PHONE_API_SCHEMAS['POST /m/api/cli/say']!
    const ok = await post(a, '/m/api/cli/say', { session_id: 'Y1', text: '  接着做  ' })
    expect(ok).toEqual({ status: 200, body: { ok: true, accepted: true } }); s.parse(ok.body)
    const busy = await post(a, '/m/api/cli/say', { session_id: 'Y1', text: '再一句' })
    expect(busy).toEqual({ status: 409, body: { ok: false, error: 'cli_session_busy' } }); s.parse(busy.body)
    expect((await post(a, '/m/api/cli/say', { session_id: 'Y1', text: '   ' })).status).toBe(400)
    expect((await post(a, '/m/api/cli/say', { session_id: 'Y1', text: 'x'.repeat(PHONE_CLI_SAY_MAX + 1) })).status).toBe(400)
    expect((await post(a, '/m/api/cli/say', { text: 'x' })).status).toBe(400)
    expect((await post(a, '/m/api/cli/say', { session_id: 'nope', text: 'x' })).status).toBe(404)
    await vi.waitFor(() => expect(runs).toHaveLength(1))
    expect(runs[0]!.args).toContain('接着做')
    runs[0]!.done({ code: 0, stdout: 'ok', stderr: '', timedOut: false })
  })
})

describe('看着它跑(GET /m/api/cli/activity)', () => {
  it('分页从 Claude 记录识别恢复摘要，短视图不泄露摘要，用户粘贴的同文仍是发言', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cc-compact-'))
    try {
      const path = join(dir, 'a.jsonl')
      const copied = 'This session is being continued from a previous conversation that ran out of context.\n<system-reminder>log</system-reminder>'
      const record = (text: string, extra = {}) => JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text }] }, ...extra })
      writeFileSync(path, [record('检查这段记录'), record(copied + ' TOKEN=syntheticvalue', { isCompactSummary: true, isMeta: true }), record(copied)].join('\n'))
      hub.ingest({ source: 'claude', kind: 'prompt', session_id: 'A1', cwd: '/w/proj', machine: 'mac', transcript_path: path })
      const handlers = terminalOwnerHandlers({ cliActions: actions() })
      const get = async (q: string) => {
        const req = new Request('http://x/v1/cli/activity?session_id=A1' + q)
        return CliActivityPage.parse(await (await routePhone(handlers, new URL(req.url), req))!.json())
      }
      const expanded = await get('&full=1')
      expect(expanded.items).toMatchObject([
        { kind: 'you', text: '检查这段记录' },
        { kind: 'step', notice: 'claude_compaction', text: 'Claude 恢复了上下文', full: copied + ' TOKEN=[已打码]' },
        { kind: 'you', text: copied },
      ])
      expect((await get('')).items).toEqual([{kind: 'you', text: '检查这段记录', at: null}, {kind: 'you', text: copied, at: null}])
      expect((await get('&limit=10')).items[1]).not.toHaveProperty('full')
      expect(makeMatterLog(db).items(makeMatterStore(db).findBySurface('cli','A1')!.id).filter(x => x.key?.startsWith('t:')).map(x => x.kind)).toEqual(['user_message', 'system', 'user_message'])
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('读本机记录尾巴 ⇒ 最近几步;过 schema', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cli-activity-'))
    try {
      const path = join(dir, 's.jsonl')
      writeFileSync(path, [
        JSON.stringify({ type: 'user', message: { content: '跑测试' } }),
        JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'bun test' } }] } }),
      ].join('\n'))
      hub.ingest({ source: 'claude', kind: 'prompt', session_id: 'A1', cwd: '/w/proj', machine: 'mac', transcript_path: path })
      const r = await routePhone(terminalOwnerHandlers({ cliActions: actions() }), new URL('http://x/v1/cli/activity?session_id=A1'), new Request('http://x/v1/cli/activity?session_id=A1'))
      const body = await r!.json()
      expect(r!.status).toBe(200)
      PHONE_API_SCHEMAS['GET /m/api/cli/activity']!.parse(body)
      expect(body.items.map((i: { text: string }) => i.text)).toEqual(['跑测试', '运行 bun test'])
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('保留旧正文的字节,只有新路由显式请求时出全文,翻页不受新增步影响', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cli-activity-pages-'))
    try {
      const path = join(dir, 's.jsonl')
      const reply = '回复'.repeat(400)
      const line = (type: string, content: string) => JSON.stringify({ type, message: { content } }) + '\n'
      const tooLong = '早'.repeat(601)
      writeFileSync(path, line('user', tooLong) + line('assistant', reply) + line('user', '跑测试') +
        JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'bun test' } }] } }) + '\n')
      hub.ingest({ source: 'claude', kind: 'prompt', session_id: 'A1', cwd: '/w/proj', machine: 'mac', transcript_path: path })
      const cliActions = actions()
      const handlers = terminalOwnerHandlers({ cliActions })
      const get = async (query: string) => {
        const req = new Request('http://x/v1/cli/activity?session_id=A1' + query)
        return (await routePhone(handlers, new URL(req.url), req))!
      }
      const legacyItems = [
        { kind: 'you', text: '早'.repeat(599) + '…', at: null },
        { kind: 'said', text: reply.slice(0, 599) + '…', at: null },
        { kind: 'you', text: '跑测试', at: null },
        { kind: 'step', text: '运行 bun test', at: null, verb: 'run', target: 'bun test' },
      ]
      const oldBytes = JSON.stringify({ ok: true, items: legacyItems })
      expect(await (await get('')).text()).toBe(oldBytes)
      const aliases = legacyRoutes({
        v1: async req => (await routePhone(handlers, new URL(req.url), req))!,
      })
      const oldRequest = new Request('http://x/m/api/cli/activity?session_id=A1&full=1&limit=1&before=bogus')
      const aliasResponse = await routePhone(aliases, new URL(oldRequest.url), oldRequest, { caller: { origin: 'device', tier: 'admin' } })
      expect(await aliasResponse!.text()).toBe(oldBytes)
      const [row] = phoneCliSessionRows({ list: () => hub.list(), actions: cliActions }) as Array<{ now?: unknown }>
      expect(row?.now).toEqual(legacyItems[3])

      const fullPage = CliActivityPage.parse(await (await get('&full=1')).json())
      const ids = fullPage.items.map(item => item.id)
      expect(ids.every(id => typeof id === 'string' && id.length > 0)).toBe(true)
      expect(new Set(ids).size).toBe(legacyItems.length)
      const withIds = legacyItems.map((item, i) => ({ ...item, id: ids[i] }))
      expect(fullPage).toEqual({
        ok: true, items: [{ ...withIds[0], full: tooLong }, { ...withIds[1], full: reply }, ...withIds.slice(2)], earlier: null,
      })
      const latest = CliActivityPage.parse(await (await get('&limit=2')).json())
      expect(latest.items).toEqual(withIds.slice(2))
      expect(typeof latest.earlier).toBe('string')
      appendFileSync(path, line('assistant', '新来的步'))
      const middle = CliActivityPage.parse(await (await get('&limit=1&full=1&before=' + latest.earlier)).json())
      expect(middle.items).toEqual([{ ...withIds[1], full: reply }])
      expect(typeof middle.earlier).toBe('string')
      expect(await (await get('&before=' + middle.earlier)).json()).toEqual({ ok: true, items: [withIds[0]], earlier: null })

      for (const query of ['&full=0', '&full=1&full=1', '&limit=1&limit=2', '&limit=', '&limit=0', '&limit=101', '&limit=1.5',
        '&limit=1e1', '&before=', '&before=%3F', '&before=bogus', '&before=x&before=y', '&session_id=A1']) {
        const response = await get(query)
        expect(response.status, query).toBe(400)
        expect(await response.json()).toEqual({ ok: false, error: 'invalid' })
      }
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('全文按帧预算收紧,保留页边界和每一步', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cli-activity-frame-'))
    try {
      const path = join(dir, 's.jsonl')
      const long = '长文'.repeat(20_000)
      const line = JSON.stringify({ type: 'assistant', message: { content: long } }) + '\n'
      writeFileSync(path, line)
      hub.ingest({ source: 'claude', kind: 'prompt', session_id: 'A1', cwd: '/w/proj', machine: 'mac', transcript_path: path })
      const cliActions = actions()
      cliActions.activity('A1')
      appendFileSync(path, line.repeat(18))
      const handlers = terminalOwnerHandlers({ cliActions })
      const get = async (query: string) => {
        const req = new Request('http://x/v1/cli/activity?session_id=A1&limit=18' + query)
        return (await routePhone(handlers, new URL(req.url), req))!
      }
      const shortPage = CliActivityPage.parse(await (await get('')).json())
      const raw = await (await get('&full=1')).text()
      expect(framedTooLargeFor(raw, PHONE_FRAME_BUDGET_BYTES)).toBe(false)
      const page = CliActivityPage.parse(JSON.parse(raw))
      expect(page.items).toHaveLength(18)
      expect(typeof page.earlier).toBe('string')
      expect(page.earlier).toBe(shortPage.earlier)
      for (const item of page.items) {
        expect(item.text).toBe(shortPage.items[0]?.text)
        expect(item.full?.length).toBeGreaterThan(item.text.length)
        expect(item.full?.length).toBeLessThan(long.length)
        expect(item.full?.endsWith('…')).toBe(true)
      }
      for (let chunk = 0; chunk < 3; chunk++) {
        appendFileSync(path, line.repeat(27))
        cliActions.activity('A1')
      }
      const more = new Request('http://x/v1/cli/activity?session_id=A1&limit=100&full=1')
      const compact = await (await routePhone(handlers, new URL(more.url), more))!.text()
      expect(framedTooLargeFor(compact, PHONE_FRAME_BUDGET_BYTES)).toBe(false)
      const compactPage = CliActivityPage.parse(JSON.parse(compact))
      expect(compactPage.items).toHaveLength(100)
      expect(compactPage.items.every(item => item.full === undefined)).toBe(true)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('不认识 ⇒ 404;别的机器 ⇒ remote;没有记录 ⇒ no_transcript;参数坏 ⇒ 400', async () => {
    const a = actions()
    expect(a.activity('nope')).toEqual({ ok: false, error: 'not_found' })
    hub.ingest({ source: 'claude', kind: 'prompt', session_id: 'R1', cwd: '/w/proj', machine: 'pc', transcript_path: '/x.jsonl' })
    expect(a.activity('R1')).toEqual({ ok: false, error: 'cli_session_remote' })
    hub.ingest({ source: 'claude', kind: 'prompt', session_id: 'N1', cwd: '/w/proj', machine: 'mac' })
    expect(a.activity('N1')).toEqual({ ok: false, error: 'no_transcript' })
    hub.ingest({ source: 'claude', kind: 'prompt', session_id: 'G1', cwd: '/w/proj', machine: 'mac', transcript_path: '/definitely/not/here.jsonl' })
    expect(a.activity('G1')).toEqual({ ok: false, error: 'no_transcript' })
    const get = async (q: string) => (await routePhone(terminalOwnerHandlers({ cliActions: a }), new URL('http://x/v1/cli/activity' + q), new Request('http://x/v1/cli/activity' + q)))!
    expect((await get('')).status).toBe(400)
    expect((await get('?session_id=nope')).status).toBe(404)
    expect((await get('?session_id=R1')).status).toBe(409)
    expect((await routePhone(terminalOwnerHandlers({}), new URL('http://x/v1/cli/activity?session_id=A'), new Request('http://x/v1/cli/activity?session_id=A')))!.status).toBe(503)
  })
})

describe('看着它跑只从这件事的步读(M6d)', () => {
  it('activity / currentStep 都从步拿;步是空的 ⇒ 就是空,不退回直接解析记录', () => {
    const asked: Array<[string, number]> = []
    const fromSteps = [{ kind: 'you' as const, text: '跑', at: null }, { kind: 'step' as const, text: '运行 ls', at: null, detail: 'a', verb: 'run' as const, target: 'ls' }]
    const dir = mkdtempSync(join(tmpdir(), 'cli-steps-only-'))
    try {
      // M2 的记录里有东西;步却是空的 —— 以前 view 给 null 会退回整段解析这份记录
      const path = join(dir, 'm2.jsonl')
      writeFileSync(path, JSON.stringify({ type: 'user', message: { content: '记录里的' } }) + '\n')
      const a = actions({ steps: { view: (s, max) => { asked.push([s.session_id, max]); return s.session_id === 'M1' ? fromSteps : [] } } })
      hub.ingest({ source: 'claude', kind: 'prompt', session_id: 'M1', cwd: '/w/proj', machine: 'mac', transcript_path: '/fake/m1.jsonl' })
      hub.ingest({ source: 'claude', kind: 'prompt', session_id: 'M2', cwd: '/w/proj', machine: 'mac', transcript_path: path })
      expect(a.activity('M1')).toEqual({ ok: true, items: fromSteps })
      expect(a.currentStep('M1')).toEqual({ kind: 'step', text: '运行 ls', at: null, verb: 'run', target: 'ls' })
      expect(a.activity('M2')).toEqual({ ok: true, items: [] })
      expect(a.currentStep('M2')).toBeNull()
      expect(asked).toEqual([['M1', 40], ['M1', 20], ['M2', 40], ['M2', 20]])
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('还没有那件事的会话(写轮失败过)第一次被看 ⇒ 当场建那件事、导入一次;记录再长了 ⇒ 只读新增的那一段', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cli-first-view-'))
    try {
      const path = join(dir, 's.jsonl')
      writeFileSync(path, JSON.stringify({ type: 'user', message: { content: '跑测试' } }) + '\n')
      // 只有登记处那一行(钩子那条路接了 turns,每个事件都会建那件事;这里直接写登记处,造出没有那件事的一行)
      makeCliSessionStore(db).touch({ source: 'claude', session_id: 'F1', cwd: '/w/proj', machine: 'mac', transcript_path: path }, Date.now())
      const matters = makeMatterStore(db), log = makeMatterLog(db)
      expect(matters.findBySurface('cli', 'F1')).toBeNull()
      const a = actions()
      expect(a.activity('F1')).toEqual({ ok: true, items: [{ kind: 'you', text: '跑测试', at: null }] })
      const m = matters.findBySurface('cli', 'F1')!
      expect(m).toMatchObject({ kind: 'terminal', title: 'proj' })
      expect(log.items(m.id).map(i => i.kind)).toEqual(['user_message'])
      writeFileSync(path, JSON.stringify({ type: 'user', message: { content: '跑测试' } }) + '\n' + JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'bun test' } }] } }) + '\n')
      expect(a.currentStep('F1')).toMatchObject({ kind: 'step', text: '运行 bun test' })
      expect(log.items(m.id).map(i => i.kind)).toEqual(['user_message', 'tool_call'])
      expect(matters.findBySurface('cli', 'F1')!.id).toBe(m.id)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('那边的会话(别的机器 / A2A)⇒ 照旧回 remote,不建那件事、不读', () => {
    const view = vi.fn(() => [])
    const a = actions({ steps: { view } })
    hub.ingest({ source: 'claude', kind: 'prompt', session_id: 'P1', cwd: '/w/proj', machine: 'pc', transcript_path: '/x.jsonl' })
    hub.observe({ source: 'claude', kind: 'prompt', session_id: 'P2', cwd: '/w/proj', origin_agent: 'hand', transcript_path: '/x.jsonl' })
    expect(a.activity('P1')).toEqual({ ok: false, error: 'cli_session_remote' })
    expect(a.currentStep('P1')).toBeNull()
    expect(a.activity('P2')).toEqual({ ok: false, error: 'cli_session_remote' })
    expect(view).not.toHaveBeenCalled()
  })
})

describe('主人另一台电脑上的会话:手机看跟到这里存着的那份', () => {
  const T = Date.parse('2026-12-30T10:00:00Z')
  /** 跟到家里的步就是这样落库的:没有记录路径,步按 t: 键写进那件事。 */
  const follow = (sessionId: string, kinds: Array<['you' | 'said' | 'step', string]>) => {
    const matters = makeMatterStore(db), store = makeTerminalStepStore({ db, log: makeMatterLog(db), matters })
    const id = matters.findBySurface('cli', sessionId)?.id ?? matters.create({ kind: 'terminal', title: 'proj', origin: 'cli' }).id
    if (!matters.findBySurface('cli', sessionId)) matters.bind(id, 'cli', sessionId)
    store.apply(id, kinds.map(([kind, text], i) => ({ key: `t:0:${i}:0`, kind: kind === 'you' ? 'user_message' as const : kind === 'said' ? 'agent_message' as const : 'tool_call' as const, status: 'completed' as const, payload: { kind, text, at: T + i } })),
      { path: 'x', offset: 1, gen: 0, pending: {} })
  }
  const real = () => { const matters = makeMatterStore(db), log = makeMatterLog(db); return makeTerminalSteps({ store: makeTerminalStepStore({ db, log, matters }), turns: makeTerminalTurnLog({ db, log, matters }) }) }

  it('在跑的给经过和此刻那一步;要整页的(桌面)照旧 remote,好让那台读自己的;没跟过来的照旧 remote', () => {
    const a = actions({ steps: real(), exactSession: makeCliSessionStore(db).get })
    hub.ingest({ source: 'claude', kind: 'prompt', session_id: 'L1', cwd: '/w/proj', machine: 'pc' })
    expect(a.activity('L1')).toEqual({ ok: false, error: 'cli_session_remote' })
    expect(a.currentStep('L1')).toBeNull()
    follow('L1', [['you', '修好它'], ['said', '先看看'], ['step', '改 a.ts']])
    expect(a.activity('L1')).toEqual({ ok: true, items: [{ kind: 'you', text: '修好它', at: T }, { kind: 'said', text: '先看看', at: T + 1 }, { kind: 'step', text: '改 a.ts', at: T + 2 }] })
    expect(a.currentStep('L1')).toEqual({ kind: 'step', text: '改 a.ts', at: T + 2 })
    expect(a.activity('L1', { limit: 40 })).toEqual({ ok: false, error: 'cli_session_remote' })
    expect(a.activity('L1', { limit: 40 }, true)).toEqual({ ok: false, error: 'cli_session_remote' })
    expect(a.say('L1', 'x')).toMatchObject({ ok: false })
  })

  it('说一句:交给那台;进了窗口的等它回结果;没回音说不确定;被拒的照实回', async () => {
    const outcomes: import('./phone-actions').AwaySayOutcome[] = [{ state: 'accepted' }, { state: 'accepted', say_id: 'w1' }, { state: 'silent' }, { state: 'refused', error: 'cli_computer_offline' }]
    const sent: string[] = [], noted: string[] = []
    let settle: (o: { state: 'sent' }) => void = () => {}
    const a = actions({
      exactSession: makeCliSessionStore(db).get, recordReference: (_id, text) => { noted.push(text) },
      away: { say: async (s, text) => { sent.push(`${s.session_id}:${text}`); return outcomes.shift()! }, settled: () => new Promise(r => { settle = r }) },
    })
    // 家里以为它还在跑也照样交过去:在跑没在跑、窗口开没开着,那台才知道
    hub.ingest({ source: 'claude', kind: 'prompt', session_id: 'L2', cwd: '/w/proj', machine: 'pc', origin_agent: 'pc-hand' })
    expect(await a.say('L2', '一')).toEqual({ ok: true })
    expect(a.lastSay!('L2')).toBeNull()
    expect(await a.say('L2', '二')).toEqual({ ok: true, say_id: 'w1' })
    expect(a.lastSay!('L2')).toMatchObject({ id: 'w1', state: 'sending' })
    settle({ state: 'sent' }); await flush()
    expect(a.lastSay!('L2')).toMatchObject({ id: 'w1', state: 'sent' })
    const silent = await a.say('L2', '三') as { say_id: string }
    expect(a.lastSay!('L2')).toMatchObject({ id: silent.say_id, state: 'failed', error: expect.stringContaining('不确定送到没有') })
    expect(await a.say('L2', '四')).toEqual({ ok: false, error: 'cli_computer_offline' })
    expect(sent).toEqual(['L2:一', 'L2:二', 'L2:三', 'L2:四'])
    expect(noted).toEqual(['一', '二', '三'])
    expect(runs).toHaveLength(0)
    // 这台上的会话不走这条路
    hub.ingest({ source: 'claude', kind: 'prompt', session_id: 'L3', cwd: '/w/proj', machine: 'mac' })
    expect(a.say('L3', 'x')).toEqual({ ok: false, error: 'cli_session_busy' })
  })
})

describe('列表一眼:在跑的会话带此刻那一步', () => {
  it('currentStep 取最后一步(不带 detail);主人刚说完 ⇒ null;列表只给在跑的带 now', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cli-now-'))
    try {
      const path = join(dir, 's.jsonl')
      const tool = (id: string, name: string, input: object) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } })
      writeFileSync(path, [JSON.stringify({ type: 'user', message: { content: '跑' } }), tool('a', 'Edit', { file_path: '/p/a.ts', old_string: 'x', new_string: 'y' }), tool('b', 'Bash', { command: 'npm test' })].join('\n'))
      hub.ingest({ source: 'claude', kind: 'prompt', session_id: 'N1', cwd: '/w/proj', machine: 'mac', transcript_path: path })
      const a = actions()
      expect(a.currentStep('N1')).toMatchObject({ kind: 'step', text: '运行 npm test', verb: 'run', target: 'npm test' })
      expect(a.currentStep('N1')!.detail).toBeUndefined()
      const body = { ok: true, sessions: phoneCliSessionRows({ list: () => hub.list(), actions: a }) as any[] }
      PHONE_API_SCHEMAS['GET /m/api/cli/sessions']!.parse(body)
      expect(body.sessions.find((x: { session_id: string }) => x.session_id === 'N1').now.text).toBe('运行 npm test')
      writeFileSync(path, JSON.stringify({ type: 'user', message: { content: '再来' } }))
      expect(a.currentStep('N1')).toBeNull()
      hub.ingest({ source: 'claude', kind: 'stop', session_id: 'N1', cwd: '/w/proj', machine: 'mac', text: '好了' })
      writeFileSync(path, tool('c', 'Bash', { command: 'ls' }))
      const idle = { sessions: phoneCliSessionRows({ list: () => hub.list(), actions: a }) as any[] }
      expect(idle.sessions.find((x: { session_id: string }) => x.session_id === 'N1').now).toBeUndefined()
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
})

describe('送进窗口的结果(10-20 真机:手机先说「已送进」,其实没送到)', () => {
  it('say 回一个 say_id;lastSay 先是 sending,送到 ⇒ sent', async () => {
    hub.ingest({ source: 'claude', kind: 'prompt', session_id: 'R1', cwd: '/w/proj', machine: 'mac' })
    windows.set('R1', 'proj-r1')
    const a = actions()
    const r = a.say('R1', '一句') as { ok: true; say_id?: string }
    expect(r.say_id).toMatch(/^[a-z0-9]{8,}$/)
    expect(a.lastSay!('R1')).toMatchObject({ id: r.say_id, state: 'sending' })
    await vi.waitFor(() => expect(a.lastSay!('R1')).toMatchObject({ id: r.say_id, state: 'sent' }))
  })
  it('没送进去 ⇒ failed + 原因(在跑的会话也看得见,不再只进日志)', async () => {
    hub.ingest({ source: 'claude', kind: 'prompt', session_id: 'R2', cwd: '/w/proj', machine: 'mac' })
    windows.set('R2', 'proj-r2')
    relayResult = { ok: false, error: 'Executable not found in $PATH: "claude"' }
    const a = actions()
    const r = a.say('R2', '一句') as { ok: true; say_id?: string }
    await vi.waitFor(() => expect(a.lastSay!('R2')).toMatchObject({ id: r.say_id, state: 'failed' }))
    expect(a.lastSay!('R2')!.error).toContain('没送进电脑上开着的窗口')
  })
  it('不是开着的窗口(resume 那条路)不带 say_id,也没有 lastSay', () => {
    hub.ingest({ source: 'claude', kind: 'stop', session_id: 'R3', cwd: '/w/proj', machine: 'mac', text: '上一轮' })
    const a = actions()
    const r = a.say('R3', '一句') as { ok: true; say_id?: string }
    expect(r.ok).toBe(true)
    expect(r.say_id).toBeUndefined()
    expect(a.lastSay!('R3')).toBeNull()
  })
})

it('旧 Codex 浏览器标记只在该会话原行证实为 commentary 时归入步骤，实时和已结束页使用同一个游标', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cc-codex-browser-'))
  try {
    const path = join(dir, 'rollout-bx.jsonl'), session_id = 'browser-id'
    const base = { source: 'codex' as const, session_id, cwd: '/w/bx', machine: 'mac', transcript_path: path }
    const at = Date.now() - 1000
    const marker = '::browser-complete{title="Opened approval settings"}'
    const meta = (id: string) => JSON.stringify({ type: 'session_meta', payload: { id } }) + '\n'
    const msg = (phase: string) => JSON.stringify({
      type: 'response_item', timestamp: new Date(at).toISOString(),
      payload: { type: 'message', role: 'assistant', phase, content: [{ type: 'output_text', text: marker }] },
    }) + '\n'
    const head = meta(session_id), comment = msg('commentary'), final = msg('final_answer')
    writeFileSync(path, head + comment + final)
    hub.observe({ ...base, kind: 'prompt' })
    const matters = makeMatterStore(db), matter = matters.findBySurface('cli', session_id)!
    const log = makeMatterLog(db), sessions = makeCliSessionStore(db)
    const stepStore = makeTerminalStepStore({ db, log, matters })
    const state = { path, gen: 0, offset: Buffer.byteLength(head + comment + final), pending: {} }
    stepStore.apply(matter.id, [head, head + comment].map(before => ({
      key: 't:0:' + Buffer.byteLength(before) + ':0', kind: 'agent_message', status: 'completed',
      payload: { kind: 'said', text: marker, at },
    })), state)
    const cli = actions({ exactSession: sessions.get })
    const get = (before?: string) => {
      const result = cli.activity(session_id, { limit: 1, before }, true)
      if (!result.ok) throw Error(result.error)
      return result
    }
    const newest = get()
    expect(newest.items[0]).toMatchObject({ kind: 'said', text: marker })
    const cursor = newest.earlier!
    const live = get(cursor)
    expect(live.items[0]).toMatchObject({ kind: 'step', text: 'Opened approval settings', detail: marker })
    hub.observe({ ...base, kind: 'session_end' })
    expect(get(cursor)).toMatchObject({ items: live.items, source: 'archive' })
    writeFileSync(path, meta('another-id') + comment + final)
    expect(get(cursor).items[0]).toMatchObject({ kind: 'said', text: marker })
    writeFileSync(path, head + comment + final)
    stepStore.apply(matter.id, [], { ...state, gen: 1 })
    expect(get(cursor).items[0]).toMatchObject({ kind: 'said', text: marker })
    rmSync(path)
    expect(get(cursor).items[0]).toMatchObject({ kind: 'said', text: marker })
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

it('同一条旧恢复摘要从实时翻到归档仍折叠，只核对同机同路径同会话的原行', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cc-ended-compact-'))
  try {
    const path = join(dir, 'claude.jsonl'), session_id = 'source-A'
    const at = Date.now() - 10_000
    const text = 'This session is being continued from a previous conversation that ran out of context.'
    const record = (id: string) => JSON.stringify({ type: 'user', sessionId: id, timestamp: new Date(at).toISOString(),
      isCompactSummary: true, message: { content: text } }) + '\n'
    const base = { source: 'claude' as const, session_id, machine: 'mac', cwd: '/melu', transcript_path: path }
    writeFileSync(path, record(session_id))
    hub.observe({ ...base, kind: 'prompt' })
    hub.observe({ ...base, kind: 'stop', text: '这句只在钩子里' })
    const matters = makeMatterStore(db)
    const matter = matters.findBySurface('cli', session_id)!
    const log = makeMatterLog(db), sessions = makeCliSessionStore(db)
    const stepStore = makeTerminalStepStore({ db, matters, log })
    stepStore.apply(matter.id, [{ key: 't:0:0:0', kind: 'user_message', status: 'completed', payload: { kind: 'you', at, text } }],
      {path, gen: 0, offset: Buffer.byteLength(record(session_id)), pending: {}})
    const cli = actions({ exactSession: sessions.get })
    const page = (before?: string) => {
      const result = cli.activity(session_id, { limit: 1, before }, true)
      if (!result.ok) throw Error(result.error)
      return result
    }
    const live = page()
    expect(live.source).toBe('live')
    expect(live.items[0]).toMatchObject({ notice: 'claude_compaction', full: text })
    hub.observe({ ...base, kind: 'session_end' })
    appendFileSync(path, JSON.stringify({ type: 'user', message: { content: '结束后才写的' } }))
    const archived = page()
    expect(archived.source).toBe('archive')
    expect(archived.items).toEqual(live.items)
    expect(page(archived.earlier!).items[0]?.text).toBe('这句只在钩子里')
    const stored = { kind: 'you', text, id: live.items[0]!.id, at }
    rmSync(path)
    expect(page().items[0]).toEqual(stored)
    writeFileSync(path, record('source-B'))
    expect(page().items[0]).toEqual(stored)
    writeFileSync(path, record(session_id))
    sessions.touch({ ...base, transcript_path: join(dir,'changed.jsonl') }, Date.now())
    expect(page().items[0]).toEqual(stored)
    sessions.touch({ ...base, machine: 'another-mac' }, Date.now())
    expect(page().items[0]).toEqual(stored)
    sessions.touch({ ...base, origin_agent: 'remote-hand' }, Date.now())
    expect(page().items[0]).toEqual(stored)
    expect(log.items(matter.id).find(item => item.key === 't:0:0:0')?.kind).toBe('user_message')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

it('operator 精确读取已结束的存档，设备仍按旧协议，过了多久都还读得到', async () => {
  const store = makeCliSessionStore(db)
  const dir = mkdtempSync(join(tmpdir(), 'cli-ended-'))
  try {
    const path = join(dir, 'session.jsonl')
    const session_id = 'archived'
    const base = { source: 'claude' as const, session_id, cwd: '/w/proj', machine: 'mac', transcript_path: path }
    const sample = ['甲', '乙', '丙']
    writeFileSync(path, sample.map(content => JSON.stringify({ type: 'assistant', message: { content } })).join('\n'))
    hub.observe({ ...base, kind: 'prompt' })
    const cliActions = actions({ exactSession: store.get, reopen: () => ({ ok: false, error: 'cli_session_gone' }) })
    const phone = terminalOwnerHandlers({ cliActions })
    const run = async (operator: boolean, suffix: string, body?: object) => {
      const req = new Request('http://x/v1/cli/' + suffix, body ? { method: 'POST', body: JSON.stringify(body) } : {})
      return (await routePhone(phone, new URL(req.url), req, { operator }))!
    }
    const activity = 'activity?session_id=' + session_id
    const legacyBytes = await (await run(false, activity)).text()
    expect(await (await run(true, activity)).text() === legacyBytes).toBe(true)
    const livePage = await (await run(true, activity + '&limit=1')).json()
    const devicePage = await (await run(false, activity + '&limit=1')).json()
    expect(livePage.source).toBe('live')
    expect(devicePage).not.toHaveProperty('source')
    rmSync(path)
    expect(await (await run(true, activity)).text() === legacyBytes).toBe(true)
    expect(await (await run(false, activity)).text()).toBe('{"ok":false,"error":"no_transcript"}')
    hub.observe({ ...base, kind: 'session_end' })
    // 后来落到文件的字不再导入已经结束的会话。
    writeFileSync(path, JSON.stringify({ type: 'assistant', message: { content: '迟到的样例' } }))
    const archivedPage = await (await run(true, activity + '&limit=1')).json()
    expect(archivedPage.source).toBe('archive')
    const newest = CliActivityPage.parse(archivedPage)
    rmSync(path)
    expect(newest.items.length).toBe(1)
    expect(newest.items[0]?.text === sample[2]).toBe(true)
    const earlier = CliActivityPage.parse(await (await run(true, activity + '&before=' + newest.earlier)).json())
    expect(earlier.items.map(item => item.text).join() === sample.slice(0, 2).join()).toBe(true)
    expect(earlier.earlier).toBe(null)
    expect(await (await run(false, activity)).text()).toBe('{"ok":false,"error":"not_found"}')
    const say = await run(true, 'session-say', { session_id, text: '样例' })
    expect(say.status).toBe(409)
    expect(await say.json()).toEqual({ ok: false, error: 'cli_session_gone' })
    expect((await run(true, 'decide', { session_id, decision: 'allow' })).status).toBe(404)
    store.prune(Date.now() + 8 * 24 * 3600_000)
    expect((await (await run(true, activity)).json()).items).toHaveLength(3)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

describe('会话派出去的小助手:记录在哪', () => {
  it('登记里没记路径的(老会话)按会话号找;一分钟里不重找;登记里有了路径就换过去', () => {
    let recorded: string | undefined, looked = 0
    const session = () => ({ session_id: 'old', source: 'claude', cwd: '/p', ...(recorded ? { transcript_path: recorded } : {}) }) as never
    const listed: string[] = []
    const actions = makeCliPhoneActions({
      hub: { lookup: session, list: () => [] }, relay: { pendingHash: () => null, owns: () => false }, resolve: () => false,
      core: { resume: async () => ({ ok: true }) } as never, log: () => {}, steps: {} as never,
      helpers: { list: (s: { transcript_path: string }) => { listed.push(s.transcript_path); return [] }, open: () => null, running: () => 2 } as never,
      transcriptOf: s => { looked++; return s.transcript_path ?? '/found/old.jsonl' },
    })
    expect(actions.helpers!('old')).toEqual({ ok: true, helpers: [] })
    actions.helpers!('old')
    expect([looked, listed]).toEqual([1, ['/found/old.jsonl', '/found/old.jsonl']])
    recorded = '/recorded/old.jsonl'
    actions.helpers!('old')
    expect(listed.at(-1)).toBe('/recorded/old.jsonl')
    expect([actions.helpersRunning!('old'), actions.helpersRunning!('别的')]).toEqual([2, 0])
  })
})
