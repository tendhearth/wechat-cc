/**
 * 「谁来做」:读每件活由哪个 AI 做,改一件。只有主人:桌面(operator)和配对手机(device,含当手的电脑转过来的)。
 * 改完回整份,画面照着重画。改的是设置 ⇒ 和 config_set 一样留一行 config_changed。
 */
import { ASSIGNMENT_JOBS, type AssignmentJobId, type AssignmentsPort } from '../../ports/assignments'
import { makeEventsStore } from '../events/store'
import type { InternalApiDeps, RouteHandler, RouteTable } from './types'

const MODEL_ID = /^[A-Za-z0-9._/:[\]-]{1,120}$/
const err = (error: string, status: number) => ({ status, body: { ok: false, error } })

export function assignmentsRoutes(deps: Pick<InternalApiDeps, 'assignments' | 'db'>): RouteTable {
  const guarded = (run: (port: AssignmentsPort, body: unknown) => ReturnType<RouteHandler>): RouteHandler => async (_q, body, caller) => {
    if (caller?.tier !== 'admin' || !['operator', 'device'].includes(caller.origin)) return err('forbidden', 403)
    if (!deps.assignments) return err('assignments_not_wired', 503)
    try { return await run(deps.assignments, body) } catch { return err('unavailable', 503) }
  }
  return {
    'GET /v1/assignments': guarded(port => ({ status: 200, body: { ok: true, rows: port.view() } })),
    'POST /v1/assignments': guarded(async (port, body) => {
      if (!body || typeof body !== 'object' || Array.isArray(body)) return err('invalid', 400)
      const b = body as Record<string, unknown>, { job, provider, model = null } = b
      if (Object.keys(b).some(k => !['job', 'provider', 'model'].includes(k)) || !(ASSIGNMENT_JOBS as readonly unknown[]).includes(job)) return err('invalid', 400)
      if (provider !== null && typeof provider !== 'string') return err('invalid', 400)
      if (model !== null && (job !== 'chat' || provider === null || typeof model !== 'string' || !MODEL_ID.test(model))) return err('invalid', 400)
      const failed = await port.set(job as AssignmentJobId, provider, model as string | null)
      if (failed) return err(failed, failed === 'unknown_provider' ? 400 : failed === 'no_owner_chat' ? 404 : 503)
      try { if (deps.db) await makeEventsStore(deps.db, '_operator').append({ kind: 'config_changed', trigger: 'assignments', reasoning: `${String(job)} → ${provider ?? 'auto'}${model ? ` · ${String(model)}` : ''}` }) } catch { /* 留痕尽力而为,改已经生效 */ }
      return { status: 200, body: { ok: true, rows: port.view() } }
    }),
  }
}
