/**
 * 社交模块自己挂的路由(架构终态 A5):路由表里标了 `module: 'social'` 的那几条 —— 现在只有串门。
 * 模块关着 / 坏了 / 还没挂上,路由层的模块门回 module_off / module_degraded / module_starting,
 * 所以这里拿到的 `social` 一定是接上了的,处理器里不写「没接线」的分支。
 *
 * 不标模块的那几条(关系视图、社交总开关、入站开关)不在这里:社交关着时它们照样要能用,留在
 * daemon/internal-api/routes-social.ts。
 */
// 只要 RouteTable 这个类型(types.ts 里的),同画室:不引 internal-api/lifecycle。
import type { RouteTable } from '../../daemon/internal-api/types'
import type { SocialService } from './wire-social'

export interface SocialRoutesDeps {
  social: Pick<SocialService, 'startVisit'>
}

export function socialRoutes({ social }: SocialRoutesDeps): RouteTable {
  return {
    // 串门(桌面「认识的人」里的按钮)。整趟要跑两三分钟(6-7 次模型调用),
    // 不等 —— 起跑就回,结果经微信 + 日志(journal)到主人手里。
    'POST /v1/social/visit': async (_q, body) => {
      const target = ((body ?? {}) as { target?: unknown }).target
      if (target !== undefined && (typeof target !== 'string' || target === '')) return { status: 400, body: { error: 'bad_target' } }
      void social.startVisit(target as string | undefined).catch(() => { /* 失败已在 wire-visit 记日志 */ })
      return { status: 200, body: { ok: true, started: true } }
    },
  }
}
