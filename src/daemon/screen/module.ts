/**
 * screens 模块:截图的本地保留期(24 小时,retention.ts)。开机扫一次(不挡开机),之后经 ctx.interval 每小时一次。
 * 截图本身在主人发「截个屏」时(command.ts,经 admin-commands)和卡死看门狗报警时(stall-watchdog/stall-screen.ts)做。
 */
import type { DaemonModule } from '../modules/container'
import type { Foundation } from '../foundation'
import { log } from '../../lib/log'
import { sweepOldScreens } from './retention'

export const SCREEN_SWEEP_MS = 60 * 60_000

export function screensModule(f: Pick<Foundation, 'stateDir'>): DaemonModule<null> {
  return {
    name: 'screens',
    optional: true,
    init(ctx) {
      const sweep = () => sweepOldScreens(f.stateDir)
        .then(n => { if (n > 0) log('SCREEN', `removed ${n} screenshot(s) older than 24h`) })
        .catch(err => log('SCREEN', `sweep failed: ${err instanceof Error ? err.message : String(err)}`))
      ctx.interval('retention', SCREEN_SWEEP_MS, sweep)
      ctx.onStart('sweep', () => { void sweep() })
      return null
    },
  }
}
