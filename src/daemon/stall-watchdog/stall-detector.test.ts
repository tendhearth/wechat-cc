import { describe, expect, it } from 'vitest'
import { createStallDetector } from './stall-detector'

describe('createStallDetector —— 主线程心跳停了多久算卡死', () => {
  const opts = { stallMs: 30_000, tickMs: 2_000 }

  it('心跳一直在动 ⇒ 不报', () => {
    const d = createStallDetector(opts)
    for (let t = 0; t <= 120_000; t += 2_000) expect(d.tick(t, t - 500)).toBeNull()
  })

  it('心跳停了 30 秒 ⇒ 报一次「卡死」,之后不重复报', () => {
    const d = createStallDetector(opts)
    const events = []
    for (let t = 0; t <= 90_000; t += 2_000) { const e = d.tick(t, Math.min(t, 10_000)); if (e) events.push({ t, e }) }
    expect(events).toEqual([{ t: 40_000, e: { kind: 'stalled', lastBeatAt: 10_000, stalledForMs: 30_000 } }])
    expect(d.stalled).toBe(true)
  })

  it('卡死后心跳又动了 ⇒ 报「恢复」,时长是两次心跳之间', () => {
    const d = createStallDetector(opts)
    expect(d.tick(40_000, 10_000)?.kind).toBe('stalled')
    expect(d.tick(42_000, 10_000)).toBeNull()
    expect(d.tick(44_000, 43_500)).toEqual({ kind: 'recovered', stalledForMs: 33_500 })
    expect(d.stalled).toBe(false)
    expect(d.tick(46_000, 45_500)).toBeNull()
  })

  it('电脑刚从睡眠醒来(看门狗自己的 tick 也迟到很久)⇒ 不算卡死;从醒来起再停满 30 秒才算', () => {
    const d = createStallDetector(opts)
    expect(d.tick(0, 0)).toBeNull()
    // 睡了一小时:两个线程都停了,醒来那一刻心跳看起来一小时没动
    expect(d.tick(3_600_000, 0)).toBeNull()
    for (let t = 3_602_000; t < 3_630_000; t += 2_000) expect(d.tick(t, 0)).toBeNull()
    expect(d.tick(3_630_000, 0)).toEqual({ kind: 'stalled', lastBeatAt: 0, stalledForMs: 30_000 })
  })
})
