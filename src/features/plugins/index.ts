/**
 * 插件市场(2027-01-02)—— 主人在手机或桌面上看装着哪些、点一下装好、开关;不碰命令行。
 *  - `market.ts`:列表和三个动作;`routes.ts`:三条路由。取插件、跑准备步骤在 `src/daemon/plugins/`。
 * 可选模块:坏了只降级,已经接上的插件照用。
 */
import type { InternalApiLifecycle } from '../../daemon/internal-api/lifecycle'
import type { DaemonModule, ModuleCtx } from '../../daemon/modules/container'
import { makeMarket, type MarketDeps } from './market'
import { marketRoutes } from './routes'

export function pluginsFeature(o: { needs: readonly string[]; deps(ctx: ModuleCtx, signal: AbortSignal): MarketDeps }): DaemonModule<void> {
  return {
    name: 'plugins',
    optional: true,
    needs: ['internal-api', ...o.needs],
    init(ctx) {
      // 关机时停掉正在下的、正在准备的
      const stop = new AbortController()
      ctx.own('jobs', () => stop.abort())
      ctx.get<InternalApiLifecycle>('internal-api').mount('plugins', marketRoutes(makeMarket(o.deps(ctx, stop.signal))))
    },
  }
}
