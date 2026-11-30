import { phoneJoinHttpError, resolvePhoneJoin, type PhoneJoinApprovals } from '../../lib/phone-join-approval'
import type { InternalApiDeps, RouteHandler, RouteTable } from './types'

export function phoneJoinRoutes(deps: Pick<InternalApiDeps, 'phoneJoinApprovals'>): RouteTable {
  const operatorOnly = (handle: (approvals: PhoneJoinApprovals, body: unknown) => ReturnType<RouteHandler>): RouteHandler =>
    (_query, body, caller) => {
      if (caller?.origin !== 'operator' || caller.tier !== 'admin') {
        return { status: 403, body: { error: 'forbidden' } }
      }
      const approvals = deps.phoneJoinApprovals?.()
      return approvals ? handle(approvals, body) : phoneJoinHttpError('join_unavailable')
    }

  return {
    'GET /v1/account/phone-joins': operatorOnly(approvals => ({
      status: 200, body: approvals.pending(), headers: { 'cache-control': 'no-store' },
    })),
    'POST /v1/account/phone-joins/resolve': operatorOnly(resolvePhoneJoin),
  }
}
