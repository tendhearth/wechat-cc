import type { DaemonModule } from '../../daemon/modules/container'
import type { InternalApiLifecycle } from '../../daemon/internal-api/lifecycle'
import { makeAccount } from './account'
import { accountRoutes } from './routes'

export function accountFeature(d: Parameters<typeof makeAccount>[0]): DaemonModule {
  return {
    name: 'account',
    needs: ['internal-api'],
    init(ctx) {
      const account = makeAccount(d)
      ctx.get<InternalApiLifecycle>('internal-api').mount('account', accountRoutes(account))
      ctx.own('stop', account.stop)
      ctx.interval('refresh', 15_000, account.refreshDue)
    },
  }
}
