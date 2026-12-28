import { describe, expect, it, vi } from 'vitest'
import { makePhoneChat, PHONE_CHAT_BUSY_RETRY_MS, PHONE_CHAT_JOB_TTL_MS, PHONE_CHAT_MAX_WAITING, PHONE_CHAT_TIMEOUT_MS } from './phone-chat'

const RID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
function rig(over: Partial<Parameters<typeof makePhoneChat>[0]> = {}) {
  const calls: Array<{ text: string; resolve: (r: { reply: string }) => void; reject: (e: Error) => void }> = []
  const settled: string[] = []
  const chat = makePhoneChat({
    converse: text => new Promise((resolve, reject) => calls.push({ text, resolve, reject })),
    ownerMatterId: () => 'c0ffee01',
    onSettled: id => settled.push(id),
    now: () => 1000,
    ...over,
  })
  return { chat, calls, settled }
}
const tick = () => new Promise(r => setTimeout(r, 0))

describe('makePhoneChat', () => {
  it('收下即回 pending;回复到了 ⇒ 不再 pending、onSettled 一次', async () => {
    const r = rig()
    const job = r.chat.say(RID(1), '你好')
    expect(job).toMatchObject({ requestId: RID(1), matterId: 'c0ffee01', status: 'pending', text: '你好' })
    expect(r.chat.pendingMatter()).toBe('c0ffee01')
    await tick()
    r.calls[0]!.resolve({ reply: '在呢' }); await tick()
    expect(r.chat.state()).toEqual({ pending: null, failed: null })
    expect(r.settled).toEqual(['c0ffee01'])
  })
  it('开始等回复 ⇒ onPending 一次(这时 pendingMatter 已经是它:手机主题马上算出 working);它抛错也照收', async () => {
    const seen: Array<string | null> = []
    let chat!: ReturnType<typeof makePhoneChat>
    const r = rig({ onPending: id => { seen.push(id, chat.pendingMatter()); throw new Error('x') } })
    chat = r.chat
    expect(r.chat.say(RID(9), '你好')).toMatchObject({ status: 'pending' })
    expect(seen).toEqual(['c0ffee01', 'c0ffee01'])
    await tick()
    r.calls[0]!.resolve({ reply: '在呢' }); await tick()
    expect(seen).toHaveLength(2)
  })
  it('同一 requestId 再发(在飞 / 已回复)⇒ 同一份结果,不起第二轮', async () => {
    const r = rig()
    r.chat.say(RID(1), '你好'); r.chat.say(RID(1), '你好')
    await tick()
    expect(r.calls).toHaveLength(1)
    r.calls[0]!.resolve({ reply: 'x' }); await tick()
    expect(r.chat.say(RID(1), '你好').status).toBe('replied')
    await tick()
    expect(r.calls).toHaveLength(1)
  })
  it('另一句还在等 ⇒ chat_busy', () => {
    const r = rig()
    r.chat.say(RID(1), 'a')
    expect(() => r.chat.say(RID(2), 'b')).toThrow('chat_busy')
  })
  describe('上一句还在答时又说(wait)', () => {
    const wait = { wait: true }
    const receipts = () => {
      const rows = new Map<string, any>()
      return { rows, get: (id: string) => rows.get(id) ?? null, drop: (id: string) => void rows.delete(id), settle: (id: string) => { rows.get(id).status = 'replied' },
        reserve: (i: any) => { const old = rows.get(i.requestId); if (old) return { fresh: false, receipt: old }; const r = { ...i, status: 'pending', createdAt: 1 }; rows.set(i.requestId, r); return { fresh: true, receipt: r } } }
    }
    it('先拿着,答完按顺序一句一句说;同一 requestId 再发不排两次', async () => {
      const r = rig()
      r.chat.say(RID(1), 'a', undefined, wait)
      expect(r.chat.say(RID(2), 'b', undefined, wait).status).toBe('pending')
      r.chat.say(RID(3), 'c', undefined, wait); r.chat.say(RID(2), 'b', undefined, wait)
      expect(r.chat.waiting!().map(j => j.text)).toEqual(['b', 'c'])
      expect(r.chat.receipt!(RID(2))!.status).toBe('pending')
      await tick(); expect(r.calls.map(c => c.text)).toEqual(['a'])
      r.calls[0]!.resolve({ reply: 'x' }); await tick()
      expect(r.chat.state().pending!.text).toBe('b')
      expect(r.calls.map(c => c.text)).toEqual(['a', 'b'])
      r.calls[1]!.resolve({ reply: 'x' }); await tick(); r.calls[2]!.resolve({ reply: 'x' }); await tick()
      expect(r.chat.waiting!()).toEqual([]); expect(r.chat.state().pending).toBeNull()
      expect(r.calls.map(c => c.text)).toEqual(['a', 'b', 'c'])
    })
    it('前一句没成:后一句照说,没成的那句还看得到', async () => {
      const r = rig()
      r.chat.say(RID(1), 'a', undefined, wait); r.chat.say(RID(2), 'b', undefined, wait); await tick()
      r.calls[0]!.reject(new Error('boom')); await tick()
      expect(r.chat.state()).toMatchObject({ pending: { text: 'b' }, failed: { text: 'a' } })
    })
    it('答完叫醒手机时下一句已经接上:看不到「没人在答」的空当', async () => {
      const seen: Array<string | undefined> = []
      const r = rig({ onSettled: () => { seen.push(r.chat.state().pending?.text) } })
      r.chat.say(RID(1), 'a', undefined, wait); r.chat.say(RID(2), 'b', undefined, wait); await tick()
      seen.length = 0; r.calls[0]!.resolve({ reply: 'x' }); await tick()
      expect(seen).toEqual(['b'])
    })
    it('没说 wait 或拿满了 ⇒ chat_busy', () => {
      const r = rig()
      r.chat.say(RID(1), 'a')
      expect(() => r.chat.say(RID(2), 'b')).toThrow('chat_busy')
      for (let i = 0; i < PHONE_CHAT_MAX_WAITING; i++) r.chat.say(RID(10 + i), `n${i}`, undefined, wait)
      expect(() => r.chat.say(RID(3), 'c', undefined, wait)).toThrow('chat_busy')
    })
    it('拿着的句子轮到才记回执:重启后同一 requestId 能真的说出去', async () => {
      const rc = receipts(), r = rig({ receipts: rc as never })
      r.chat.say(RID(1), 'a', undefined, wait); r.chat.say(RID(2), 'b', undefined, wait)
      expect([...rc.rows.keys()]).toEqual([RID(1)])
      const after = rig({ receipts: rc as never })   // 重启
      after.chat.say(RID(2), 'b', undefined, wait); await tick()
      expect(after.calls.map(c => c.text)).toEqual(['b'])
      expect(rc.rows.has(RID(2))).toBe(true)
    })
    it('没轮到的能拿回来(交还原话,同一 requestId 改了再说也行);在答的、带图的拿不回来', async () => {
      const r = rig({ takeImages: () => [{ mime: 'image/png', bytes: new Uint8Array([1]) }] })
      r.chat.say(RID(1), 'a', undefined, wait); r.chat.say(RID(2), 'b', undefined, wait)
      r.chat.say(RID(3), 'c', { draftId: RID(8), attachmentIds: [RID(9)] }, wait)
      expect([RID(1), RID(3), RID(7)].map(id => r.chat.takeBack!(id))).toEqual([null, null, null])
      expect(r.chat.takeBack!(RID(2))).toBe('b')
      r.chat.say(RID(2), 'b2', undefined, wait)
      expect(r.chat.waiting!().map(j => j.text)).toEqual(['c', 'b2'])
    })
    it('等着的时候主人换了 ⇒ 不说给别人', async () => {
      let owner = 'c0ffee01'
      const r = rig({ ownerMatterId: () => owner })
      r.chat.say(RID(1), 'a', undefined, wait); r.chat.say(RID(2), 'b', undefined, wait); await tick()
      owner = 'other'; r.calls[0]!.resolve({ reply: 'x' }); await tick()
      expect(r.calls).toHaveLength(1)
      expect(r.chat.state()).toMatchObject({ pending: null, failed: { text: 'b', error: 'unavailable' } })
    })
    it('微信那轮在答 ⇒ 隔一会儿再试,不判失败;一直轮不到才判 busy,且能安全重试', async () => {
      vi.useFakeTimers()
      try {
        const rc = receipts(); let busy = true
        const converse = vi.fn(async () => { if (busy) throw new Error('reply_sink_busy'); return { reply: 'x' } })
        const chat = makePhoneChat({ receipts: rc as never, converse, ownerMatterId: () => 'c0ffee01', now: () => 1000 })
        chat.say(RID(1), 'a', undefined, wait)
        await vi.advanceTimersByTimeAsync(PHONE_CHAT_BUSY_RETRY_MS * 2 + 10)
        expect(converse.mock.calls.length).toBe(3)
        expect(chat.state()).toMatchObject({ pending: { text: 'a' }, failed: null })
        busy = false; await vi.advanceTimersByTimeAsync(PHONE_CHAT_BUSY_RETRY_MS)
        expect(chat.state()).toEqual({ pending: null, failed: null })
        busy = true; chat.say(RID(2), 'b', undefined, wait)
        await vi.advanceTimersByTimeAsync(PHONE_CHAT_TIMEOUT_MS + PHONE_CHAT_BUSY_RETRY_MS)
        expect(chat.state().failed).toMatchObject({ text: 'b', error: 'busy' })
        expect(rc.rows.has(RID(2))).toBe(false)
        const n = converse.mock.calls.length; await vi.advanceTimersByTimeAsync(PHONE_CHAT_BUSY_RETRY_MS * 3)
        expect(converse.mock.calls.length).toBe(n)
      } finally { vi.useRealTimers() }
    })
  })
  it('微信那轮在跑(reply_sink_busy)⇒ failed busy;不自动重发;同一 requestId 再发 = 重试', async () => {
    const r = rig()
    r.chat.say(RID(1), 'a'); await tick()
    r.calls[0]!.reject(new Error('reply_sink_busy')); await tick()
    expect(r.chat.state().failed).toMatchObject({ requestId: RID(1), status: 'failed', error: 'busy' })
    await tick(); expect(r.calls).toHaveLength(1)
    expect(r.chat.say(RID(1), 'a').status).toBe('pending')
    await tick()
    expect(r.calls).toHaveLength(2)
    expect(r.chat.state().failed).toBeNull()
  })
  it('群聊模式(owner_chat_in_chatroom_mode)也算 busy', async () => {
    const r = rig()
    r.chat.say(RID(1), 'a'); await tick()
    r.calls[0]!.reject(new Error('owner_chat_in_chatroom_mode')); await tick()
    expect(r.chat.state().failed?.error).toBe('busy')
  })
  it('错误码映射:未配主人 ⇒ not_configured;其它 ⇒ unavailable', async () => {
    const r = rig()
    r.chat.say(RID(1), 'a'); await tick(); r.calls[0]!.reject(new Error('companion_owner_chat_not_configured')); await tick()
    expect(r.chat.state().failed?.error).toBe('not_configured')
    r.chat.say(RID(2), 'b'); await tick(); r.calls[1]!.reject(new Error('boom')); await tick()
    expect(r.chat.state().failed?.error).toBe('unavailable')
  })
  it('没配主人对话 ⇒ no_owner_chat,不调 converse', async () => {
    const r = rig({ ownerMatterId: () => null })
    expect(() => r.chat.say(RID(1), 'a')).toThrow('no_owner_chat')
    await tick()
    expect(r.calls).toHaveLength(0)
  })
  it('onSettled 抛错不影响任务结束', async () => {
    const r = rig({ onSettled: () => { throw new Error('x') } })
    r.chat.say(RID(1), 'a'); await tick(); r.calls[0]!.resolve({ reply: 'y' }); await tick()
    expect(r.chat.state().pending).toBeNull()
  })
  it('日志不含正文', async () => {
    const logs: string[] = []
    const r = rig({ log: (_t, l) => logs.push(l) })
    r.chat.say(RID(1), '秘密内容'); await tick(); r.calls[0]!.reject(new Error('boom')); await tick()
    expect(logs.join('\n')).not.toContain('秘密内容')
    expect(logs.join('\n')).toContain(RID(1).slice(0, 8))
  })
  it('converse 同步抛错 ⇒ failed unavailable,不卡在 pending', async () => {
    const r = rig({ converse: () => { throw new Error('sync boom') } })
    const job = r.chat.say(RID(1), 'a')
    expect(job.status).toBe('pending')
    await tick()
    expect(r.chat.state()).toMatchObject({ pending: null, failed: { requestId: RID(1), error: 'unavailable' } })
    expect(r.chat.pendingMatter()).toBeNull()
    expect(() => r.chat.say(RID(2), 'b')).not.toThrow()
  })
  it('converse 挂住超过 10 分钟 ⇒ failed unavailable;之后迟到的成功回复把它翻成 replied(终审 I2)', async () => {
    vi.useFakeTimers()
    try {
      const r = rig()
      r.chat.say(RID(1), 'a'); await vi.advanceTimersByTimeAsync(0)
      expect(r.calls).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(PHONE_CHAT_TIMEOUT_MS - 1)
      expect(r.chat.state().pending).not.toBeNull()
      await vi.advanceTimersByTimeAsync(1)
      expect(r.chat.state()).toMatchObject({ pending: null, failed: { requestId: RID(1), error: 'unavailable' } })
      expect(r.settled).toEqual(['c0ffee01'])
      r.calls[0]!.resolve({ reply: 'late' }); await vi.advanceTimersByTimeAsync(0)
      // 回复已经落进对话:不再挂 failed,同一 requestId 重试去重成 replied,不起第二轮
      expect(r.chat.state()).toEqual({ pending: null, failed: null })
      expect(r.settled).toEqual(['c0ffee01', 'c0ffee01']) // 迟到的回复再唤醒一次(fix round 1)
      expect(r.chat.say(RID(1), 'a')).toMatchObject({ status: 'replied' })
      expect(r.calls).toHaveLength(1)
    } finally { vi.useRealTimers() }
  })
  it('failed 过了 TTL 就不再显示', async () => {
    let t = 1000
    const r = rig({ now: () => t })
    r.chat.say(RID(1), 'a'); await tick(); r.calls[0]!.reject(new Error('boom')); await tick()
    expect(r.chat.state().failed).not.toBeNull()
    t += PHONE_CHAT_JOB_TTL_MS + 1
    expect(r.chat.state().failed).toBeNull()
  })
  it('表至多 50 条:最早的已结束任务被挤掉(同一 requestId 再发会起新一轮)', async () => {
    const r = rig()
    for (let i = 1; i <= 51; i++) { r.chat.say(RID(i), 'a'); await tick(); r.calls[i - 1]!.resolve({ reply: 'y' }); await tick() }
    r.chat.say(RID(52), 'a'); await tick(); r.calls[51]!.resolve({ reply: 'y' }); await tick()
    expect(r.chat.say(RID(1), 'a').status).toBe('pending')
    expect(r.chat.say(RID(52), 'a').status).toBe('replied')
  })
  describe('fix round 1', () => {
    it('日志抛错(promise 路径)⇒ 仍结束、不卡 pending、onSettled 照发', async () => {
      const r = rig({ log: () => { throw new Error('log down') } })
      r.chat.say(RID(1), 'a'); await tick(); r.calls[0]!.reject(new Error('boom')); await tick()
      expect(r.chat.state()).toMatchObject({ pending: null, failed: { error: 'unavailable' } })
      expect(r.settled).toEqual(['c0ffee01'])
      expect(() => r.chat.say(RID(2), 'b')).not.toThrow()
    })
    it('日志抛错(超时路径)⇒ 定时器回调不抛、不卡 pending', async () => {
      vi.useFakeTimers()
      try {
        const r = rig({ log: () => { throw new Error('log down') } })
        r.chat.say(RID(1), 'a'); await vi.advanceTimersByTimeAsync(0)
        await vi.advanceTimersByTimeAsync(PHONE_CHAT_TIMEOUT_MS)
        expect(r.chat.state()).toMatchObject({ pending: null, failed: { error: 'unavailable' } })
        expect(r.settled).toEqual(['c0ffee01'])
      } finally { vi.useRealTimers() }
    })
    it('超时后迟到的成功回复 ⇒ 翻成 replied,再发一次 onSettled(只一次);迟到的失败不发', async () => {
      vi.useFakeTimers()
      try {
        const r = rig()
        r.chat.say(RID(1), 'a'); await vi.advanceTimersByTimeAsync(0)
        await vi.advanceTimersByTimeAsync(PHONE_CHAT_TIMEOUT_MS)
        expect(r.settled).toEqual(['c0ffee01'])
        r.calls[0]!.resolve({ reply: 'late' }); await vi.advanceTimersByTimeAsync(0)
        r.calls[0]!.resolve({ reply: 'again' }); await vi.advanceTimersByTimeAsync(0)
        expect(r.settled).toEqual(['c0ffee01', 'c0ffee01'])
        expect(r.chat.state().failed).toBeNull()
        r.chat.say(RID(2), 'b'); await vi.advanceTimersByTimeAsync(0)
        await vi.advanceTimersByTimeAsync(PHONE_CHAT_TIMEOUT_MS)
        r.calls[1]!.reject(new Error('late boom')); await vi.advanceTimersByTimeAsync(0)
        expect(r.settled).toHaveLength(3)
      } finally { vi.useRealTimers() }
    })
    it('failed 的 TTL 从结束时刻算,不是收下时刻', async () => {
      let t = 1000
      const r = rig({ now: () => t })
      r.chat.say(RID(1), 'a'); await tick()
      t += PHONE_CHAT_JOB_TTL_MS - 10
      r.calls[0]!.reject(new Error('boom')); await tick()
      t += 20
      expect(r.chat.state().failed).not.toBeNull()
      t += PHONE_CHAT_JOB_TTL_MS
      expect(r.chat.state().failed).toBeNull()
    })
    it('另一句在等时重试失败的那句 ⇒ chat_busy', async () => {
      const r = rig()
      r.chat.say(RID(1), 'a'); await tick(); r.calls[0]!.reject(new Error('boom')); await tick()
      r.chat.say(RID(2), 'b')
      expect(() => r.chat.say(RID(1), 'a')).toThrow('chat_busy')
    })
    it('早先失败、后来重试成功的那条不会被当成最旧的挤掉', async () => {
      const r = rig()
      let n = 0
      const once = async (i: number, ok = true) => {
        r.chat.say(RID(i), 'a'); await tick()
        const c = r.calls[n++]!
        if (ok) c.resolve({ reply: 'y' }); else c.reject(new Error('boom'))
        await tick()
      }
      await once(1, false)
      for (let i = 2; i <= 50; i++) await once(i)
      await once(1)
      await once(51)
      await once(52)
      expect(r.chat.say(RID(1), 'a').status).toBe('replied')
      expect(r.chat.say(RID(2), 'a').status).toBe('pending')
    })
  })
  it('同一 requestId 换了正文 ⇒ input_conflict(在飞 / 已回复 / 失败重试都比正文),不起新一轮、不改原来那条', async () => {
    const r = rig()
    r.chat.say(RID(1), 'a')
    expect(() => r.chat.say(RID(1), 'b')).toThrow('input_conflict')
    await tick(); r.calls[0]!.resolve({ reply: 'y' }); await tick()
    expect(() => r.chat.say(RID(1), 'b')).toThrow('input_conflict')
    r.chat.say(RID(2), 'c'); await tick(); r.calls[1]!.reject(new Error('boom')); await tick()
    expect(() => r.chat.say(RID(2), 'd')).toThrow('input_conflict')
    expect(r.calls).toHaveLength(2)
    expect(r.chat.state().failed).toMatchObject({ requestId: RID(2), text: 'c' })
    expect(r.chat.say(RID(2), 'c').status).toBe('pending')
  })
  it('超时后起了另一句才迟到成功 ⇒ 只翻自己那条(不清掉别人的 failed),重试它去重成 replied', async () => {
    vi.useFakeTimers()
    try {
      const r = rig()
      r.chat.say(RID(1), 'a'); await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(PHONE_CHAT_TIMEOUT_MS)
      r.chat.say(RID(2), 'b'); await vi.advanceTimersByTimeAsync(0)
      r.calls[1]!.reject(new Error('reply_sink_busy')); await vi.advanceTimersByTimeAsync(0)
      r.calls[0]!.resolve({ reply: 'late' }); await vi.advanceTimersByTimeAsync(0)
      expect(r.chat.state().failed).toMatchObject({ requestId: RID(2), error: 'busy' })
      expect(r.chat.say(RID(1), 'a')).toMatchObject({ status: 'replied' })
      expect(r.calls).toHaveLength(2)
    } finally { vi.useRealTimers() }
  })
})

describe('makePhoneChat — 带图的一句(2026-10-06)', () => {
  const D = '11111111-1111-4111-8111-111111111111', A = '22222222-2222-4222-8222-222222222222', B = '33333333-3333-4333-8333-333333333333'
  const png = { mime: 'image/png', bytes: new Uint8Array([137, 80, 78, 71]) }
  function imgRig(take = vi.fn(() => [png])) {
    const calls: Array<{ text: string; images?: unknown[]; reject: (e: Error) => void; resolve: (r: { reply: string }) => void }> = []
    const chat = makePhoneChat({
      converse: (text, images) => new Promise((resolve, reject) => calls.push({ text, ...(images ? { images } : {}), resolve, reject })),
      takeImages: take,
      ownerMatterId: () => 'c0ffee01',
      now: () => 1000,
    })
    return { chat, calls, take }
  }

  it('取一次图,和文字一起交给 converse;只有图、没有字也收', async () => {
    const r = imgRig()
    r.chat.say(RID(1), '', { draftId: D, attachmentIds: [A] })
    await tick()
    expect(r.take).toHaveBeenCalledWith({ draftId: D, attachmentIds: [A] })
    expect(r.calls[0]).toMatchObject({ text: '', images: [png] })
  })

  it('失败后同一 requestId 重试:沿用上次取到的图,不再取第二次(暂存已经删了)', async () => {
    const r = imgRig()
    r.chat.say(RID(1), '看这张', { draftId: D, attachmentIds: [A] })
    await tick(); r.calls[0]!.reject(new Error('x')); await tick()
    r.chat.say(RID(1), '看这张', { draftId: D, attachmentIds: [A] })
    await tick()
    expect(r.take).toHaveBeenCalledTimes(1)
    expect(r.calls[1]).toMatchObject({ text: '看这张', images: [png] })
  })

  it('同一 requestId 换了图 ⇒ input_conflict;忙 / 没主人时不取图', () => {
    const r = imgRig()
    r.chat.say(RID(1), '看', { draftId: D, attachmentIds: [A] })
    expect(() => r.chat.say(RID(1), '看', { draftId: D, attachmentIds: [B] })).toThrow('input_conflict')
    expect(() => r.chat.say(RID(2), '另一句', { draftId: D, attachmentIds: [B] })).toThrow('chat_busy')
    expect(r.take).toHaveBeenCalledTimes(1)
    const none = makePhoneChat({ converse: async () => ({ reply: '' }), takeImages: r.take, ownerMatterId: () => null })
    expect(() => none.say(RID(3), '', { draftId: D, attachmentIds: [A] })).toThrow('no_owner_chat')
    expect(r.take).toHaveBeenCalledTimes(1)
  })

  it('取图失败(过期 / 不是这位主人的)⇒ 原样抛出,这一句不收、不占 pending', () => {
    const r = imgRig(vi.fn(() => { throw new Error('attachment_scope') }))
    expect(() => r.chat.say(RID(1), '看', { draftId: D, attachmentIds: [A] })).toThrow('attachment_scope')
    expect(r.chat.state().pending).toBeNull()
    expect(r.chat.say(RID(2), '纯文字').status).toBe('pending')
  })
})
