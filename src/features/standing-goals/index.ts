import type { DaemonModule, ModuleCtx } from '../../daemon/modules/container'
import type { InternalApiLifecycle } from '../../daemon/internal-api/lifecycle'
import { goalRoutes } from './routes'
import { makeGoalService, type GoalServiceOptions } from './service'
import { makeGoalCommand } from './command'

export type { StandingGoalTransport } from './driver'
export type GoalFeature = ReturnType<typeof makeGoalFeature>

function makeGoalFeature(options: GoalServiceOptions, reply: (chatId: string, text: string) => Promise<unknown>) {
  const service = makeGoalService(options)
  return {service, command: makeGoalCommand(service, reply)}
}

export function standingGoalsFeature(o: {needs: readonly string[]; options: (ctx: ModuleCtx) => GoalServiceOptions; intervalMs?: number; lazy?: readonly string[]; reply: (ctx: ModuleCtx) => (chatId: string, text: string) => Promise<unknown>}): DaemonModule<GoalFeature> {
  return {
    name: 'standing-goals',
    needs: o.needs,
    ...(o.lazy ? {lazy:o.lazy} : {}),
    init(ctx) {
      const feature = makeGoalFeature(o.options(ctx), o.reply(ctx))
      ctx.get<InternalApiLifecycle>('internal-api').mount('standing-goals', goalRoutes(feature.service))
      ctx.interval('tick', o.intervalMs ?? 60_000, feature.service.runner.tick)
      ctx.own('stop', feature.service.runner.stop)
      return feature
    },
  }
}
