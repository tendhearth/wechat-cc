import { describe, expect, it } from 'vitest'
import {
  ACK_FRONT_MS, CUE_ASKED_MS, CUE_DONE_MS, CUE_HEIGHT, CUE_WIDTH, PANEL_MAX_HEIGHT, PANEL_WIDTH, RECENT_DONE_MS, WING_CALM, WING_COUNT,
  agoLabel, askKey, collapsedView, cueDurationMs, cueFor, cueText, footerText, frontAcks, groupSessions, isRemote, panelHeight, pruneAcks,
  unackedWaiting, windowSize,
} from './island-model.js'

type Row = Parameters<typeof askKey>[0]
const NOW = Date.parse('2026-12-14T10:00:00Z')
const MIN = 60_000

const row = (over: Partial<Row> = {}): Row => ({
  session_id: 's1', source: 'claude', status: 'running', stale: false, project: 'wechat-cc', cwd: '/w/wechat-cc', machine: 'laptop', origin_agent: null,
  last_summary: null, last_event_at: NOW - MIN, last_prompt_at: NOW - 2 * MIN, pending: null, ...over,
})
const asking = (id: string, since: number, over: Partial<Row> = {}): Row => row({
  session_id: id, status: 'waiting', last_event_at: since, pending: { tool: 'Bash', summary: 'bun run verify', since },
  can_focus: true, terminal_app: 'com.googlecode.iterm2', ...over,
})

describe('分组:在等你 → 在做 → 刚做完', () => {
  it('在等你按等得最久的在最上;在做按最近有动静的在上', () => {
    const groups = groupSessions([
      asking('new', NOW - MIN), asking('old', NOW - 9 * MIN),
      row({ session_id: 'quiet', last_event_at: NOW - 8 * MIN }), row({ session_id: 'busy', last_event_at: NOW - 1000 }),
    ], NOW)
    expect(groups.waiting.map(r => r.session_id)).toEqual(['old', 'new'])
    expect(groups.running.map(r => r.session_id)).toEqual(['busy', 'quiet'])
    expect(groups.done).toEqual([])
  })

  it('刚做完 = 闲着、说过话之后又有过事件、10 分钟内;最多三条,最新的在上', () => {
    const done = (id: string, ago: number) => row({ session_id: id, status: 'idle', last_event_at: NOW - ago, last_prompt_at: NOW - ago - MIN, last_summary: '改好了' })
    const groups = groupSessions([
      done('a', 4 * MIN), done('b', MIN), done('c', 9 * MIN), done('d', 2 * MIN),
      done('too-old', RECENT_DONE_MS + 1),
      // 只开了窗口、一句都没说过:不算做完
      row({ session_id: 'fresh', status: 'idle', last_prompt_at: null }),
      // 跑着跑着 30 分钟没动静被读成闲着:不算做完
      row({ session_id: 'stale', status: 'idle', stale: true }),
    ], NOW)
    expect(groups.done.map(r => r.session_id)).toEqual(['b', 'd', 'a'])
  })

  it('已结束的、没接上 hook 的不进岛', () => {
    const groups = groupSessions([row({ status: 'ended' }), asking('x', NOW, { unhooked: true })], NOW)
    expect(groups).toEqual({ waiting: [], running: [], done: [] })
  })
})

describe('收起时的数字:在等你、而且还没去看过的', () => {
  const waiting = [asking('a', NOW - 3 * MIN), asking('b', NOW - MIN, { source: 'codex' }), asking('c', NOW, { source: 'codex' })]
  const groups = { waiting, running: [row()], done: [] }

  it('没人在等 ⇒ 暗点,哪怕有会话在跑', () => {
    expect(collapsedView({ waiting: [], running: [row()], done: [] }, new Set())).toEqual({ tone: 'calm', count: 0, sources: [] })
  })
  it('有人在等 ⇒ 数字和来源(不重复,按等的先后)', () => {
    expect(collapsedView(groups, new Set())).toEqual({ tone: 'waiting', count: 3, sources: ['claude', 'codex'] })
  })
  it('去看过的那一问不再计数;全看过了就回到暗点', () => {
    const acked = new Set([askKey(waiting[0]!)!])
    expect(collapsedView(groups, acked)).toEqual({ tone: 'waiting', count: 2, sources: ['codex'] })
    expect(collapsedView(groups, new Set(waiting.map(r => askKey(r)!))).tone).toBe('calm')
  })
  it('联系不上后台 ⇒ 不留上一次的数', () => {
    expect(collapsedView(null, new Set(['x']))).toEqual({ tone: 'down', count: 0, sources: [] })
  })
  it('同一条会话再问一次是新的一问:上一问看过,这一问照样计数', () => {
    const first = asking('a', NOW - 5 * MIN), again = asking('a', NOW)
    expect(askKey(first)).not.toBe(askKey(again))
    expect(unackedWaiting([again], new Set([askKey(first)!]))).toEqual([again])
    expect(askKey(row())).toBeNull()
  })
  it('答过的、结束的,它们的「去看过」不再记着', () => {
    const acked = new Set([askKey(waiting[0]!)!, 'gone\n1'])
    expect([...pruneAcks(acked, waiting)]).toEqual([askKey(waiting[0]!)])
  })
})

describe('去看过:会话所在的终端 app 在最前面待满 5 秒', () => {
  const iterm = 'com.googlecode.iterm2'
  it.each([['app', 'com.example.agentapp'], ['editor', 'com.microsoft.VSCode']] as const)(
    '%s 连续在前台 5 秒才算看过，按包名匹配，不依赖程序名', (kind, bundleId) => {
      const session = asking('s', NOW - MIN, { terminal_app: bundleId, host: { kind } })
      const front = { bundleId, since: NOW }
      expect(frontAcks([session], new Set(), { bundleId: iterm, since: NOW - MIN }, NOW).acked).toEqual([])
      expect(frontAcks([session], new Set(), front, NOW + 4999)).toEqual({ acked: [], nextAt: NOW + 5000 })
      expect(frontAcks([session], new Set(), front, NOW + 5000)).toEqual({ acked: [askKey(session)], nextAt: null })
    },
  )
  it('问的时候终端已经在最前面 ⇒ 从那一问算起 5 秒', () => {
    const a = asking('a', NOW)
    const front = { bundleId: iterm, since: NOW - 10 * MIN }
    expect(frontAcks([a], new Set(), front, NOW + ACK_FRONT_MS - 1)).toEqual({ acked: [], nextAt: NOW + ACK_FRONT_MS })
    expect(frontAcks([a], new Set(), front, NOW + ACK_FRONT_MS)).toEqual({ acked: [askKey(a)], nextAt: null })
  })
  it('问了之后才切到终端 ⇒ 从切过去算起 5 秒', () => {
    const a = asking('a', NOW - 3 * MIN)
    const front = { bundleId: iterm, since: NOW }
    expect(frontAcks([a], new Set(), front, NOW + 1000)).toEqual({ acked: [], nextAt: NOW + ACK_FRONT_MS })
    expect(frontAcks([a], new Set(), front, NOW + ACK_FRONT_MS).acked).toEqual([askKey(a)])
  })
  it('同一个终端 app 里几条都在等:一起算看过;别的 app 里的不算', () => {
    const a = asking('a', NOW - MIN), b = asking('b', NOW - MIN), other = asking('c', NOW - MIN, { terminal_app: 'dev.warp.Warp-Stable' })
    const got = frontAcks([a, b, other], new Set(), { bundleId: iterm, since: NOW - MIN }, NOW)
    expect(got).toEqual({ acked: [askKey(a), askKey(b)], nextAt: null })
  })
  it('别的电脑上的、不知道在哪个 app 里的:本机切窗口不算看过', () => {
    const remote = asking('r', NOW - MIN, { can_focus: undefined, origin_agent: 'office-mac' })
    const unknown = asking('u', NOW - MIN, { terminal_app: undefined })
    expect(frontAcks([remote, unknown], new Set(), { bundleId: iterm, since: NOW - MIN }, NOW).acked).toEqual([])
    expect(isRemote(remote)).toBe(true)
    expect(isRemote(unknown)).toBe(false)
  })
  it('最前面不是终端、或者不知道是谁 ⇒ 什么都不算', () => {
    const a = asking('a', NOW - MIN)
    expect(frontAcks([a], new Set(), { bundleId: 'com.apple.Safari', since: NOW - MIN }, NOW)).toEqual({ acked: [], nextAt: null })
    expect(frontAcks([a], new Set(), { bundleId: null, since: NOW - MIN }, NOW)).toEqual({ acked: [], nextAt: null })
    expect(frontAcks([a], new Set(), null, NOW)).toEqual({ acked: [], nextAt: null })
  })
  it('已经看过的不再重复报', () => {
    const a = asking('a', NOW - MIN)
    expect(frontAcks([a], new Set([askKey(a)!]), { bundleId: iterm, since: NOW - MIN }, NOW)).toEqual({ acked: [], nextAt: null })
  })
})

describe('提示:新来一问 / 刚做完一条', () => {
  it('刚打开(没有上一份)不补报:之前就在等的、之前做完的都不提示', () => {
    expect(cueFor(null, [asking('a', NOW - MIN), row({ status: 'idle' })], NOW)).toBeNull()
  })
  it('新来一问 ⇒ 提示;同一问不提示第二遍;再问一次又提示', () => {
    const before = [row({ session_id: 'a' })]
    const ask = [asking('a', NOW)]
    expect(cueFor(before, ask, NOW)).toEqual({ kind: 'asked', session_id: 'a', project: 'wechat-cc', source: 'claude' })
    expect(cueFor(ask, ask, NOW + 1000)).toBeNull()
    expect(cueFor(ask, [asking('a', NOW + MIN)], NOW + MIN)?.kind).toBe('asked')
  })
  it('刚做完一条 ⇒ 提示;做完很久才看到的不提示;放太久折算出来的闲着不提示', () => {
    const before = [row({ session_id: 'a' })]
    expect(cueFor(before, [row({ session_id: 'a', status: 'idle', last_event_at: NOW })], NOW)?.kind).toBe('done')
    expect(cueFor(before, [row({ session_id: 'a', status: 'idle', last_event_at: NOW - 5 * MIN })], NOW)).toBeNull()
    expect(cueFor(before, [row({ session_id: 'a', status: 'idle', stale: true, last_event_at: NOW })], NOW)).toBeNull()
  })
  it('同时有新来一问和刚做完:说新来一问;几问一起来说最新的那条', () => {
    const before = [row({ session_id: 'a' }), row({ session_id: 'b' }), row({ session_id: 'c' })]
    const next = [row({ session_id: 'a', status: 'idle', last_event_at: NOW }), asking('b', NOW - 1000, { project: 'aimeter' }), asking('c', NOW, { project: 'notes' })]
    expect(cueFor(before, next, NOW)).toMatchObject({ kind: 'asked', session_id: 'c', project: 'notes' })
  })
  it('提示只有项目名和一个状态词,不带命令;新来一问显示得久一点', () => {
    const cue = cueFor([row({ session_id: 'a' })], [asking('a', NOW)], NOW)!
    expect(cueText(cue)).toBe('wechat-cc 在等你')
    expect(cueText({ ...cue, kind: 'done' })).toBe('wechat-cc 做完了')
    expect(cueDurationMs(cue)).toBe(CUE_ASKED_MS)
    expect(cueDurationMs({ ...cue, kind: 'done' })).toBe(CUE_DONE_MS)
  })
})

describe('文字与尺寸', () => {
  it('过了多久', () => {
    expect(agoLabel(0)).toBe('刚刚')
    expect(agoLabel(59_999)).toBe('刚刚')
    expect(agoLabel(2 * MIN + 5)).toBe('2 分钟')
    expect(agoLabel(61 * MIN)).toBe('1 小时')
  })
  it('最下面那一句只数画出来的', () => {
    expect(footerText({ waiting: [asking('a', NOW), asking('b', NOW)], running: [row()], done: [] })).toBe('2 条在等你,1 条在做')
    expect(footerText({ waiting: [], running: [], done: [row({ status: 'idle' })] })).toBe('都做完了')
    expect(footerText({ waiting: [], running: [], done: [] })).toBe('')
  })
  it('窗口大小:收起只有刘海加两侧;提示多一行;展开变宽变高', () => {
    const base = { notchWidth: 200, barHeight: 32, panel: 0 }
    expect(windowSize({ ...base, wing: WING_CALM, expanded: false, cue: false })).toEqual({ width: 260, height: 32 })
    expect(windowSize({ ...base, wing: WING_COUNT, expanded: false, cue: true })).toEqual({ width: 336, height: 32 + CUE_HEIGHT })
    expect(windowSize({ ...base, wing: WING_COUNT, expanded: true, cue: true, panel: 150 })).toEqual({ width: PANEL_WIDTH, height: 182 })
    // 没有刘海的屏:菜单栏正中的小胶囊;提示那一行比胶囊宽
    expect(windowSize({ notchWidth: 0, barHeight: 24, wing: WING_CALM, expanded: false, cue: false, panel: 0 })).toEqual({ width: 60, height: 24 })
    expect(windowSize({ notchWidth: 0, barHeight: 24, wing: WING_CALM, expanded: false, cue: true, panel: 0 }).width).toBe(CUE_WIDTH)
  })
  it('展开那一块的高度跟着行数走,封顶后里面自己滚', () => {
    const one = panelHeight({ waiting: [asking('a', NOW)], running: [], done: [] })
    const two = panelHeight({ waiting: [asking('a', NOW)], running: [row()], done: [] })
    expect(two).toBeGreaterThan(one)
    expect(panelHeight({ waiting: [asking('a', NOW)], running: [], done: [] }, 1)).toBeGreaterThan(one)
    const many = Array.from({ length: 40 }, (_, i) => asking(`s${i}`, NOW - i))
    expect(panelHeight({ waiting: many, running: [], done: [] })).toBe(PANEL_MAX_HEIGHT)
    expect(panelHeight(null)).toBeGreaterThan(0)
    expect(panelHeight({ waiting: [], running: [], done: [] })).toBeGreaterThan(0)
  })
})
