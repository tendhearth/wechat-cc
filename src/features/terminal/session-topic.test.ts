import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { islandRow, makeSessionTopic } from './session-topic'
import { makeTerminalFocus } from './focus'

type Row = { session_id: string; status: string; last_event_at: number }
const row = (over: Partial<Row> = {}): Row => ({ session_id: 'abc123', status: 'running', last_event_at: 1, ...over })
const T0 = Date.parse('2026-12-14T10:00:00Z')

describe('终端会话主题(小岛订的那一条)', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(T0) })
  afterEach(() => { vi.useRealTimers() })

  it('先给 app 行，名字查到后唤醒订阅，不用再等 hook 事件', async () => {
    const terminal = { bundle_id: 'com.example.agentapp' }
    const lookup = () => ({ machine: '', origin_agent: null, cwd: '/work', terminal_json: JSON.stringify(terminal) })
    const name = Promise.withResolvers<string>()
    const resolveAppName = vi.fn(() => name.promise)
    const focus = makeTerminalFocus({ lookup, platform: 'darwin', machine: '', resolveAppName, onHostName: () => topic.poke() })
    const topic = makeSessionTopic({ list: () => [islandRow(row(), focus.metadata('abc123'))] })
    const first = await topic.wait(null, 0)
    expect(first.sessions?.[0]).toMatchObject({ terminal_app: terminal.bundle_id, can_focus: true, host: { kind: 'app' } })
    const next = topic.wait(first.cursor, 20_000)
    name.resolve('Example')
    await vi.advanceTimersByTimeAsync(100)
    expect((await next).sessions?.[0]?.host).toEqual({ kind: 'app', name: 'Example' })
    expect(first.sessions?.[0]?.host).toEqual({ kind: 'app' })
    expect(resolveAppName).toHaveBeenCalledExactlyOnceWith(terminal.bundle_id)
    topic.dispose()
  })

  function setup(initial: Row[] = [row()]) {
    let rows: Row[] | Error = initial
    const list = vi.fn(() => { if (rows instanceof Error) throw rows; return rows })
    const topic = makeSessionTopic<Row>({ list })
    return { topic, list, set: (next: Row[] | Error) => { rows = next } }
  }

  it('since 不给 ⇒ 马上回一份;cursor 从开机毫秒数起跳,手里是别的数也马上回', async () => {
    const { topic } = setup()
    const first = await topic.wait(null, 20_000)
    expect(first.sessions).toEqual([row()])
    expect(first.cursor).toBeGreaterThan(T0)
    expect((await topic.wait(first.cursor - 7, 20_000)).cursor).toBe(first.cursor)
  })

  it('戳了但内容没变 ⇒ 接着挂;内容变了 ⇒ cursor 加一、挂着的马上回', async () => {
    const { topic, set } = setup()
    const first = await topic.wait(null, 0)
    const waiting = topic.wait(first.cursor, 20_000)
    let settled = false; void waiting.then(() => { settled = true })
    topic.poke()
    await vi.advanceTimersByTimeAsync(100)
    expect(settled).toBe(false)
    set([row({ status: 'waiting', last_event_at: 2 })])
    topic.poke()
    await vi.advanceTimersByTimeAsync(100)
    const got = await waiting
    expect(got.cursor).toBe(first.cursor + 1)
    expect(got.sessions?.[0]?.status).toBe('waiting')
  })

  it('没变就挂满 maxMs,原样回(cursor 不动)', async () => {
    const { topic } = setup()
    const first = await topic.wait(null, 0)
    const idle = topic.wait(first.cursor, 20_000)
    let settled = false; void idle.then(() => { settled = true })
    await vi.advanceTimersByTimeAsync(19_900)
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(200)
    expect((await idle).cursor).toBe(first.cursor)
  })

  it('没人戳的变化(30 分钟没动静读成闲着那一下):有人在等时 15 秒内兜底重算出来', async () => {
    const { topic, set } = setup()
    const first = await topic.wait(null, 0)
    const waiting = topic.wait(first.cursor, 25_000)
    let settled = false; void waiting.then(() => { settled = true })
    set([row({ status: 'idle' })])
    await vi.advanceTimersByTimeAsync(14_000)
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1_100)
    expect((await waiting).sessions?.[0]?.status).toBe('idle')
  })

  it('没人在等就不重算:戳一百次也只记一笔,下一个来问的人才算', async () => {
    const { topic, list, set } = setup()
    const first = await topic.wait(null, 0)
    expect(list).toHaveBeenCalledTimes(1)
    set([row({ status: 'waiting' })])
    for (let i = 0; i < 100; i++) topic.poke()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(list).toHaveBeenCalledTimes(1)
    const next = await topic.wait(first.cursor, 20_000)
    expect(list).toHaveBeenCalledTimes(2)
    expect(next.cursor).toBe(first.cursor + 1)
  })

  it('读不出来 ⇒ sessions 是 null(不拿旧的一份顶);读得出来了再变回去', async () => {
    const { topic, set } = setup()
    const first = await topic.wait(null, 0)
    set(new Error('db busy'))
    topic.poke()
    const down = await topic.wait(first.cursor, 0)
    expect(down.sessions).toBeNull()
    expect(down.cursor).toBe(first.cursor + 1)
    set([row()])
    topic.poke()
    const back = await topic.wait(down.cursor, 0)
    expect(back.sessions).toEqual([row()])
    expect(back.cursor).toBe(down.cursor + 1)
  })

  it('请求断了(signal)⇒ 马上放手;关机(dispose)⇒ 叫醒所有等着的,之后不再排计时器', async () => {
    const { topic } = setup()
    const first = await topic.wait(null, 0)
    const abort = new AbortController()
    const aborted = topic.wait(first.cursor, 20_000, abort.signal)
    abort.abort()
    expect((await aborted).cursor).toBe(first.cursor)
    const parked = topic.wait(first.cursor, 20_000)
    topic.dispose()
    expect((await parked).cursor).toBe(first.cursor)
    expect(vi.getTimerCount()).toBe(0)
    topic.poke()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('重启后(新的一份主题)cursor 一定比上一次的大:旧 cursor 对不上,马上拿到新内容', async () => {
    const before = await setup().topic.wait(null, 0)
    vi.setSystemTime(T0 + 5_000)
    const after = setup()
    const got = await after.topic.wait(before.cursor, 20_000)
    expect(got.cursor).toBeGreaterThan(before.cursor)
    expect(got.sessions).toEqual([row()])
  })
})

describe('小岛的一行:登记处的一行 + 能不能跳回终端 + 在哪个 app 里', () => {
  it('包名直接报上来的照用;只报了终端程序名的按对照认出来', () => {
    expect(islandRow({ session_id: 'a' }, { terminal: { bundle_id: 'dev.warp.Warp-Stable' }, can_focus: true }))
      .toEqual({ session_id: 'a', terminal: { bundle_id: 'dev.warp.Warp-Stable' }, can_focus: true, terminal_app: 'dev.warp.Warp-Stable' })
    expect(islandRow({ session_id: 'b' }, { terminal: { term_program: 'iTerm.app' } }).terminal_app).toBe('com.googlecode.iterm2')
  })
  it('没报过位置、或者认不出是哪个 app ⇒ 不带 terminal_app(小岛就不会拿它算「去看过」)', () => {
    expect(islandRow({ session_id: 'a' }, {})).toEqual({ session_id: 'a' })
    expect(islandRow({ session_id: 'a' }, {}, 0)).toEqual({ session_id: 'a' })
    expect(islandRow({ session_id: 'a' }, {}, 2)).toEqual({ session_id: 'a', helpers: 2 })
    expect(islandRow({ session_id: 'b' }, { terminal: { tty: '/dev/ttys003' } })).toEqual({ session_id: 'b', terminal: { tty: '/dev/ttys003' } })
  })
})
