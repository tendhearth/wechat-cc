import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createIslandFeed, readTerminalTopic } from './island-feed.js'

const row = (over: Record<string, unknown> = {}) => ({
  session_id: 's1', source: 'claude', status: 'running', stale: false, project: 'wechat-cc', last_summary: null,
  last_event_at: 1, last_prompt_at: 1, pending: null, ...over,
})

/** 一个按 since 回答的假后台:since 和手里的 cursor 一样就挂着,直到 push();fail() 之后的请求都抛错。 */
function fakeDaemon() {
  let cursor = 100, sessions: unknown[] = [row()], broken = false
  let hang: (() => void) | null = null
  const calls: string[] = []
  const invokeApi = vi.fn(async (_m: string, path: string) => {
    calls.push(path)
    if (broken) throw new Error('daemon_down')
    const q = new URL(path, 'http://x').searchParams
    if (Number(q.get('since')) === cursor && Number(q.get('wait_ms')) > 0) await new Promise<void>(r => { hang = r })
    if (broken) throw new Error('daemon_down')
    return { cursor, sessions }
  })
  return {
    invokeApi, calls,
    push(next: unknown[]) { cursor++; sessions = next; const h = hang; hang = null; h?.() },
    release() { const h = hang; hang = null; h?.() },
    fail(on: boolean) { broken = on; const h = hang; hang = null; h?.() },
  }
}

describe('小岛订的终端会话主题(页面这一头)', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('start 先要一份(不带 since、不等 ⇒ 马上回),然后按回来的 cursor 挂着等;后台一推就到', async () => {
    const d = fakeDaemon()
    const feed = createIslandFeed({ invokeApi: d.invokeApi })
    const got: unknown[] = []
    feed.subscribe(rows => got.push(rows))
    expect(feed.current()).toBeUndefined()
    feed.start(); await vi.advanceTimersByTimeAsync(0)
    expect(d.calls[0]).toBe('/v1/subscribe/terminal?wait_ms=0')
    expect(got).toEqual([[row()]])
    expect(d.calls[1]).toBe('/v1/subscribe/terminal?since=100&wait_ms=20000')
    d.push([row({ status: 'waiting' })]); await vi.advanceTimersByTimeAsync(0)
    expect(got).toHaveLength(2)
    expect(feed.current()?.[0]?.status).toBe('waiting')
  })

  it('挂满原样回来(cursor 没变)⇒ 不再发一遍', async () => {
    const d = fakeDaemon()
    const feed = createIslandFeed({ invokeApi: d.invokeApi })
    const cb = vi.fn(); feed.subscribe(cb)
    feed.start(); await vi.advanceTimersByTimeAsync(0)
    d.release(); await vi.advanceTimersByTimeAsync(0)
    d.release(); await vi.advanceTimersByTimeAsync(0)
    expect(cb).toHaveBeenCalledTimes(1)
    expect(d.calls.length).toBeGreaterThanOrEqual(3)
  })

  it('拉不到 ⇒ 发 null,不留上一次的那几行;按 1 秒重连,连上马上又有', async () => {
    const d = fakeDaemon()
    const feed = createIslandFeed({ invokeApi: d.invokeApi })
    const got: unknown[] = []; feed.subscribe(rows => got.push(rows))
    feed.start(); await vi.advanceTimersByTimeAsync(0)
    d.fail(true); await vi.advanceTimersByTimeAsync(0)
    expect(got.at(-1)).toBeNull()
    expect(feed.current()).toBeNull()
    // 后台没重启、内容也没变(cursor 还是那个数):重连那一次不带 since,所以马上回,不会挂满 20 秒
    d.fail(false); await vi.advanceTimersByTimeAsync(1_000)
    expect(d.calls.slice(0, 3)).toEqual(['/v1/subscribe/terminal?wait_ms=0', '/v1/subscribe/terminal?since=100&wait_ms=20000', '/v1/subscribe/terminal?wait_ms=0'])
    expect(got.at(-1)).toEqual([row()])
  })

  it('stop 之后不再发;订的人自己抛错不影响别人', async () => {
    const d = fakeDaemon()
    const feed = createIslandFeed({ invokeApi: d.invokeApi })
    const good = vi.fn()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    feed.subscribe(() => { throw new Error('crash') }); const off = feed.subscribe(good)
    feed.start(); await vi.advanceTimersByTimeAsync(0)
    expect(good).toHaveBeenCalledTimes(1)
    feed.stop()
    d.push([row({ status: 'idle' })]); await vi.advanceTimersByTimeAsync(0)
    expect(good).toHaveBeenCalledTimes(1)
    off()
    vi.restoreAllMocks()
  })

  it('形状不对当拉不到;个别行缺了要紧的字段就丢掉那一行', () => {
    expect(() => readTerminalTopic({ sessions: [] })).toThrow()
    expect(() => readTerminalTopic({ cursor: 1, sessions: null })).toThrow()
    expect(() => readTerminalTopic(null)).toThrow()
    const got = readTerminalTopic({ cursor: 7, sessions: [row(), { session_id: 'x' }, row({ session_id: 's2', status: 'dancing' }), 'junk'] })
    expect(got).toEqual({ cursor: 7, sessions: [row()] })
  })
})
