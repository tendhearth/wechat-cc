import { describe, it, expect, vi } from 'vitest'
import { getEventListeners } from 'node:events'
import { parseUpdates, startLongPollLoops, sleep, ZOMBIE_TIMEOUT_STREAK, type RawUpdate } from './poll-loop'
import type { Account } from './ilink-glue'

/**
 * Wait until `pred()` holds, yielding a real macrotask between checks.
 *
 * Use this instead of `await new Promise(r => setTimeout(r, 50))` before an
 * assertion. A fixed sleep encodes a guess about how fast the machine is, and
 * a loaded CI runner falsifies the guess: the backoff-retry test below asserted
 * five health events after 50ms and got four on windows-latest, which reads as
 * a product failure but is only a slow box. Waiting on the condition costs
 * nothing on a fast machine and cannot come up short on a slow one; the
 * timeout still fails a genuine hang, just with a ceiling rather than a race.
 */
async function waitFor(pred: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!pred()) {
    if (Date.now() > deadline) {
      throw new Error(`waitFor: condition still false after ${timeoutMs}ms`)
    }
    await new Promise(r => setTimeout(r, 1))
  }
}

describe('sleep', () => {
  it('removes its abort listener when the timer fires (no leak on a long-lived signal)', async () => {
    // Regression: the retry-backoff sleep added a `{once:true}` abort listener
    // per call but only auto-removed it if abort actually fired. A flapping
    // account (repeated getUpdates failures) accumulated one un-fired listener
    // per cycle on the loop's long-lived AbortSignal → MaxListenersExceeded +
    // a slow closure leak. The timer-fire path must remove the listener too.
    vi.useFakeTimers()
    try {
      const ac = new AbortController()
      const p1 = sleep(100, ac.signal)
      const p2 = sleep(100, ac.signal)
      expect(getEventListeners(ac.signal, 'abort')).toHaveLength(2) // both armed
      await vi.advanceTimersByTimeAsync(100)
      await Promise.all([p1, p2])
      expect(getEventListeners(ac.signal, 'abort')).toHaveLength(0) // removed on fire
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('parseUpdates', () => {
  it('normalizes a text message', () => {
    const raw: RawUpdate[] = [{
      message_id: 1,
      from_user_id: 'u1',
      create_time_ms: 1234000,
      message_type: 1,
      message_state: 2,
      item_list: [{ type: 1, text_item: { text: 'hi' } }],
    }]
    const [msg] = parseUpdates(raw, { accountId: 'A', resolveUserName: () => '小白' })
    expect(msg).toMatchObject({
      chatId: 'u1', userId: 'u1', userName: '小白',
      text: 'hi', msgType: 'text', accountId: 'A',
    })
    expect(msg!.createTimeMs).toBe(1234000)
    expect(msg!.wechatChatType).toBe('direct')
  })

  it.each(['from_user_id', 'to_user_id', 'session_id'] as const)('recognizes a group ID in %s', field => {
    const [msg] = parseUpdates([{
      message_type: 1, from_user_id: 'owner@im.wechat', [field]: 'room@chatroom',
    }], { accountId: 'A', resolveUserName: () => undefined })
    expect(msg?.wechatChatType).toBe('group')
  })

  it('毒丸防护:updates 里 null / 原始值元素被跳过,好消息照常解析(不抛)', () => {
    const good = {
      message_id: 9, from_user_id: 'u1', create_time_ms: 1000,
      message_type: 1, message_state: 2, item_list: [{ type: 1, text_item: { text: 'hi' } }],
    }
    // 坏网/代理篡改塞进 null、数字、字符串等畸形元素 —— 之前 msg.message_type 会
    // 在 null 上抛,连累整批(sync_buf 不前进 → 永远重取 → 机器人卡死)。
    const raw = [null, 42, 'garbage', good] as unknown as RawUpdate[]
    const msgs = parseUpdates(raw, { accountId: 'A', resolveUserName: () => 'x' })
    expect(msgs).toHaveLength(1)
    expect(msgs[0]!.text).toBe('hi')
  })

  it('毒丸防护:item_list 里的 null 元素被跳过,好 item 照常解析(不抛)', () => {
    const raw = [{
      message_id: 7, from_user_id: 'u1', create_time_ms: 1000,
      message_type: 1, message_state: 2,
      item_list: [null, { type: 1, text_item: { text: 'ok' } }],
    }] as unknown as RawUpdate[]
    const msgs = parseUpdates(raw, { accountId: 'A', resolveUserName: () => 'x' })
    expect(msgs).toHaveLength(1)
    expect(msgs[0]!.text).toBe('ok')
  })

  it('毒丸防护:updates 不是数组时返回空、不抛', () => {
    expect(parseUpdates(null as unknown as RawUpdate[], { accountId: 'A', resolveUserName: () => undefined })).toEqual([])
    expect(parseUpdates({ length: 3 } as unknown as RawUpdate[], { accountId: 'A', resolveUserName: () => undefined })).toEqual([])
  })

  it('uses create_time_ms directly (already in ms)', () => {
    const raw: RawUpdate[] = [{
      from_user_id: 'u',
      create_time_ms: 100000,
      message_type: 1,
      message_state: 2,
      item_list: [{ type: 1, text_item: { text: 'x' } }],
    }]
    const [msg] = parseUpdates(raw, { accountId: 'A', resolveUserName: () => undefined })
    expect(msg!.createTimeMs).toBe(100000)
  })

  it('produces attachment entry for an image message', () => {
    const raw: RawUpdate[] = [{
      from_user_id: 'u',
      create_time_ms: 1000,
      message_type: 1,
      message_state: 2,
      item_list: [{
        type: 2,
        image_item: {
          media: { encrypt_query_param: 'abc', aes_key: 'base64key' },
          aeskey: 'base64key',
        },
      }],
    }]
    const [msg] = parseUpdates(raw, { accountId: 'A', resolveUserName: () => undefined })
    expect(msg!.attachments).toHaveLength(1)
    expect(msg!.attachments![0]).toMatchObject({ kind: 'image' })
  })

  it('extracts full quoted text (prefers message_item text over title) + type', () => {
    const raw: RawUpdate[] = [{
      from_user_id: 'u',
      create_time_ms: 1000,
      message_type: 1,
      message_state: 2,
      item_list: [
        {
          type: 1,
          msg_id: 'cur-1',
          ref_msg: {
            title: '明天下午三点的会议…',
            message_item: { type: 1, text_item: { text: '明天下午三点的会议改到周四了，记得通知大家' } },
          },
        },
        { type: 1, text_item: { text: 'this' } },
      ],
    }]
    const [msg] = parseUpdates(raw, { accountId: 'A', resolveUserName: () => undefined })
    expect(msg!.quote).toEqual({ type: 'text', text: '明天下午三点的会议改到周四了，记得通知大家' })
    expect(msg!.text).not.toContain('[引用')
    expect(msg!.text).toBe('this')
  })

  it('keeps current text when ref_msg and text_item are on the same item', () => {
    const raw: RawUpdate[] = [{
      from_user_id: 'u',
      create_time_ms: 1000,
      message_type: 1,
      message_state: 2,
      item_list: [{
        type: 1,
        msg_id: 'cur-1',
        ref_msg: {
          title: '上一条…',
          message_item: { type: 1, text_item: { text: '上一条完整内容' } },
        },
        text_item: { text: '这次回复正文' },
      }],
    }]
    const [msg] = parseUpdates(raw, { accountId: 'A', resolveUserName: () => undefined })
    expect(msg!.quote).toEqual({ type: 'text', text: '上一条完整内容' })
    expect(msg!.msgType).toBe('text')
    expect(msg!.text).toBe('这次回复正文')
  })

  it('does not mark a quote-only ref item as current text', () => {
    const raw: RawUpdate[] = [{
      from_user_id: 'u',
      create_time_ms: 1000,
      message_type: 1,
      message_state: 2,
      item_list: [{
        type: 1,
        ref_msg: {
          title: '上一条…',
          message_item: { type: 1, text_item: { text: '上一条完整内容' } },
        },
      }],
    }]
    const [msg] = parseUpdates(raw, { accountId: 'A', resolveUserName: () => undefined })
    expect(msg!.quote).toEqual({ type: 'text', text: '上一条完整内容' })
    expect(msg!.msgType).toBe('unknown')
    expect(msg!.text).toBe('(non-text message)')
  })

  it('prefers unsupported_item.text over title, labels non-text quote types', () => {
    const raw: RawUpdate[] = [{
      from_user_id: 'u',
      create_time_ms: 1000,
      message_type: 1,
      message_state: 2,
      item_list: [
        {
          type: 1,
          ref_msg: {
            title: '[图片-截断标题]',
            message_item: { type: 2, unsupported_item: { text: '[图片]' } },
          },
        },
        { type: 1, text_item: { text: 'what is this' } },
      ],
    }]
    const [msg] = parseUpdates(raw, { accountId: 'A', resolveUserName: () => undefined })
    expect(msg!.quote).toEqual({ type: 'image', text: '[图片]' })
  })

  it('falls back to title when no message_item text or unsupported_item', () => {
    const raw: RawUpdate[] = [{
      from_user_id: 'u',
      create_time_ms: 1000,
      message_type: 1,
      message_state: 2,
      item_list: [
        { type: 1, ref_msg: { title: '短摘要…' } },
        { type: 1, text_item: { text: 'reply' } },
      ],
    }]
    const [msg] = parseUpdates(raw, { accountId: 'A', resolveUserName: () => undefined })
    expect(msg!.quote).toEqual({ type: 'unknown', text: '短摘要…' })
  })

  it('does not set quote for a degenerate ref_msg with no type and no text', () => {
    const raw: RawUpdate[] = [{
      from_user_id: 'u',
      create_time_ms: 1000,
      message_type: 1,
      message_state: 2,
      item_list: [
        { type: 1, ref_msg: {} },
        { type: 1, text_item: { text: 'hello' } },
      ],
    }]
    const [msg] = parseUpdates(raw, { accountId: 'A', resolveUserName: () => undefined })
    expect(msg!.quote).toBeUndefined()
  })

  it('falls back userName=undefined when resolver returns undefined', () => {
    const raw: RawUpdate[] = [{
      from_user_id: 'u42',
      create_time_ms: 1000,
      message_type: 1,
      message_state: 2,
      item_list: [{ type: 1, text_item: { text: 'x' } }],
    }]
    const [msg] = parseUpdates(raw, { accountId: 'A', resolveUserName: () => undefined })
    expect(msg!.userName).toBeUndefined()
  })

  it('skips bot messages (message_type !== 1)', () => {
    const raw: RawUpdate[] = [{
      from_user_id: 'bot',
      create_time_ms: 1000,
      message_type: 2,
      message_state: 2,
      item_list: [{ type: 1, text_item: { text: 'bot reply' } }],
    }]
    const result = parseUpdates(raw, { accountId: 'A', resolveUserName: () => undefined })
    expect(result).toHaveLength(0)
  })

  it('skips messages still generating (message_state !== 2)', () => {
    const raw: RawUpdate[] = [{
      from_user_id: 'u',
      create_time_ms: 1000,
      message_type: 1,
      message_state: 1,
      item_list: [{ type: 1, text_item: { text: 'partial' } }],
    }]
    const result = parseUpdates(raw, { accountId: 'A', resolveUserName: () => undefined })
    expect(result).toHaveLength(0)
  })

  it('joins multiple text items', () => {
    const raw: RawUpdate[] = [{
      from_user_id: 'u',
      create_time_ms: 1000,
      message_type: 1,
      message_state: 2,
      item_list: [
        { type: 1, text_item: { text: 'line1' } },
        { type: 1, text_item: { text: 'line2' } },
      ],
    }]
    const [msg] = parseUpdates(raw, { accountId: 'A', resolveUserName: () => undefined })
    expect(msg!.text).toBe('line1\nline2')
  })

  it('passes through context_token from raw update so daemon can capture it', () => {
    const raw: RawUpdate[] = [{
      from_user_id: 'u',
      create_time_ms: 1000,
      message_type: 1,
      message_state: 2,
      context_token: 'ctx-abc-123',
      item_list: [{ type: 1, text_item: { text: 'hi' } }],
    }]
    const [msg] = parseUpdates(raw, { accountId: 'A', resolveUserName: () => undefined })
    expect(msg!.contextToken).toBe('ctx-abc-123')
  })

  it('omits contextToken when raw update has no context_token', () => {
    const raw: RawUpdate[] = [{
      from_user_id: 'u',
      create_time_ms: 1000,
      message_type: 1,
      message_state: 2,
      item_list: [{ type: 1, text_item: { text: 'hi' } }],
    }]
    const [msg] = parseUpdates(raw, { accountId: 'A', resolveUserName: () => undefined })
    expect(msg!.contextToken).toBeUndefined()
  })
})

describe('startLongPollLoops', () => {
  const baseAcct: Account = {
    id: 'A1', botId: 'b', userId: 'ubot', baseUrl: 'https://x', token: 'T', syncBuf: '',
  }

  it('calls onInbound for each parsed message then stops cleanly', async () => {
    const updates: RawUpdate[] = [
      {
        from_user_id: 'u1', create_time_ms: 1000, message_type: 1, message_state: 2,
        item_list: [{ type: 1, text_item: { text: 'a' } }],
      },
      {
        from_user_id: 'u1', create_time_ms: 2000, message_type: 1, message_state: 2,
        item_list: [{ type: 1, text_item: { text: 'b' } }],
      },
    ]
    const getUpdates = vi.fn()
      .mockResolvedValueOnce({ updates, sync_buf: 'buf2' })
      .mockImplementation(async () => { await new Promise(r => setTimeout(r, 50)); return { updates: [], sync_buf: 'buf2' } })

    const seen: string[] = []
    const onInbound = async (m: import('../domain/prompt-format').InboundMsg) => {
      seen.push(m.text)
    }

    const handle = startLongPollLoops({
      accounts: [baseAcct],
      onInbound,
      ilink: { getUpdates },
      parse: (us, deps) => parseUpdates(us, deps),
      resolveUserName: () => undefined,
    })
    await waitFor(() => seen.length >= 2)
    expect(seen).toEqual(['a', 'b'])
    expect(getUpdates).toHaveBeenCalledWith('A1', 'https://x', 'T', '', expect.any(AbortSignal))
    // second call uses updated syncBuf from first response (4th positional arg)
    if (getUpdates.mock.calls.length >= 2) {
      expect(getUpdates.mock.calls[1]![3]).toBe('buf2')
    }
    await handle.stop()
  })

  it('stop() returns within the grace even if a loop is wedged (Bun fetch-abort latency / bad network)', async () => {
    // Regression (2026-08-27:部分自愈重启仍 stop timeout 5s —— Bun 的
    // fetch-abort 传播在网络坏态下可 >5s)。stop() 不该被无界拖住:abort
    // 后有界宽限,到点返回,进程退出会销毁 socket。
    const getUpdates = vi.fn(() => new Promise<{ updates: RawUpdate[]; sync_buf: string }>(() => {
      // never resolves — models a fetch whose abort doesn't propagate promptly
    }))
    const handle = startLongPollLoops({
      accounts: [baseAcct],
      onInbound: async () => {},
      ilink: { getUpdates },
      parse: () => [],
      resolveUserName: () => undefined,
      stopGraceMs: 30,   // tiny grace for the test
    })
    await waitFor(() => getUpdates.mock.calls.length >= 1)
    const t0 = Date.now()
    await handle.stop()                       // must not hang on the wedged loop
    expect(Date.now() - t0).toBeLessThan(500) // returned via grace, not blocked forever
  })

  it('stop() aborts an in-flight long-poll at once — does not wait its 25-30s timeout', async () => {
    // Regression (2026-08-27 日志:每次自愈重启 "stop timeout (5000ms)"):
    // the long-poll fetch got no abort signal, so stop() blocked on it until
    // the poll's OWN timeout, blowing the lifecycle's 5s budget. Now the loop
    // threads its abort signal into getUpdates; a stop() aborts the in-flight
    // poll immediately.
    let sawSignal: AbortSignal | undefined
    const getUpdates = vi.fn((_id: string, _url: string, _tok: string, _buf: string, signal?: AbortSignal) =>
      new Promise<{ updates: RawUpdate[]; sync_buf: string; timed_out?: boolean }>((resolve) => {
        sawSignal = signal
        // model a 30s long-poll that only returns when aborted (or never)
        if (signal) signal.addEventListener('abort', () => resolve({ updates: [], sync_buf: '', timed_out: true }), { once: true })
      }))
    const handle = startLongPollLoops({
      accounts: [baseAcct],
      onInbound: async () => {},
      ilink: { getUpdates },
      parse: () => [],
      resolveUserName: () => undefined,
    })
    await waitFor(() => getUpdates.mock.calls.length >= 1)
    expect(sawSignal).toBeInstanceOf(AbortSignal)
    const t0 = Date.now()
    await handle.stop()
    expect(Date.now() - t0).toBeLessThan(1000)   // fast — not the 25-30s poll timeout
  })

  it('calls onPollCycle after a successful getUpdates (daemon-health heartbeat hook)', async () => {
    // The poll loop is the daemon's "am I actually serving" signal. Each
    // successful long-poll round-trip fires onPollCycle so main.ts can stamp
    // the heartbeat the instance lock reads — a daemon whose poll loop stalls
    // (or never starts) lets the heartbeat go stale and becomes stealable.
    // Resolve the first round-trip, then yield via a real timer on subsequent
    // calls. A bare mockResolvedValue would resolve instantly every iteration,
    // starving the macrotask queue (the loop never awaits anything real) so
    // the 30ms timer below — and handle.stop() — could never fire → hang.
    const getUpdates = vi.fn()
      .mockResolvedValueOnce({ updates: [], sync_buf: '' })
      .mockImplementation(async () => { await new Promise(r => setTimeout(r, 50)); return { updates: [], sync_buf: '' } })
    const onPollCycle = vi.fn()
    const handle = startLongPollLoops({
      accounts: [baseAcct],
      onInbound: async () => {},
      ilink: { getUpdates },
      parse: (us, deps) => parseUpdates(us, deps),
      resolveUserName: () => undefined,
      onPollCycle,
    })
    await waitFor(() => onPollCycle.mock.calls.length > 0)
    await handle.stop()
    expect(onPollCycle).toHaveBeenCalled()
  })

  it('stamps onPollCycle after EACH inbound message (so a slow batch does not starve the heartbeat)', async () => {
    // A batch of slow turns runs inline in the loop; without a per-message
    // stamp the heartbeat would only refresh once the whole batch drains,
    // long enough for the instance lock to look stale and be stolen.
    const updates: RawUpdate[] = [
      { from_user_id: 'u1', create_time_ms: 1000, message_type: 1, message_state: 2, item_list: [{ type: 1, text_item: { text: 'a' } }] },
      { from_user_id: 'u1', create_time_ms: 2000, message_type: 1, message_state: 2, item_list: [{ type: 1, text_item: { text: 'b' } }] },
    ]
    const getUpdates = vi.fn()
      .mockResolvedValueOnce({ updates, sync_buf: 'b1' })
      .mockImplementation(async () => { await new Promise(r => setTimeout(r, 50)); return { updates: [], sync_buf: 'b1' } })
    const onPollCycle = vi.fn()
    let inbound = 0
    const handle = startLongPollLoops({
      accounts: [baseAcct],
      onInbound: async () => { inbound++; await new Promise(r => setTimeout(r, 5)) },
      ilink: { getUpdates },
      parse: (us, deps) => parseUpdates(us, deps),
      resolveUserName: () => undefined,
      onPollCycle,
    })
    await waitFor(() => inbound >= 2)
    await handle.stop()
    expect(inbound).toBe(2)
    // ≥1 per-message stamp + the per-round-trip stamp → strictly more than the
    // single round-trip count. At minimum once per delivered message.
    expect(onPollCycle.mock.calls.length).toBeGreaterThanOrEqual(2)
  })

  it('swallows getUpdates errors and retries', async () => {
    const getUpdates = vi.fn()
      .mockRejectedValueOnce(new Error('transient'))
      .mockResolvedValue({ updates: [], sync_buf: '' })
    const onInbound = vi.fn()

    const handle = startLongPollLoops({
      accounts: [baseAcct],
      onInbound,
      ilink: { getUpdates },
      parse: () => [],
      resolveUserName: () => undefined,
      log: () => {},
    })
    await waitFor(() => getUpdates.mock.calls.length > 0)
    expect(getUpdates).toHaveBeenCalled()
    expect(onInbound).not.toHaveBeenCalled()  // no updates
    await handle.stop()
  })

  it('persists the advanced syncBuf via onSyncBuf after a batch', async () => {
    const updates: RawUpdate[] = [
      {
        from_user_id: 'u1', create_time_ms: 1000, message_type: 1, message_state: 2,
        item_list: [{ type: 1, text_item: { text: 'a' } }],
      },
    ]
    const getUpdates = vi.fn()
      .mockResolvedValueOnce({ updates, sync_buf: 'buf2' })
      .mockImplementation(async () => { await new Promise(r => setTimeout(r, 50)); return { updates: [], sync_buf: 'buf2' } })

    const persisted: Array<[string, string]> = []
    const handle = startLongPollLoops({
      accounts: [baseAcct],
      onInbound: async () => {},
      ilink: { getUpdates },
      parse: (us, deps) => parseUpdates(us, deps),
      resolveUserName: () => undefined,
      onSyncBuf: (id, buf) => { persisted.push([id, buf]) },
    })
    await waitFor(() => persisted.some(p => p[0] === 'A1' && p[1] === 'buf2'))
    expect(persisted).toContainEqual(['A1', 'buf2'])
    await handle.stop()
  })

  it('persists syncBuf only after the batch is fully processed (crash-safe ordering)', async () => {
    const updates: RawUpdate[] = [
      {
        from_user_id: 'u1', create_time_ms: 1000, message_type: 1, message_state: 2,
        item_list: [{ type: 1, text_item: { text: 'a' } }],
      },
    ]
    const getUpdates = vi.fn()
      .mockResolvedValueOnce({ updates, sync_buf: 'buf2' })
      .mockImplementation(async () => { await new Promise(r => setTimeout(r, 50)); return { updates: [], sync_buf: 'buf2' } })

    const order: string[] = []
    const handle = startLongPollLoops({
      accounts: [baseAcct],
      onInbound: async () => { order.push('inbound') },
      ilink: { getUpdates },
      parse: (us, deps) => parseUpdates(us, deps),
      resolveUserName: () => undefined,
      onSyncBuf: () => { order.push('persist') },
    })
    await waitFor(() => order.length > 0)
    expect(order[0]).toBe('inbound')
    expect(order.indexOf('persist')).toBeGreaterThan(order.indexOf('inbound'))
    await handle.stop()
  })

  it('does not re-persist an unchanged syncBuf on idle polls', async () => {
    const getUpdates = vi.fn()
      .mockResolvedValueOnce({ updates: [], sync_buf: 'buf2' })
      .mockImplementation(async () => { await new Promise(r => setTimeout(r, 10)); return { updates: [], sync_buf: 'buf2' } })

    const persisted: string[] = []
    const handle = startLongPollLoops({
      accounts: [baseAcct],
      onInbound: async () => {},
      ilink: { getUpdates },
      parse: () => [],
      resolveUserName: () => undefined,
      onSyncBuf: (_id, buf) => { persisted.push(buf) },
    })
    await waitFor(() => persisted.length > 0)
    expect(persisted).toEqual(['buf2'])  // only the first change, not every idle poll
    await handle.stop()
  })

  it('失败时按退避重试,并把成败上报给健康机', async () => {
    const delays: number[] = []
    const events: string[] = []
    let calls = 0

    const handle = startLongPollLoops({
      accounts: [baseAcct],
      onInbound: async () => {},
      parse: () => [],
      // 前 4 次失败,第 5 次成功;第 6 次起阻塞一个有界的真实宏任务,
      // 避免成功分支零延迟地无限重入(同样会把 event loop 饿死 —— 见下面
      // sleepFn 处的注释),同时又不像 `new Promise(() => {})` 那样永久
      // 挂起,否则下面的 handle.stop() 会永远等不到这一轮 runLoop 落地。
      ilink: {
        getUpdates: async () => {
          calls += 1
          if (calls <= 4) throw new Error('unknown certificate verification error')
          if (calls === 5) return { sync_buf: 'x', updates: [] }
          await new Promise(r => setTimeout(r, 200))
          return { sync_buf: 'x', updates: [] }
        },
      },
      // sleepFn 必须让出一个真实宏任务 —— 否则 getUpdates 立即 reject +
      // sleepFn 立即 resolve 会让循环同步空转,handle.stop() 和外层的
      // setTimeout 永远排不上队,测试挂死(下面 313-321 行那条注释同款坑)。
      sleepFn: async (ms: number) => {
        delays.push(ms)
        await new Promise(r => setTimeout(r, 0))
      },
      health: {
        recordFailure: () => { events.push('fail') },
        recordSuccess: () => { events.push('ok') },
      },
    } as never)

    // 外部创建的 AbortController 对 startLongPollLoops 的内部循环不起作用
    // (addAccount 内部自己 new 了一个),所以只能等这 5 轮自己跑完再 stop()。
    // 等的是「第 5 个事件到了」这个条件,不是一个写死的时长 —— 后者在慢的
    // CI runner 上只跑完 4 轮就断言,红得像产品问题(见 waitFor 的注释)。
    await waitFor(() => events.length >= 5)
    await handle.stop()

    // 2,4,8,16(抖动关掉时) —— 关键是递增且不再是固定 2 秒
    expect(delays).toHaveLength(4)
    expect(delays[0]).toBeLessThan(delays[3]!)
    expect(events).toEqual(['fail', 'fail', 'fail', 'fail', 'ok'])
  })

  it('stops cleanly when stop() is called mid-loop', async () => {
    const getUpdates = vi.fn().mockImplementation(async () =>
      new Promise(r => setTimeout(() => r({ updates: [], sync_buf: '' }), 20)),
    )
    const handle = startLongPollLoops({
      accounts: [baseAcct],
      onInbound: async () => {},
      ilink: { getUpdates },
      parse: () => [],
      resolveUserName: () => undefined,
    })
    await new Promise(r => setTimeout(r, 10))
    const start = Date.now()
    await handle.stop()
    expect(Date.now() - start).toBeLessThan(1000)  // resolves promptly
  })
})

describe('startLongPollLoops — zombie long-poll detection (timed_out rounds)', () => {
  const baseAcct: Account = {
    id: 'A1', botId: 'b', userId: 'ubot', baseUrl: 'https://x', token: 'T', syncBuf: '',
  }
  const timedOutRound = { updates: [], sync_buf: '', timed_out: true }

  it('a timed_out round stamps neither recordHeartbeat nor health.recordSuccess', async () => {
    const getUpdates = vi.fn()
      .mockResolvedValueOnce(timedOutRound)
      .mockImplementation(async () => { await new Promise(r => setTimeout(r, 50)); return timedOutRound })
    const recordHeartbeat = vi.fn()
    const events: string[] = []
    const handle = startLongPollLoops({
      accounts: [baseAcct],
      onInbound: async () => {},
      ilink: { getUpdates },
      parse: () => [],
      resolveUserName: () => undefined,
      recordHeartbeat,
      health: {
        recordFailure: () => { events.push('fail') },
        recordSuccess: () => { events.push('ok') },
      },
    } as never)
    await waitFor(() => getUpdates.mock.calls.length >= 2)
    await handle.stop()
    expect(recordHeartbeat).not.toHaveBeenCalled()
    expect(events).not.toContain('ok')
  })

  it(`${ZOMBIE_TIMEOUT_STREAK} consecutive timed_out rounds → health failure + loud POLL log`, async () => {
    let calls = 0
    const getUpdates = vi.fn().mockImplementation(async () => {
      calls++
      if (calls > 1) await new Promise(r => setTimeout(r, 0))
      return timedOutRound
    })
    const lines: string[] = []
    const events: string[] = []
    const handle = startLongPollLoops({
      accounts: [baseAcct],
      onInbound: async () => {},
      ilink: { getUpdates },
      parse: () => [],
      resolveUserName: () => undefined,
      log: (_tag: string, line: string) => { lines.push(line) },
      health: {
        recordFailure: () => { events.push('fail') },
        recordSuccess: () => { events.push('ok') },
      },
    } as never)
    await waitFor(() => events.includes('fail'))
    await handle.stop()
    expect(events).toContain('fail')
    expect(events).not.toContain('ok')
    expect(lines.some(l => l.includes('long-poll') && l.includes('timeout'))).toBe(true)
  })

  it('one answered round resets the streak and stamps the heartbeat again', async () => {
    let calls = 0
    const getUpdates = vi.fn().mockImplementation(async () => {
      calls++
      if (calls > 1) await new Promise(r => setTimeout(r, 0))
      // 3 timed-out rounds (below threshold), then real (answered) rounds
      return calls <= 3 ? timedOutRound : { updates: [], sync_buf: '' }
    })
    const recordHeartbeat = vi.fn()
    const events: string[] = []
    const handle = startLongPollLoops({
      accounts: [baseAcct],
      onInbound: async () => {},
      ilink: { getUpdates },
      parse: () => [],
      resolveUserName: () => undefined,
      recordHeartbeat,
      health: {
        recordFailure: () => { events.push('fail') },
        recordSuccess: () => { events.push('ok') },
      },
    } as never)
    await waitFor(() => recordHeartbeat.mock.calls.length > 0)
    await handle.stop()
    expect(events).not.toContain('fail')     // streak never reached threshold
    expect(events).toContain('ok')
  })

  it('logs delivered inbound chats at arrival (evidence independent of the pipeline)', async () => {
    const updates: RawUpdate[] = [
      { from_user_id: 'stranger1', create_time_ms: 1000, message_type: 1, message_state: 2, item_list: [{ type: 1, text_item: { text: 'hi' } }] },
    ]
    const getUpdates = vi.fn()
      .mockResolvedValueOnce({ updates, sync_buf: 'b2' })
      .mockImplementation(async () => { await new Promise(r => setTimeout(r, 50)); return { updates: [], sync_buf: 'b2' } })
    const lines: string[] = []
    const handle = startLongPollLoops({
      accounts: [baseAcct],
      onInbound: async () => {},
      ilink: { getUpdates },
      parse: (us, deps) => parseUpdates(us, deps),
      resolveUserName: () => undefined,
      log: (_tag: string, line: string) => { lines.push(line) },
    })
    await waitFor(() => lines.some(l => l.includes('stranger1')))
    await handle.stop()
    expect(lines.some(l => l.includes('inbound') && l.includes('stranger1'))).toBe(true)
  })
})

describe('startLongPollLoops — recordHeartbeat', () => {
  const baseAcct: Account = {
    id: 'A1', botId: 'b', userId: 'ubot', baseUrl: 'https://x', token: 'T', syncBuf: '',
  }

  it('calls recordHeartbeat(account.id, <iso>) on a successful getUpdates', async () => {
    const getUpdates = vi.fn()
      .mockResolvedValueOnce({ updates: [], sync_buf: 'buf1' })
      // Second call blocks so the loop doesn't race past our assertion.
      .mockImplementation(async () => new Promise(r => setTimeout(() => r({ updates: [] }), 200)))

    const recordHeartbeat = vi.fn()
    const handle = startLongPollLoops({
      accounts: [baseAcct],
      onInbound: async () => {},
      ilink: { getUpdates },
      parse: () => [],
      recordHeartbeat,
    })
    // Wait for first poll to complete
    await waitFor(() => recordHeartbeat.mock.calls.length > 0)
    await handle.stop()

    expect(recordHeartbeat).toHaveBeenCalledWith('A1', expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/))
  })

  it('calls clearExpired(account.id) on a successful poll (self-heal) but not on expired', async () => {
    const okUpdates = vi.fn()
      .mockResolvedValueOnce({ updates: [], sync_buf: 'buf1' })
      .mockImplementation(async () => new Promise(r => setTimeout(() => r({ updates: [] }), 200)))
    const clearedOk = vi.fn()
    const h1 = startLongPollLoops({
      accounts: [baseAcct], onInbound: async () => {}, ilink: { getUpdates: okUpdates }, parse: () => [], clearExpired: clearedOk,
    })
    await waitFor(() => clearedOk.mock.calls.length > 0)
    await h1.stop()
    expect(clearedOk).toHaveBeenCalledWith('A1')

    const expiredUpdates = vi.fn().mockResolvedValue({ expired: true })
    const clearedExpired = vi.fn()
    const h2 = startLongPollLoops({
      accounts: [baseAcct], onInbound: async () => {}, ilink: { getUpdates: expiredUpdates }, parse: () => [], clearExpired: clearedExpired,
    })
    await h2.stop()
    // Fixed wait on purpose: this asserts something did NOT happen, and
    // there is no condition to poll for an absence — you give it a window
    // and check the window stayed empty.
    await new Promise(r => setTimeout(r, 20))
    expect(clearedExpired).not.toHaveBeenCalled()
  })

  it('does NOT call recordHeartbeat when getUpdates returns expired=true', async () => {
    const getUpdates = vi.fn().mockResolvedValue({ expired: true })
    const recordHeartbeat = vi.fn()
    const handle = startLongPollLoops({
      accounts: [baseAcct],
      onInbound: async () => {},
      ilink: { getUpdates },
      parse: () => [],
      recordHeartbeat,
    })
    // Let the loop run until it self-terminates on expired
    await handle.stop()
    // Give extra tick for the loop's finally to flush
    // Fixed wait on purpose: this asserts something did NOT happen, and
    // there is no condition to poll for an absence — you give it a window
    // and check the window stayed empty.
    await new Promise(r => setTimeout(r, 20))

    expect(recordHeartbeat).not.toHaveBeenCalled()
  })

  it('does NOT call recordHeartbeat when getUpdates throws', async () => {
    // First call throws immediately, then blocks so loop is stuck in backoff/retry.
    // We stop() before the retry resolves and verify no heartbeat was recorded.
    const getUpdates = vi.fn()
      .mockRejectedValueOnce(new Error('network error'))
      .mockImplementation(async () => new Promise(() => {}))  // blocks forever

    const recordHeartbeat = vi.fn()
    const handle = startLongPollLoops({
      accounts: [baseAcct],
      onInbound: async () => {},
      ilink: { getUpdates },
      parse: () => [],
      log: () => {},
      recordHeartbeat,
    })
    // Give enough time for the error path to run but not the 2s retry delay.
    // Fixed wait on purpose: this asserts something did NOT happen, and
    // there is no condition to poll for an absence — you give it a window
    // and check the window stayed empty.
    await new Promise(r => setTimeout(r, 30))
    await handle.stop()

    expect(recordHeartbeat).not.toHaveBeenCalled()
  })
})

// 快车道(2026-10-26):一轮卡在等主人拍板时,主人在同一个微信对话里回的「y」要当场放开它;快车道只消费回答、
// 从不内联跑一轮(没消费的照普通消息排队);普通消息照旧一条接一条、按到达顺序;游标照旧在处理完之后才落盘。
describe('startLongPollLoops — fastLane (permission answers while a turn awaits approval)', () => {
  const acct: Account = { id: 'A1', botId: 'b', userId: 'ubot', baseUrl: 'https://x', token: 'T', syncBuf: 'buf0' }
  const text = (from: string, t: string, at = 1000): RawUpdate => ({ from_user_id: from, create_time_ms: at, message_type: 1, message_state: 2, item_list: [{ type: 1, text_item: { text: t } }] })
  /** 每次 getUpdates 按顺序给一批;给完以后空轮询(10ms 一次)。 */
  const batches = (list: Array<{ updates: RawUpdate[]; sync_buf: string }>) => {
    let i = 0
    return vi.fn(async (_a: string, _b: string, _t: string, sb: string, signal?: AbortSignal) => {
      if (i < list.length) return list[i++]!
      await new Promise<void>(r => { const t = setTimeout(r, 10); signal?.addEventListener('abort', () => { clearTimeout(t); r() }, { once: true }) })
      return { updates: [], sync_buf: sb }
    })
  }
  /** 一张待批卡:fastLane 只在它还开着时消费「y」(和 daemon/permission-answer.ts 一样:没消费 ⇒ false)。 */
  const pendingCard = () => {
    let answer!: (v: string) => void
    const answered = new Promise<string>(r => { answer = r })
    let open = true
    return {
      answered,
      resolveElsewhere: () => { open = false; answer('desktop') },
      fastLane: (m: { text: string }) => { if (m.text !== 'y' || !open) return false; open = false; answer('allow'); return true },
    }
  }

  it('a "y" that arrives while a turn is blocked waiting for it is consumed at once, unblocks the turn, and never enters the pipeline', async () => {
    const card = pendingCard()
    const events: string[] = []
    const getUpdates = batches([
      { updates: [text('owner', '删掉 build')], sync_buf: 'buf1' },
      { updates: [text('owner', 'y', 2000)], sync_buf: 'buf2' },
    ])
    const handle = startLongPollLoops({
      accounts: [acct], ilink: { getUpdates }, parse: (us, d) => parseUpdates(us, d), resolveUserName: () => undefined,
      fastLane: card.fastLane,
      onInbound: async (m) => {
        events.push(`pipeline ${m.text}`)
        events.push(`turn got ${await card.answered}`)   // 这一轮在等主人拍板
      },
    })
    await waitFor(() => events.includes('turn got allow'))
    await new Promise(r => setTimeout(r, 30))
    expect(events).toEqual(['pipeline 删掉 build', 'turn got allow'])   // 「y」没进流水线
    await handle.stop()
  })

  it('stale pending (resolved elsewhere between arrival and handling): the "y" is NOT run in the fast lane — it queues behind T1 in arrival order', async () => {
    const card = pendingCard()
    const seen: string[] = []
    let releaseT1!: () => void
    const t1 = new Promise<void>(r => { releaseT1 = r })
    const getUpdates = batches([
      { updates: [text('owner', 'T1')], sync_buf: 'b1' },
      { updates: [text('owner', 'y', 2000)], sync_buf: 'b2' },
    ])
    // 「y」到之前,桌面已经把这张卡拍掉了。
    card.resolveElsewhere()
    const handle = startLongPollLoops({
      accounts: [acct], ilink: { getUpdates }, parse: (us, d) => parseUpdates(us, d), resolveUserName: () => undefined,
      fastLane: card.fastLane,
      onInbound: async (m) => { seen.push(`start ${m.text}`); if (m.text === 'T1') await t1; seen.push(`end ${m.text}`) },
    })
    await waitFor(() => getUpdates.mock.calls.length >= 3)
    await new Promise(r => setTimeout(r, 30))
    expect(seen).toEqual(['start T1'])   // 「y」没在快车道里内联跑,排在 T1 后面
    releaseT1()
    await waitFor(() => seen.includes('end y'))
    expect(seen).toEqual(['start T1', 'end T1', 'start y', 'end y'])
    await handle.stop()
  })

  it('normal messages stay strictly ordered behind the running turn; only consumed answers jump ahead', async () => {
    let release!: () => void
    const gate = new Promise<void>(r => { release = r })
    const seen: string[] = []
    const consumed: string[] = []
    const getUpdates = batches([
      { updates: [text('c1', 'first')], sync_buf: 'b1' },
      { updates: [text('c1', 'second'), text('c2', 'other')], sync_buf: 'b2' },
      { updates: [text('c1', 'y')], sync_buf: 'b3' },
    ])
    const handle = startLongPollLoops({
      accounts: [acct], ilink: { getUpdates }, parse: (us, d) => parseUpdates(us, d), resolveUserName: () => undefined,
      fastLane: (m) => { if (m.text !== 'y') return false; consumed.push('y'); return true },
      onInbound: async (m) => { seen.push(`start ${m.text}`); if (m.text === 'first') await gate; seen.push(`end ${m.text}`) },
    })
    await waitFor(() => consumed.length === 1)
    expect(seen).toEqual(['start first'])   // second / other 排在 first 后面,没开始
    release()
    await waitFor(() => seen.includes('end other'))
    expect(seen).toEqual(['start first', 'end first', 'start second', 'end second', 'start other', 'end other'])
    await handle.stop()
  })

  it('a batch cursor is persisted only after every normal message up to it has been handled', async () => {
    let release!: () => void
    const gate = new Promise<void>(r => { release = r })
    const order: string[] = []
    const getUpdates = batches([
      { updates: [text('c1', 'slow')], sync_buf: 'b1' },
      { updates: [text('c1', 'y')], sync_buf: 'b2' },
      { updates: [text('c1', 'next')], sync_buf: 'b3' },
    ])
    const handle = startLongPollLoops({
      accounts: [acct], ilink: { getUpdates }, parse: (us, d) => parseUpdates(us, d), resolveUserName: () => undefined,
      fastLane: (m) => { if (m.text !== 'y') return false; order.push('consumed y'); return true },
      onInbound: async (m) => { if (m.text === 'slow') await gate; order.push(`handled ${m.text}`) },
      onSyncBuf: (_id, buf) => { order.push(`persist ${buf}`) },
    })
    await waitFor(() => order.includes('consumed y') && getUpdates.mock.calls.length >= 4)
    expect(order).toEqual(['consumed y'])   // 「slow」还没处理完 ⇒ 一个游标都不落盘(崩溃了 slow / y / next 都重放)
    release()
    await waitFor(() => order.includes('persist b3'))
    expect(order).toEqual(['consumed y', 'handled slow', 'persist b1', 'persist b2', 'handled next', 'persist b3'])
    await handle.stop()
  })

  it('the loop keeps polling (and stamping the heartbeat) while a turn runs; read-ahead is bounded', async () => {
    let release!: () => void
    const gate = new Promise<void>(r => { release = r })
    let cycles = 0
    const flood = Array.from({ length: 60 }, (_, i) => ({ updates: [text('c1', `m${i}`)], sync_buf: `b${i + 1}` }))
    const getUpdates = batches(flood)
    const handled: string[] = []
    const handle = startLongPollLoops({
      accounts: [acct], ilink: { getUpdates }, parse: (us, d) => parseUpdates(us, d), resolveUserName: () => undefined,
      fastLane: () => false,
      onPollCycle: () => { cycles++ },
      onInbound: async (m) => { if (m.text === 'm0') await gate; handled.push(m.text) },
    })
    await waitFor(() => getUpdates.mock.calls.length >= 50)
    await new Promise(r => setTimeout(r, 50))
    // 第一条卡着:loop 照样在拉、在盖心跳,但最多攒 READ_AHEAD_MAX 条就停下等。
    expect(getUpdates.mock.calls.length).toBe(50)
    expect(cycles).toBeGreaterThanOrEqual(50)
    expect(handled).toEqual([])
    release()
    await waitFor(() => handled.length === 60)
    expect(handled).toEqual(flood.map((_, i) => `m${i}`))
    await handle.stop()
  })

  it('stop(): waits for the running turn, skips not-yet-started messages and never persists past them', async () => {
    let release!: () => void
    const gate = new Promise<void>(r => { release = r })
    const handled: string[] = []
    const persisted: string[] = []
    const getUpdates = batches([
      { updates: [text('c1', 'running')], sync_buf: 'b1' },
      { updates: [text('c1', 'waiting')], sync_buf: 'b2' },
    ])
    const handle = startLongPollLoops({
      accounts: [acct], ilink: { getUpdates }, parse: (us, d) => parseUpdates(us, d), resolveUserName: () => undefined,
      fastLane: () => false, stopGraceMs: 5_000,
      onInbound: async (m) => { if (m.text === 'running') await gate; handled.push(m.text) },
      onSyncBuf: (_id, buf) => { persisted.push(buf) },
    })
    await waitFor(() => getUpdates.mock.calls.length >= 3)
    const stopped = handle.stop()
    setTimeout(release, 20)
    await stopped
    expect(handled).toEqual(['running'])
    expect(persisted).toEqual(['b1'])   // running 那一批落盘;waiting 没处理 ⇒ 游标停在它之前,重启后重放
  })

  it('stopAccountAndWait(): resolves only after the running message settles; queued ones and answers after abort are skipped', async () => {
    let release!: () => void
    const gate = new Promise<void>(r => { release = r })
    const handled: string[] = []
    const consumed: string[] = []
    const persisted: string[] = []
    const getUpdates = batches([
      { updates: [text('c1', 'running')], sync_buf: 'b1' },
      { updates: [text('c1', 'queued')], sync_buf: 'b2' },
    ])
    const handle = startLongPollLoops({
      accounts: [acct], ilink: { getUpdates }, parse: (us, d) => parseUpdates(us, d), resolveUserName: () => undefined,
      fastLane: (m) => { consumed.push(m.text); return false },
      onInbound: async (m) => { if (m.text === 'running') await gate; handled.push(m.text) },
      onSyncBuf: (_id, buf) => { persisted.push(buf) },
    })
    await waitFor(() => getUpdates.mock.calls.length >= 3)
    let settled = false
    const waiting = handle.stopAccountAndWait('A1').then(() => { settled = true })
    await new Promise(r => setTimeout(r, 30))
    expect(settled).toBe(false)   // 还在等跑着的那一条
    release()
    await waiting
    expect(handled).toEqual(['running'])
    expect(persisted).toEqual(['b1'])
    expect(handle.running()).toEqual([])
  })

  it('getUpdates failures back off exponentially in fast-lane mode too, then delivery resumes', async () => {
    const delays: number[] = []
    const handled: string[] = []
    let calls = 0
    const handle = startLongPollLoops({
      accounts: [acct], parse: (us, d) => parseUpdates(us, d), resolveUserName: () => undefined,
      fastLane: () => false,
      ilink: {
        getUpdates: async () => {
          calls += 1
          if (calls <= 4) throw new Error('unknown certificate verification error')
          if (calls === 5) return { sync_buf: 'x', updates: [text('c1', 'after')] }
          await new Promise(r => setTimeout(r, 200))
          return { sync_buf: 'x', updates: [] }
        },
      },
      sleepFn: async (ms: number) => { delays.push(ms); await new Promise(r => setTimeout(r, 0)) },
      onInbound: async (m) => { handled.push(m.text) },
    })
    await waitFor(() => handled.length === 1)
    await handle.stop()
    expect(delays).toHaveLength(4)
    expect(delays[0]).toBeLessThan(delays[3]!)
    expect(handled).toEqual(['after'])
  })

  it('a throwing fastLane handler counts as not consumed: the message goes to the normal queue', async () => {
    const seen: string[] = []
    const getUpdates = batches([{ updates: [text('c1', 'hi')], sync_buf: 'b1' }])
    const handle = startLongPollLoops({
      accounts: [acct], ilink: { getUpdates }, parse: (us, d) => parseUpdates(us, d), resolveUserName: () => undefined,
      fastLane: () => { throw new Error('boom') },
      onInbound: async (m) => { seen.push(m.text) },
    })
    await waitFor(() => seen.length === 1)
    expect(seen).toEqual(['hi'])
    await handle.stop()
  })

  it('queues a message normally when the fast lane cannot deliver its reply', async () => {
    const seen: string[] = []
    const getUpdates = batches([{ updates: [text('c1', 'y 01'), text('c1', 'y 02'), text('c1', 'after')], sync_buf: 'b1' }])
    const handle = startLongPollLoops({
      accounts: [acct], ilink: { getUpdates }, parse: (us, d) => parseUpdates(us, d), resolveUserName: () => undefined,
      fastLane: msg => msg.text.startsWith('y ') ? Promise.resolve(msg.text === 'y 02') : false,
      onInbound: async msg => { seen.push(msg.text) },
    })
    try {
      await waitFor(() => seen.length === 2)
      expect(seen).toEqual(['y 01', 'after'])
    } finally { await handle.stop() }
  })

  it('settles a later approval immediately while feedback takes 90 seconds, then queues the failed message', async () => {
    vi.useFakeTimers()
    const seen: string[] = [], saved: string[] = []
    const card = pendingCard()
    const getUpdates = vi.fn(async (_id, _url, _token, cursor, signal?: AbortSignal) => {
      if (cursor !== 'b1') return { updates: [text('c1', 'y 01'), text('c1', 'y'), text('c1', 'after')], sync_buf: 'b1' }
      await new Promise<void>(resolve => signal?.addEventListener('abort', () => resolve(), { once: true }))
      return { updates: [], sync_buf: cursor }
    })
    const handle = startLongPollLoops({
      accounts: [acct], ilink: { getUpdates }, parse: parseUpdates,
      fastLane: msg => msg.text === 'y 01'
        ? new Promise<boolean>(resolve => setTimeout(() => resolve(false), 90_000))
        : card.fastLane(msg),
      onInbound: async msg => { seen.push(msg.text) },
      onSyncBuf: (_id, cursor) => { saved.push(cursor) },
    })
    const decision = vi.fn()
    void card.answered.then(decision)
    try {
      await vi.advanceTimersByTimeAsync(0)
      expect(decision).toHaveBeenCalledExactlyOnceWith('allow')
      expect(seen).toEqual([])
      expect(saved).toEqual([])
      await vi.advanceTimersByTimeAsync(90_000)
      expect(seen).toEqual(['y 01', 'after'])
      expect(saved).toEqual(['b1'])
    } finally {
      const stopped = handle.stop()
      await vi.advanceTimersByTimeAsync(92_000)
      await stopped
      vi.useRealTimers()
    }
  })
})

// 2026-10 变异测试第二轮:parseUpdates 的语音 / 文件 / 视频三类、消息 id、状态过滤在基线里一条都没跑到(NoCoverage),
// loop 的过期停、单账号停 / 加、快车道消费后盖心跳、失败日志折叠也没有测试在乎。
describe('parseUpdates — 语音 / 文件 / 视频与消息 id(变异测试第二轮)', () => {
  const one = (u: Partial<RawUpdate>) => parseUpdates([{ from_user_id: 'u1', message_type: 1, ...u }], { accountId: 'A', resolveUserName: () => undefined })
  const media = { encrypt_query_param: 'q', aes_key: 'k' }
  it('语音带转写 ⇒ 当文字([语音] 前缀),类型 voice,不带附件', () => {
    const [m] = one({ item_list: [{ type: 3, voice_item: { text: '明天见', media } }] })
    expect(m).toMatchObject({ text: '[语音] 明天见', msgType: 'voice' })
    expect(m!.attachments).toBeUndefined()
  })
  it('语音没转写、有媒体 ⇒ 语音附件', () => {
    const [m] = one({ item_list: [{ type: 3, voice_item: { media } }] })
    expect(m).toMatchObject({ text: '(non-text message)', msgType: 'voice', attachments: [{ kind: 'voice', path: '<pending-cdn-ref>', caption: JSON.stringify(media) }] })
  })
  it('语音什么都没有 ⇒ 不算语音,也没附件', () => {
    const [m] = one({ item_list: [{ type: 3, voice_item: {} }] })
    expect(m).toMatchObject({ msgType: 'unknown' })
    expect(m!.attachments).toBeUndefined()
  })
  it('文件:带媒体和文件名;只有文件名也收(媒体记成 {});没名字记 file.bin;两样都没有 ⇒ 跳过', () => {
    expect(one({ item_list: [{ type: 4, file_item: { media, file_name: 'a.pdf' } }] })[0]).toMatchObject({
      msgType: 'file', attachments: [{ kind: 'file', path: '<pending-cdn-ref>', caption: JSON.stringify({ media, file_name: 'a.pdf' }) }],
    })
    expect(one({ item_list: [{ type: 4, file_item: { file_name: 'b.txt' } }] })[0]!.attachments![0]!.caption).toBe(JSON.stringify({ media: {}, file_name: 'b.txt' }))
    expect(one({ item_list: [{ type: 4, file_item: { media } }] })[0]!.attachments![0]!.caption).toBe(JSON.stringify({ media, file_name: 'file.bin' }))
    const [skipped] = one({ item_list: [{ type: 4, file_item: {} }] })
    expect(skipped).toMatchObject({ msgType: 'unknown' })
    expect(skipped!.attachments).toBeUndefined()
  })
  it('视频 ⇒ 当文件附件、类型 video;没有媒体 ⇒ 跳过', () => {
    expect(one({ item_list: [{ type: 5, video_item: { media } }] })[0]).toMatchObject({
      msgType: 'video', attachments: [{ kind: 'file', path: '<pending-cdn-ref>', caption: JSON.stringify(media) }],
    })
    expect(one({ item_list: [{ type: 5, video_item: {} }] })[0]!.attachments).toBeUndefined()
  })
  it('图片只有 aeskey 也收;媒体和 aeskey 都没有 ⇒ 跳过', () => {
    expect(one({ item_list: [{ type: 2, image_item: { aeskey: 'x' } }] })[0]).toMatchObject({ msgType: 'image', attachments: [{ kind: 'image', caption: '{}' }] })
    expect(one({ item_list: [{ type: 2, image_item: {} }] })[0]!.attachments).toBeUndefined()
  })
  it('类型取第一样:先文字后图片 ⇒ text;先图片后文字 ⇒ image', () => {
    const t = { type: 1, text_item: { text: '看' } }, i = { type: 2, image_item: { media } }
    expect(one({ item_list: [t, i] })[0]!.msgType).toBe('text')
    expect(one({ item_list: [i, t] })[0]!.msgType).toBe('image')
    expect(one({ item_list: [{ type: 3, voice_item: { text: '嗯' } }, t] })[0]!.msgType).toBe('voice')
    expect(one({ item_list: [{ type: 4, file_item: { file_name: 'a' } }, t] })[0]!.msgType).toBe('file')
    expect(one({ item_list: [{ type: 5, video_item: { media } }, t] })[0]!.msgType).toBe('video')
  })
  it('引用的类型标签:voice / file / video', () => {
    for (const [type, label] of [[3, 'voice'], [4, 'file'], [5, 'video']] as const) {
      expect(one({ item_list: [{ type: 1, text_item: { text: '这个' }, ref_msg: { message_item: { type } } }] })[0]!.quote).toEqual({ type: label, text: '' })
    }
  })
  it('消息 id:message_id 优先;没有就取 item 上第一个 msg_id;都没有 ⇒ 不带', () => {
    expect(one({ message_id: 0, item_list: [{ type: 1, text_item: { text: 'a' }, msg_id: 'i1' }] })[0]!.msgId).toBe('0')
    expect(one({ item_list: [{ type: 1, text_item: { text: 'a' } }, { type: 1, text_item: { text: 'b' }, msg_id: 'i2' }] })[0]!.msgId).toBe('i2')
    expect('msgId' in one({ item_list: [{ type: 1, text_item: { text: 'a' } }] })[0]!).toBe(false)
  })
  it('没有 message_state ⇒ 照收;没有 from_user_id ⇒ 跳过;没有 quote / 附件 ⇒ 不带这两个键', () => {
    const [m] = one({ item_list: [{ type: 1, text_item: { text: 'a' } }] })
    expect(m!.text).toBe('a')
    expect('quote' in m!).toBe(false)
    expect('attachments' in m!).toBe(false)
    expect(parseUpdates([{ message_type: 1, item_list: [{ type: 1, text_item: { text: 'a' } }] }], { accountId: 'A', resolveUserName: () => undefined })).toEqual([])
  })
})

describe('startLongPollLoops — 账号与收尾(变异测试第二轮)', () => {
  // 空轮询之间让出一个宏任务(只回微任务的 getUpdates 会把 loop 变成死循环,waitFor 的计时器永远轮不到)
  const pause = (signal?: AbortSignal) => new Promise<void>(r => { const t = setTimeout(r, 10); signal?.addEventListener('abort', () => { clearTimeout(t); r() }, { once: true }) })
  const acct: Account = { id: 'A1', botId: 'b', userId: 'ubot', baseUrl: 'https://x', token: 'T', syncBuf: 'buf0' }
  const idle = () => vi.fn(async (_a: string, _b: string, _t: string, sb: string, signal?: AbortSignal) => {
    await new Promise<void>(r => { const t = setTimeout(r, 10); signal?.addEventListener('abort', () => { clearTimeout(t); r() }, { once: true }) })
    return { updates: [], sync_buf: sb }
  })
  it('过期 ⇒ 这个账号的 loop 自己停下(不再拉),记 SESSION_EXPIRED;交给别的设备 ⇒ SESSION_STANDBY', async () => {
    for (const [resp, tag] of [[{ expired: true }, 'SESSION_EXPIRED'], [{ expired: true, standby: true }, 'SESSION_STANDBY']] as const) {
      const getUpdates = vi.fn().mockResolvedValue(resp)
      const logs: string[] = []
      const h = startLongPollLoops({ accounts: [acct], onInbound: async () => {}, ilink: { getUpdates }, parse: () => [], log: (t) => logs.push(t) })
      await waitFor(() => h.running().length === 0)
      expect(getUpdates).toHaveBeenCalledTimes(1)
      expect(logs).toContain(tag)
      expect(logs).not.toContain(tag === 'SESSION_EXPIRED' ? 'SESSION_STANDBY' : 'SESSION_EXPIRED')
      await h.stop()
    }
  })
  it('addAccount 同一个 id 两次 ⇒ 只有一个 loop;stopAccount ⇒ 停下且能再加回来;停一个不存在的 ⇒ 没事', async () => {
    const getUpdates = idle()
    const h = startLongPollLoops({ accounts: [acct], onInbound: async () => {}, ilink: { getUpdates }, parse: () => [] })
    h.addAccount(acct)
    expect(h.running()).toEqual(['A1'])
    await waitFor(() => getUpdates.mock.calls.length >= 2)
    const before = new Set(getUpdates.mock.calls.map(c => c[4]))
    expect(before.size).toBe(1) // 只有一个 loop 在拉(同一个 AbortSignal)
    expect(() => h.stopAccount('nope')).not.toThrow()
    h.stopAccount('A1')
    await waitFor(() => h.running().length === 0)
    h.addAccount(acct)
    expect(h.running()).toEqual(['A1'])
    await h.stop()
  })
  it('快车道吃掉一条回答 ⇒ 当场盖一次心跳(不等普通队列)', async () => {
    let gate!: () => void
    const blocked = new Promise<void>(r => { gate = r })
    let i = 0
    const getUpdates = vi.fn(async (_a: string, _b: string, _t: string, sb: string, signal?: AbortSignal) => {
      if (i++ === 0) return { updates: [
        { from_user_id: 'o', message_type: 1, item_list: [{ type: 1, text_item: { text: '长活' } }] },
        { from_user_id: 'o', message_type: 1, item_list: [{ type: 1, text_item: { text: 'y' } }] },
      ], sync_buf: 'b1' }
      await new Promise<void>(r => { const t = setTimeout(r, 10); signal?.addEventListener('abort', () => { clearTimeout(t); r() }, { once: true }) })
      return { updates: [], sync_buf: sb }
    })
    const stamps: string[] = []
    const h = startLongPollLoops({
      accounts: [acct], ilink: { getUpdates }, parse: (us, d) => parseUpdates(us, d), resolveUserName: () => undefined,
      onInbound: async () => { await blocked },
      fastLane: m => { if (m.text === 'y') { stamps.push('consumed'); return true } return false },
      onPollCycle: () => stamps.push('stamp'),
    })
    await waitFor(() => stamps.includes('consumed'))
    // 长活还卡着(普通队列没处理完),快车道那条已经盖过心跳:consumed 之后紧跟一次 stamp
    expect(stamps.slice(stamps.indexOf('consumed'), stamps.indexOf('consumed') + 2)).toEqual(['consumed', 'stamp'])
    gate()
    await h.stop()
  })
  it('响应里没有 sync_buf ⇒ 不落盘(快车道与普通两种模式)', async () => {
    for (const fast of [false, true]) {
      let i = 0
      const getUpdates = vi.fn(async (_a: string, _b: string, _t: string, _sb: string, signal?: AbortSignal) => {
        if (i++ === 0) return { updates: [] }
        await new Promise<void>(r => { const t = setTimeout(r, 10); signal?.addEventListener('abort', () => { clearTimeout(t); r() }, { once: true }) })
        return { updates: [] }
      })
      const saved: string[] = []
      const h = startLongPollLoops({ accounts: [acct], onInbound: async () => {}, ilink: { getUpdates }, parse: () => [], onSyncBuf: (_id, b) => saved.push(b), ...(fast ? { fastLane: () => false } : {}) })
      await waitFor(() => getUpdates.mock.calls.length >= 3)
      await h.stop()
      expect(saved).toEqual([])
      expect(getUpdates.mock.calls.every(c => c[3] === 'buf0')).toBe(true)
    }
  })
  it('连续失败:前 3 次逐条记 ERROR,之后每 20 次一条;恢复时记一句 recovered', async () => {
    let n = 0
    const getUpdates = vi.fn(async (_a: string, _b: string, _t: string, sb: string, signal?: AbortSignal) => {
      n++
      if (n <= 25) throw new Error(`boom${n}`)
      if (n > 26) await pause(signal)
      return { updates: [], sync_buf: sb }
    })
    const logs: string[] = []
    const h = startLongPollLoops({ accounts: [acct], onInbound: async () => {}, ilink: { getUpdates }, parse: () => [], log: (t, l) => logs.push(`${t} ${l}`), sleepFn: async () => {} })
    await waitFor(() => logs.some(l => l.includes('recovered')))
    await h.stop()
    expect(logs.filter(l => l.startsWith('ERROR')).map(l => l.match(/\((\d+)x\)/)![1])).toEqual(['1', '2', '3', '21'])
    expect(logs).toContain('POLL recovered for A1 after 25 consecutive failures')
  })
  it(`僵尸长轮询:第 ${ZOMBIE_TIMEOUT_STREAK} 次报一次,之后每 20 次再报;回来时说一声`, async () => {
    let n = 0
    const getUpdates = vi.fn(async (_a: string, _b: string, _t: string, sb: string, signal?: AbortSignal) => {
      n++
      if (n <= 41) return { timed_out: true }
      if (n > 42) await pause(signal)
      return { updates: [], sync_buf: sb }
    })
    const logs: string[] = []
    const failures: string[] = []
    const h = startLongPollLoops({
      accounts: [acct], onInbound: async () => {}, ilink: { getUpdates }, parse: () => [], log: (t, l) => logs.push(`${t} ${l}`),
      health: { recordFailure: (_s: string, e: unknown) => failures.push(String(e)), recordSuccess: () => {} } as never,
    })
    await waitFor(() => logs.some(l => l.includes('answering again')))
    await h.stop()
    expect(failures.map(f => f.match(/x(\d+)/)![1])).toEqual(['5', '20', '40'])
    expect(logs).toContain('POLL long-poll answering again for A1 after 41 timed-out round(s)')
  })
  it('超时不到 5 次就答上了 ⇒ 不说「answering again」', async () => {
    let n = 0
    const getUpdates = vi.fn(async (_a: string, _b: string, _t: string, sb: string, signal?: AbortSignal) => {
      n++
      if (n <= 2) return { timed_out: true }
      if (n === 3) return { updates: [], sync_buf: sb }
      await new Promise<void>(r => { const t = setTimeout(r, 10); signal?.addEventListener('abort', () => { clearTimeout(t); r() }, { once: true }) })
      return { updates: [], sync_buf: sb }
    })
    const logs: string[] = []
    const beats: string[] = []
    const h = startLongPollLoops({ accounts: [acct], onInbound: async () => {}, ilink: { getUpdates }, parse: () => [], log: (t, l) => logs.push(`${t} ${l}`), recordHeartbeat: (id) => beats.push(id) })
    await waitFor(() => beats.length >= 1)
    await h.stop()
    expect(logs.some(l => l.includes('answering again'))).toBe(false)
  })
})
