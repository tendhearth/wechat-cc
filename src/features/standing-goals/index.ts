import type { DaemonModule, ModuleCtx } from '../../daemon/modules/container'
import type { InternalApiLifecycle } from '../../daemon/internal-api/lifecycle'
import { goalRoutes } from './routes'
import { makeGoalService, type GoalServiceOptions } from './service'
import { makeGoalCommand } from './command'

export { standingGoalsEnabled } from './config'
export type { StandingGoalTransport } from './driver'
export type GoalFeature = ReturnType<typeof makeGoalFeature>

function makeGoalFeature(options: GoalServiceOptions, reply: (chatId: string, text: string) => Promise<unknown>) {
  const service = makeGoalService(options)
  return {service, command: makeGoalCommand(service, reply)}
}

export function standingGoalsFeature(o: {needs: readonly string[]; options: (ctx: ModuleCtx) => GoalServiceOptions; intervalMs?: number; watchConfig: (changed: () => void) => () => void; lazy?: readonly string[]; reply: (ctx: ModuleCtx) => (chatId: string, text: string) => Promise<unknown>}): DaemonModule<GoalFeature> {
  return {
    name: 'standing-goals',
    needs: o.needs,
    ...(o.lazy ? {lazy:o.lazy} : {}),
    init(ctx) {
      const feature = makeGoalFeature(o.options(ctx), o.reply(ctx))
      ctx.get<InternalApiLifecycle>('internal-api').mount('standing-goals', goalRoutes(feature.service))
      const {service} = feature
      let unwatch: (() => void) | undefined
      const setTickEnabled = ctx.interval('tick', o.intervalMs ?? 60_000, () => {
        if (service.enabled()) return service.runner.tick()
        sync()
      }, false)
      const sync = () => {
        const enabled = service.enabled()
        setTickEnabled(enabled)
        if (enabled) service.runner.refreshCheckGates()
        else void service.runner.stopWhenDisabled()
      }
      ctx.onStart('watch-config', () => {
        try { unwatch = o.watchConfig(sync) }
        catch { ctx.log('无法监听目标开关。重新启动后会读取当前设置。') }
        sync()
      })
      ctx.own('stop', async () => {
        unwatch?.()
        await service.runner.stop()
      })
      return feature
    },
  }
}
