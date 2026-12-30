/**
 * 「谁来做」:读每件活由哪个 AI 做,改一件。只有主人:桌面(operator)和配对手机(device,含当手的电脑转过来的)。
 * job 之外还有两样底:`default`(默认的那家)和 `model`(某一家平时用哪个模型;检查和切换全走 POST /v1/model 那一份)。
 * 改完回整份,画面照着重画。改的是设置 ⇒ 和 config_set 一样留一行 config_changed。
 */
import { ASSIGNMENT_JOBS, type AssignmentJobId, type AssignmentsPort } from '../../ports/assignments'
import { makeEventsStore } from '../events/store'
import type { InternalApiDeps, RouteHandler, RouteTable } from './types'

const MODEL_ID = /^[A-Za-z0-9._/:[\]-]{1,120}$/
const err = (error: string, status: number) => ({ status, body: { ok: false, error } })

export function assignmentsRoutes(deps: Pick<InternalApiDeps, 'assignments' | 'db'>, setModel?: RouteHandler): RouteTable {
  const whole = (port: AssignmentsPort) => ({ status: 200, body: { ok: true, rows: port.view(), base: port.base() } })
  const changed = async (what: string) => { try { if (deps.db) await makeEventsStore(deps.db, '_operator').append({ kind: 'config_changed', trigger: 'assignments', reasoning: what }) } catch { /* 审计失败不挡改动 */ } }
  const guarded = (run: (port: AssignmentsPort, body: unknown) => ReturnType<RouteHandler>): RouteHandler => async (_q, body, caller) => {
    if (caller?.tier !== 'admin' || !['operator', 'device'].includes(caller.origin)) return err('forbidden', 403)
    if (!deps.assignments) return err('assignments_not_wired', 503)
    try { return await run(deps.assignments, body) } catch { return err('unavailable', 503) }
  }
  return {
    'GET /v1/assignments': guarded(whole),
    'POST /v1/assignments': guarded(async (port, body) => {
      if (!body || typeof body !== 'object' || Array.isArray(body)) return err('invalid', 400)
      const b = body as Record<string, unknown>, { job, provider, model = null } = b
      if (Object.keys(b).some(k => !['job', 'provider', 'model'].includes(k))) return err('invalid', 400)
      if (job === 'default') {
        if (typeof provider !== 'string' || model !== null) return err('invalid', 400)
        const failed = await port.setDefault(provider)
        if (failed) return err(failed, failed === 'unknown_provider' ? 400 : 503)
        await changed(`default → ${provider}`)
        return whole(port)
      }
      if (job === 'model') {
        if (typeof provider !== 'string' || (model !== null && (typeof model !== 'string' || !MODEL_ID.test(model)))) return err('invalid', 400)
        if (!setModel) return err('model_not_wired', 503)
        const set = await setModel(new URLSearchParams({ settings: '1' }), { provider, model, scope: 'provider' }, { origin: 'operator', tier: 'admin' })
        if (set.status !== 200) return err(String((set.body as { error?: unknown }).error ?? 'unavailable'), set.status)
        await changed(`${provider} model → ${String(model ?? 'default')}`)
        return whole(port)
      }
      if (!(ASSIGNMENT_JOBS as readonly unknown[]).includes(job)) return err('invalid', 400)
      if (provider !== null && typeof provider !== 'string') return err('invalid', 400)
      if (model !== null && (job !== 'chat' || provider === null || typeof model !== 'string' || !MODEL_ID.test(model))) return err('invalid', 400)
      const failed = await port.set(job as AssignmentJobId, provider, model as string | null)
      if (failed) return err(failed, failed === 'unknown_provider' ? 400 : failed === 'no_owner_chat' ? 404 : 503)
      await changed(`${String(job)} → ${provider ?? 'auto'}${model ? ` · ${String(model)}` : ''}`)
      return whole(port)
    }),
  }
}
