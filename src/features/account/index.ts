import type { DaemonModule } from '../../daemon/modules/container'
import type { InternalApiLifecycle } from '../../daemon/internal-api/lifecycle'
import type { JoinedAccount } from '../../ports/joined-account'
import { makeAccount } from './account'
import { accountRoutes } from './routes'

export interface AccountJoinPort extends JoinedAccount { enabled: boolean }

export function accountFeature(d: Parameters<typeof makeAccount>[0]): DaemonModule<AccountJoinPort> {
  return {
    name: 'account',
    needs: ['internal-api'],
    ports: { 'account.joined': value => value },
    init(ctx) {
      const account = makeAccount(d)
      ctx.get<InternalApiLifecycle>('internal-api').mount('account', accountRoutes(account))
      ctx.own('stop', account.stop)
      const { joinedBinding, withJoinedBinding, onJoinedBindingChange } = account
      return { enabled: d.enabled === true, joinedBinding, withJoinedBinding, onJoinedBindingChange }
    },
  }
}
