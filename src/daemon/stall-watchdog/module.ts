/**
 * 卡死看门狗的模块接线:心跳经 ctx.interval(主线程每秒一次),线程在 start 段起、shutdown 时经 ctx.own 停。
 * optional:起不来不拖垮开机。排在模块表最前,开机后面那些模块卡住也算。
 */
import type { DaemonModule } from '../modules/container'
import type { Foundation } from '../foundation'
import { log } from '../../lib/log'
import { BEAT_MS, createStallWatchdog, resolveStallMs } from './index'

export function stallWatchdogModule(f: Pick<Foundation, 'stateDir'>): DaemonModule<null> {
  return {
    name: 'stall-watchdog',
    optional: true,
    enabled: () => resolveStallMs() > 0,
    init(ctx) {
      const w = createStallWatchdog({ stateDir: f.stateDir, log: (t, l) => log(t, l) })
      if (!w) return null
      ctx.interval('heartbeat', BEAT_MS, w.beat)
      ctx.onStart('arm', () => w.start())
      ctx.own('worker', () => w.stop())
      return null
    },
  }
}
