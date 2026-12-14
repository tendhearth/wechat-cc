import type { StandingGoalAction } from '@wechat-cc/protocol'
import type { RouteHandler, RouteTable } from '../../daemon/internal-api/types'
import { GoalError } from './store'
import type { GoalService } from './service'

export function goalRoutes(service: GoalService): RouteTable {
  const route = (fn: (owner: string, q: URLSearchParams, body: Record<string, unknown>, phone: boolean) => unknown): RouteHandler => (q, body, caller) => {
    const owner = service.owner()
    const phone = !!owner && caller?.origin === 'device' && caller.client === 'app' && !!caller.deviceId && service.pairedDevice?.(caller.deviceId, owner) === true
    const desktop = caller?.origin === 'operator' && !caller.client
    if (!owner || caller?.tier !== 'admin' || (!desktop && !phone)) return {status:403, body:{error:'forbidden'}}
    try {
      if (phone && !service.enabled()) throw new GoalError('standing_goals_off')
      return { status: 200, body: fn(owner, q, body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : {}, phone) }
    } catch (err) {
      if (!(err instanceof GoalError)) throw err
      const status = err.code === 'goal_not_found' ? 404 : err.code === 'invalid_goal' ? 400 : 409
      return { status, body: {error: err.code, ...(err.latest ? {goal: service.present(err.latest)} : {})} }
    }
  }
  return {
    'GET /v1/standing-goals': route((owner, q, _b, phone) => {
      const cursor = Number(q.get('cursor'))
      const filter = {after: Number.isSafeInteger(cursor) && cursor > 0 ? cursor : undefined,
        projectId: q.get('projectId') ?? undefined, state: q.get('state') ?? undefined}
      if (!phone) return service.list(owner, filter)
      const page = service.store.rowsPage(owner, {...filter, limit:30, newest:true})
      const projects = new Map(service.projects().map(project => [project.id,project.name]))
      return {nextCursor:page.nextCursor, goals:page.rows.map(row => {
        const goal = service.present(service.store.view(row))
        return {id:goal.id, matterId:goal.matterId, title:goal.definition.title, state:goal.state,
          reason:goal.reason, project:projects.get(row.project_id) ?? '', updatedAt:row.updated_at}
      })}
    }),
    'GET /v1/standing-goal': route((owner, q, _b, phone) => {
      const requestId = q.get('requestId')
      if (requestId !== null) return {goal: service.store.operationReceipt(owner, q.has('id') ? Number(q.get('id')) : null, requestId)}
      const goal = q.has('matterId') ? service.store.find(owner, q.get('matterId')!) : service.store.row(Number(q.get('id')))
      if (!goal || goal.owner !== owner) throw new GoalError('goal_not_found')
      return {
        goal: service.present(service.store.view(goal)), receipt: service.store.receipt(goal.id),
        ...(phone ? {decision: service.store.decision(goal), project: service.projects().find(p => p.id === goal.project_id)?.name} : {}),
      }
    }),
    'POST /v1/standing-goal/draft': route((_owner, _q, b) => service.draft(b.original, b.projectId)),
    'POST /v1/standing-goal/create': route((owner, _q, b, phone) => ({goal: service.create(owner, phone ? 'app' : 'desktop', b)})),
    'POST /v1/standing-goal/update': route((owner, _q, b) => ({goal: service.update(owner, b)})),
    'POST /v1/standing-goal/control': route((owner, _q, b, phone) => {
      if (phone && b.action === 'reconcile') throw new GoalError('invalid_goal')
      return {goal: service.control(owner, b, b.action as StandingGoalAction)}
    }),
    'POST /v1/standing-goal/decide': route((owner, _q, b) => ({goal: service.decide(owner, b)})),
  }
}
