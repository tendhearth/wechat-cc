import type { DaemonModule } from '../modules/container'
import type { Foundation } from '../foundation'
import type { Bootstrap } from '../bootstrap/types'
import type { InternalApiLifecycle } from '../internal-api/lifecycle'
import { startQuotaReport } from './report-home'
import { makeSubscriptionQuota } from './service'

/** 订阅额度:只给「CC 的连接」显示(service.ts);这台是手就把自己的读数报给家里(report-home.ts)。 */
export function subscriptionQuotaModule(f: Pick<Foundation, 'stateDir' | 'aimeterPath'>): DaemonModule<null> {
  return {
    name: 'subscription-quota',
    needs: ['internal-api', 'bootstrap'],
    optional: true,
    init(ctx) {
      const { aimeterPath } = f
      const quota = makeSubscriptionQuota({ stateDir: f.stateDir, ...(aimeterPath ? { aimeterPath } : {}) })
      ctx.get<InternalApiLifecycle>('internal-api').provide({ subscriptionQuota: quota })
      const hand = ctx.get<Bootstrap>('bootstrap').yiHand
      if (hand && aimeterPath) {
        let stop: (() => void) | undefined
        ctx.onStart('report-home', () => { stop = startQuotaReport({ hand, aimeterPath, readings: quota.local }) })
        ctx.own('report-home', () => stop?.())
      }
      return null
    },
  }
}
