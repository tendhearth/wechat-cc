/**
 * 社交模块(第三批 3b 第 3 步,设计稿 docs/superpowers/specs/2026-10-22-daemon-module-design.md):CC 去邻居家串门。
 *
 * **开关就是 `social_enabled`**(连同它要的 `social_disclosure_policy`),不另加:一件事只有一个开关。改了开关要重启才生效,
 * `POST /v1/social/enable` 本来就回 `restart_required: true`。开着却没有便宜模型(cheapEval)⇒ **degraded**,写明原因。
 * 以前记的是 off,可 off 在「CC 现在怎么样」里是「主人关的」,那是假话。
 *
 * 路由:起来以后在 init 里挂上路由表里标了 `module: 'social'` 的那几条(./routes.ts),再把桌宠要的窄口 `socialView`
 * 交给 internal-api。只有 bootstrap 这一组的测试容器里没有 internal-api ⇒ 不给 `api`,不挂。
 *
 * 配对(`pairing`)**不在这里**:它看的是 `mailbox_relays`,不看 `social_enabled`,是刻意的(不开社交也能配对)。
 */
import type { DaemonModule, ModuleCtx } from '../../daemon/modules/container'
import type { InternalApi } from '../../daemon/internal-api/types'
import { wireSocial, type SocialDeps, type SocialWiring } from './wire-social'
import { socialRoutes } from './routes'

/** 社交关着 / 起失败时下游看到的形状。 */
export const INERT_SOCIAL: SocialWiring = {}

/** 社交模块对 internal-api 要的那几口(挂路由、交窄口)。 */
export type SocialApi = Pick<InternalApi, 'mount' | 'provide'>

export function socialModule(deps: SocialDeps, api?: (ctx: ModuleCtx) => SocialApi): DaemonModule<SocialWiring> {
  const cfg = deps.configuredAgent
  return {
    name: 'social',
    optional: true,
    enabled: () => !!cfg.social_enabled && !!cfg.social_disclosure_policy,
    init(ctx) {
      const w = wireSocial(deps)
      // 开关开着、披露策略也有,还是没接上 ⇒ 只剩「没有便宜模型」这一种(wireSocial 里记了一行 BOOT)
      const social = w.social
      if (!social) throw new Error('no cheap-eval model available from any registered provider')
      if (api) {
        const a = api(ctx)
        a.mount('social', socialRoutes({ social }))
        a.provide({ socialView: { activeVisit: () => social.activeVisit() } })
      }
      return w
    },
  }
}
