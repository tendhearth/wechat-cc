/**
 * stall-detector.ts — 判断「daemon 主线程是不是卡死了」的纯逻辑(看门狗线程每个 tick 调一次)。
 *
 * 主线程每秒往共享内存里写一次当前时间(心跳);看门狗线程读它。心跳停了超过 stallMs ⇒ 卡死;
 * 卡死之后心跳又动了 ⇒ 恢复。同一次卡死只报一次。
 *
 * 睡眠:Mac 合盖 / 休眠时两个线程一起停,醒来那一刻心跳看起来「很久没动」,但那不是卡死。
 * 看门狗自己的 tick 也迟到了很久 ⇒ 认为刚醒,卡死计时从醒来那一刻重新算。
 */

export interface StallDetectorOptions {
  /** 心跳停了多久算卡死。 */
  stallMs: number
  /** 看门狗 tick 的间隔;自己的 tick 迟到超过 max(5×tickMs, 10s) ⇒ 判为刚从睡眠醒来。 */
  tickMs: number
}

export type StallEvent =
  /** 卡死了。lastBeatAt:最后一次心跳的时刻;stalledForMs:到现在已经卡了多久(醒来的话从醒来算)。 */
  | { kind: 'stalled'; lastBeatAt: number; stalledForMs: number }
  /** 恢复了。stalledForMs:从卡死前最后一次心跳到恢复后第一次心跳。 */
  | { kind: 'recovered'; stalledForMs: number }

export interface StallDetector {
  tick(now: number, lastBeatAt: number): StallEvent | null
  readonly stalled: boolean
}

export function createStallDetector(opts: StallDetectorOptions): StallDetector {
  const sleepGapMs = Math.max(opts.tickMs * 5, 10_000)
  let lastTick: number | null = null
  let resumedAt = 0
  let stalledBeat: number | null = null

  return {
    get stalled() { return stalledBeat !== null },
    tick(now, lastBeatAt) {
      if (lastTick !== null && now - lastTick > sleepGapMs) resumedAt = now
      lastTick = now
      if (stalledBeat === null) {
        const age = now - Math.max(lastBeatAt, resumedAt)
        if (age < opts.stallMs) return null
        stalledBeat = lastBeatAt
        return { kind: 'stalled', lastBeatAt, stalledForMs: age }
      }
      if (lastBeatAt > stalledBeat) {
        const stalledForMs = lastBeatAt - stalledBeat
        stalledBeat = null
        return { kind: 'recovered', stalledForMs }
      }
      return null
    },
  }
}
