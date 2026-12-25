import { describe, expect, it, vi } from 'vitest'
import { hedgedFetch } from './hedged-fetch'

type Plan = { ms: number; status?: number; fail?: string }
/** 第 n 次调用按 plans[n] 走;记下谁被掐了。 */
function server(plans: Plan[]) {
  const aborted: number[] = []
  let calls = 0
  const fetch = (_: unknown, init?: RequestInit) => new Promise<Response>((resolve, reject) => {
    const n = calls++, p = plans[n]!
    const timer = setTimeout(() => p.fail ? reject(new Error(p.fail)) : resolve(new Response(`#${n}`, { status: p.status ?? 200 })), p.ms)
    init?.signal?.addEventListener('abort', () => { aborted.push(n); clearTimeout(timer); reject(init.signal!.reason) }, { once: true })
  })
  return { fetch, aborted, calls: () => calls }
}
const text = async (r: Promise<Response>) => (await r).text()

describe('hedgedFetch', () => {
  it('按时回应 ⇒ 只发一份', async () => {
    const s = server([{ ms: 5 }])
    expect(await text(hedgedFetch(s.fetch, { afterMs: 40 })('http://x'))).toBe('#0')
    await new Promise(r => setTimeout(r, 60))
    expect(s.calls()).toBe(1)
    expect(s.aborted).toEqual([])
  })
  it('第一份卡住 ⇒ 补发一份,用先回来的,另一份掐掉', async () => {
    const s = server([{ ms: 5_000 }, { ms: 10 }]), onHedge = vi.fn()
    expect(await text(hedgedFetch(s.fetch, { afterMs: 20, onHedge })('http://x'))).toBe('#1')
    expect(s.aborted).toEqual([0])
    expect(onHedge).toHaveBeenCalledTimes(1)
  })
  it('补发之后第一份先回来 ⇒ 用第一份,掐掉补发的;最多两份', async () => {
    const s = server([{ ms: 60 }, { ms: 5_000 }])
    expect(await text(hedgedFetch(s.fetch, { afterMs: 20 })('http://x'))).toBe('#0')
    expect(s.aborted).toEqual([1])
    expect(s.calls()).toBe(2)
  })
  it('补发的那份出错 ⇒ 接着等第一份', async () => {
    for (const bad of [{ ms: 5, status: 500 }, { ms: 5, fail: 'reset' }]) {
      const s = server([{ ms: 70 }, bad])
      expect(await text(hedgedFetch(s.fetch, { afterMs: 20 })('http://x'))).toBe('#0')
    }
  })
  it('第一份在补发之前就失败 ⇒ 照实报,不补发(重试归上层管)', async () => {
    const s = server([{ ms: 5, fail: 'reset' }])
    await expect(hedgedFetch(s.fetch, { afterMs: 20 })('http://x')).rejects.toThrow('reset')
    const bad = server([{ ms: 5, status: 503 }])
    expect((await hedgedFetch(bad.fetch, { afterMs: 20 })('http://x')).status).toBe(503)
    await new Promise(r => setTimeout(r, 40))
    expect([s.calls(), bad.calls()]).toEqual([1, 1])
  })
  it('两份都不成 ⇒ 有响应的给响应,都没有就报第一份的错', async () => {
    const s = server([{ ms: 50, fail: 'first' }, { ms: 5, fail: 'second' }])
    await expect(hedgedFetch(s.fetch, { afterMs: 20 })('http://x')).rejects.toThrow('first')
    const t = server([{ ms: 50, fail: 'first' }, { ms: 5, status: 429 }])
    expect((await hedgedFetch(t.fetch, { afterMs: 20 })('http://x')).status).toBe(429)
  })
  it('网络守护不放行 ⇒ 不补发,接着等;核对期间第一份失败也不会吊着', async () => {
    const s = server([{ ms: 60 }])
    expect(await text(hedgedFetch(s.fetch, { afterMs: 10, beforeHedge: async () => { throw new Error('unprotected') } })('http://x'))).toBe('#0')
    expect(s.calls()).toBe(1)
    const t = server([{ ms: 30, fail: 'reset' }])
    await expect(hedgedFetch(t.fetch, { afterMs: 10, beforeHedge: () => new Promise(() => {}) })('http://x')).rejects.toThrow('reset')
    expect(t.calls()).toBe(1)
  })
  it('主人中止 ⇒ 两份都掐,之后不再补发;采用之后正文也能掐', async () => {
    const s = server([{ ms: 5_000 }, { ms: 5_000 }]), stop = new AbortController()
    const p = hedgedFetch(s.fetch, { afterMs: 10 })('http://x', { signal: stop.signal })
    setTimeout(() => stop.abort(new Error('stopped')), 40)
    await expect(p).rejects.toThrow('stopped')
    expect(s.aborted.sort()).toEqual([0, 1])
    const early = server([{ ms: 5_000 }]), at = new AbortController()
    const q = hedgedFetch(early.fetch, { afterMs: 30 })('http://x', { signal: at.signal })
    at.abort(new Error('stopped'))
    await expect(q).rejects.toThrow('stopped')
    await new Promise(r => setTimeout(r, 50))
    expect(early.calls()).toBe(1)
  })
})
