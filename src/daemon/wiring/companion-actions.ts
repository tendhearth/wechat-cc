/**
 * 主动找主人那一拍的候选里,还在组装这一层的那一个:串门(从 tick-push.ts 原样搬出,A5「陪伴候选」贡献点)。
 * 打猎在 src/features/hunt,问候跟着陪伴引擎进了 src/features/companion(gap-action.ts)。串门读的是 bootstrap 里的社交
 * (`boot.social`),等社交把它交成自己的候选再挪过去。
 * 档位规则与 domain/companion-plan 的 computeCandidates 逐条一致(companion-actions.test 对照);执行的内容与搬家前逐字一致
 * (先登记再出门、网络守护拒了只撤这一次登记)。登记在 tick-bodies.ts,顺序就是候选与回退的顺序。
 */
import type { CompanionAction, TickDeps } from '../../features/companion'
import { NETWORK_UNPROTECTED_REASON } from '../../lib/network-gate'

/**
 * 串门(2026-09-03,domain/visit.ts):伙伴自己的社交,一天一次。只有主人那个聊天、社交接上了才是候选。
 *
 * 不走 dispatchToChat:串门不是一次 agent turn(不带工具、不进会话),它有自己的 eval 链;这里只做登记 + 出门。
 * 去哪家由 startVisit() 自己挑(随包发的邻居,domain/neighbors.ts)。
 */
export function visitAction(deps: TickDeps): CompanionAction {
  const socialWired = () => !!deps.boot.social
  return {
    id: 'visit',
    needsWechat: false,
    speakLevel: (c) => !c.isOwnerChat || !socialWired() ? null : (c.level === 'off' ? 'off' : (c.prefs.visit !== false ? 'low' : 'off')),
    async run({ chatId, nowIso }) {
      const visit = deps.boot.social
      if (!visit) return false
      // 先登记再出门(at-most-once,同打猎):出门一半 daemon 重启,不该
      // 下一拍再出一次门 —— 两趟串门比一趟没出门的观感差得多。
      const ticket = deps.careLedger.claimVisit(chatId, nowIso)
      const r = await visit.startVisit()
      // 评审 #193 P2-3:开场那句的模型调用被网络守护拒了 —— 没出门,这趟不算。只撤这一次登记
      // (第二轮 #194):期间主人来信清零、别的登记都留着。
      if (!r.ok && r.reason === NETWORK_UNPROTECTED_REASON) {
        deps.careLedger.unclaim(chatId, ticket)
        return 'refused'
      }
      deps.log('VISIT', r.ok ? `tick: 出门了 visit=${r.id} → ${r.channel}` : `tick: 没出得了门 reason=${r.reason}`)
      return r.ok
    },
  }
}
