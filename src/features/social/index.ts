/**
 * 社交 —— 一个功能一个目录(架构终态 A5)。现在只剩一件事:CC 去随包发的邻居家串门,回来讲给主人听、寄一张明信片。
 * 和别人家 CC 之间的那些(笔友来信、心愿、介绍、去别人家串门)2026-12-25 删了,一直没人用。
 *
 *  - `wire-visit.ts`:一趟串门怎么走;`wire-social.ts`:把它接到模型、背包和「告诉主人」上;`social-module.ts`:模块
 *    (`social`,开关就是 social_enabled);`postcard-proposal.ts`:见闻和明信片一起寄出去;`visit-command.ts`:微信里那句话的解析;
 *  - `social-tell.ts`:告诉主人一句,过 CC 开口那道门(配对的结果也用它);
 *  - `routes.ts`:路由表里标了 `module: 'social'` 的那几条,模块自己挂;
 *  - 这个文件:模块清单 + 外面要用的几样(命令解析、类型、配对要的「告诉主人」)。
 *
 * 有意不在这里的(见 docs/architecture-end-state-2026-10-25.md 进度表「A5 · 社交」那一行):
 *  - A2A 传输(`adapters/a2a`、bootstrap 里的 a2a registry / client / server)—— 手(乙)、终端会话远程、delegate、
 *    `wechat-cc agent` 都在用,不是社交独有;
 *  - 配对(`app/pairing.ts`、`bootstrap/wire-pairing.ts`、`/v1/pair/*`)和它用的信箱底子(`adapters/mailbox`)——
 *    开关是 mailbox_relays 不是 social_enabled,CLI(`wechat-cc pair`)也直接用;
 *  - 关系视图 / 社交总开关 / 入站开关三条路由 —— 社交关着也要能用,留在 internal-api。
 */
import type { DaemonModule, EnabledCtx, ModuleCtx } from '../../daemon/modules/container'
import { liftModule } from '../../daemon/modules/lift'
import { socialModule, type SocialApi } from './social-module'
import type { SocialDeps } from './wire-social'

export { INERT_SOCIAL, type SocialApi } from './social-module'
export type { SocialDeps, SocialWiring, SocialService, SocialLog } from './wire-social'
// 微信命令的解析(命令表在 daemon/wiring/command-router.ts)
export { parseVisitCommand } from './visit-command'
// 配对成了 / 失败时告诉主人一句(bootstrap/wire-pairing.ts),和社交通知同一道门
export { makeTellOwnerAs, type TellOwnerDeps } from './social-tell'

export interface SocialFeatureOpts {
  /** 外面那一层(bootstrap 那一组)给的上游;有 internal-api 时要把它也写上(挂路由用)。 */
  needs: readonly string[]
  /** 从上游算出社交要的东西(开关读的配置快照也在里面)。 */
  deps: (up: EnabledCtx) => SocialDeps
  /** 挂路由 + 交窄口的那几口;只有 bootstrap 这一组的测试容器里没有 internal-api ⇒ 不给,不挂。 */
  api?: (ctx: ModuleCtx) => SocialApi
}

export function socialFeature(o: SocialFeatureOpts): DaemonModule {
  return liftModule({ name: 'social', needs: o.needs }, (up) => socialModule(o.deps(up), o.api))
}
