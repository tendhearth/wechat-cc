import type { AccountAction, AccountStatus } from '@wechat-cc/protocol/desktop-api'
import type { RouteHandler, RouteTable } from '../../daemon/internal-api/types'
import type { Account } from './account'

function operatorOnly(action: (attemptId?: string) => AccountStatus | AccountAction | Promise<AccountAction>): RouteHandler {
  return async (query, _body, caller) => {
    if (caller?.origin !== 'operator') return { status: 403, body: { error: 'route_not_allowed' } }
    return { status: 200, headers: { 'cache-control': 'no-store' }, body: await action(query.get('attempt') ?? undefined) }
  }
}

export function accountRoutes(account: Account): RouteTable {
  return {
    'GET /v1/account': operatorOnly(account.status),
    'POST /v1/account/login': operatorOnly(account.login),
    'POST /v1/account/login/cancel': operatorOnly(account.cancel),
    'POST /v1/account/logout': operatorOnly(account.logout),
    'POST /v1/account/join': operatorOnly(account.join),
  }
}
