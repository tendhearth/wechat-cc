import type { StandingGoalAction } from '@wechat-cc/protocol'
import type { RouteHandler, RouteTable } from '../../daemon/internal-api/types'
import { GoalError } from './store'
import type { GoalService } from './service'

export function goalRoutes(service: GoalService): RouteTable {
  const route = (fn: (owner: string, q: URLSearchParams, body: Record<string, unknown>) => unknown): RouteHandler => (q, body, caller) => {
    const owner = service.owner()
    if (!owner || caller?.tier !== 'admin' || caller.origin !== 'operator' || caller.client) {
      return { status: 403, body: {error: 'forbidden'} }
    }
    try {
      return { status: 200, body: fn(owner, q, body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : {}) }
    } catch (err) {
      if (!(err instanceof GoalError)) throw err
      const status = err.code === 'goal_not_found' ? 404 : err.code === 'invalid_goal' ? 400 : 409
      return { status, body: {error: err.code, ...(err.latest ? {goal: err.latest} : {})} }
    }
  }
  return {
    'GET /v1/standing-goals': route((owner, q) => service.list(owner, {
      after: Number(q.get('cursor')) || 0, projectId: q.get('projectId') ?? undefined, state: q.get('state') ?? undefined,
    })),
    'GET /v1/standing-goal': route((owner, q) => {
      const requestId = q.get('requestId')
      if (requestId !== null) return {goal: service.store.operationReceipt(owner, Number(q.get('id')), requestId)}
      const goal = q.has('matterId') ? service.store.find(owner, q.get('matterId')!) : service.store.row(Number(q.get('id')))
      if (!goal || goal.owner !== owner) throw new GoalError('goal_not_found')
      return {goal: service.present(service.store.view(goal)), receipt: service.store.receipt(goal.id)}
    }),
    'POST /v1/standing-goal/create': route((owner, _q, b) => ({goal: service.create(owner, 'desktop', b)})),
    'POST /v1/standing-goal/update': route((owner, _q, b) => ({goal: service.update(owner, b)})),
    'POST /v1/standing-goal/control': route((owner, _q, b) => ({goal: service.control(owner, b, b.action as StandingGoalAction)})),
  }
}
