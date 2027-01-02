/**
 * PR(2027-01-02)—— 主人在手机上看自己开着的 PR:检查红了响一声,一点交回开它的那条会话去修,绿了由主人点合并。
 *  - `github.ts`:经 gh 读 PR、合并;`trace.ts`:PR 是哪条终端会话开的;`pulls.ts`:状态、提醒、两个动作;`routes.ts`:三条路由。
 * 不做代码评审,不自己合并。可选模块:坏了只降级。
 */
import type { DaemonModule, ModuleCtx } from '../../daemon/modules/container'
import type { InternalApiLifecycle } from '../../daemon/internal-api/lifecycle'
import { makePulls, POLL_MS, type PullsDeps } from './pulls'
import { pullsRoutes } from './routes'

export type { PullsDeps } from './pulls'
export { GhError, makeGh, makeGithub, type GhExec } from './github'
export { makeTrace } from './trace'

/** 手机认这个前缀:后面是 owner/repo#编号。 */
export const PULL_PUSH_PREFIX = 'pr:'

export function pullsFeature(o: { needs: readonly string[]; deps(ctx: ModuleCtx): PullsDeps; quiet?: boolean }): DaemonModule<void> {
  return {
    name: 'pulls',
    optional: true,
    needs: ['internal-api', ...o.needs],
    init(ctx) {
      const pulls = makePulls(o.deps(ctx))
      ctx.get<InternalApiLifecycle>('internal-api').mount('pulls', pullsRoutes(pulls))
      if (!o.quiet) ctx.interval('poll', POLL_MS, () => pulls.poll())
    },
  }
}
