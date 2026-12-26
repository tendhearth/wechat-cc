/**
 * internal-api daemon-control routes — the admin self-diagnosis / remediation
 * surface: live sessions, force-release, model get/set, restart, turn feed.
 * Split out of routes.ts; makeRoutes spreads this in. Handlers close over
 * `deps` only. Behavior verbatim from the original table. All admin-tier per
 * route-tiers.ts.
 */
import { type InternalApiDeps, type RouteTable } from './types'
import { loadAgentConfig, saveAgentConfig, modelForProvider, withModelForProvider } from '../../lib/agent-config'
import { isKnownProviderId, PROVIDER_IDS } from '../../lib/provider-ids'
import { CLI_SPECS, isCliId } from '../../domain/cli-upgrade/specs'

const KNOWN_PROVIDERS: ReadonlySet<string> = new Set(PROVIDER_IDS)
/** These providers omit the model on the next spawn when their CC pin is removed. */
const canFollowCliDefault = (provider: string) => provider === 'claude' || provider === 'codex'

/** POST /v1/selftest/converse's providerId — deliberately looser than
 *  KNOWN_PROVIDERS above (that list is /v1/model's closed provider-ids
 *  vocabulary; selftest just needs a syntactically sane registry key so a
 *  future provider doesn't need this file touched). */
const SELFTEST_PROVIDER_ID_RE = /^[a-z][a-z0-9._-]{0,63}$/

export function daemonControlRoutes(deps: InternalApiDeps): RouteTable {
  type SwitchState = { pending: true } | { error: 'model_resume_clear_failed' }
  const changes = new Map<string, SwitchState>()
  const changeKey = (provider: string, chatId?: string) => JSON.stringify([provider, chatId])
  async function catalog(provider: string) {
    try {
      const result = await deps.modelCatalog?.(provider)
      return result?.source === 'native' ? result : undefined
    } catch { return undefined }
  }

  return {
    // Live sessions for diagnosis — which (alias, provider, chat) sessions are
    // cached and when each was last used (idle/wedged inference). 503 until
    // bootstrap wires the lister.
    'GET /v1/sessions': () => {
      const sessions = deps.listSessions?.()
      if (sessions == null) return { status: 503, body: { error: 'sessions_not_wired' } }
      return { status: 200, body: { sessions:sessions.filter(s=>!s.alias.startsWith('companion:')) } }
    },

    // Admin remediation — force-release a (possibly wedged) session so the
    // next message in that chat spawns a fresh subprocess. Returns the live
    // session list AFTER the release as a built-in verification read-back.
    'POST /v1/sessions/release': async (_q, body) => {
      if (!deps.releaseSession) return { status: 503, body: { error: 'release_not_wired' } }
      const b = (body ?? {}) as { alias?: unknown; providerId?: unknown; chatId?: unknown }
      if (typeof b.alias !== 'string' || typeof b.providerId !== 'string' || typeof b.chatId !== 'string') {
        return { status: 400, body: { error: 'alias, providerId, chatId required (strings)' } }
      }
      // Was there actually a live session to release? Compute it from the
      // session list so the read-back is honest — a no-op release (already
      // gone / wrong key / pre-bootstrap) reports `released:false` instead of
      // a misleading `ok:true`, so the agent's self-heal verification is real.
      const before = deps.listSessions?.() ?? []
      const released = before.some(s => s.alias === b.alias && s.providerId === b.providerId && s.chatId === b.chatId)
      await deps.releaseSession({ alias: b.alias, providerId: b.providerId, chatId: b.chatId })
      return { status: 200, body: { ok: true, released, sessions: deps.listSessions?.()?.filter(s=>!s.alias.startsWith('companion:')) ?? null } }
    },

    'GET /v1/model': async (q, _body, caller) => {
      const cfg = loadAgentConfig(deps.stateDir)
      const requested = q.get('provider')
      if (requested && !KNOWN_PROVIDERS.has(requested)) return { status: 400, body: { error: 'unknown_provider' } }
      const settings = q.get('catalog') === '1' && caller?.origin === 'operator'
      const owner = settings && q.get('scope') === 'owner' ? deps.ownerModelSettings?.() : null
      if (settings && q.get('scope') === 'owner' && !owner) return { status: 404, body: { error: 'owner_conversation_unavailable' } }
      const provider = owner?.provider ?? (requested || cfg.provider)
      const solo = owner?.mode.kind === 'solo' ? owner.mode : null
      const polling = q.get('status') === '1'
      const models = settings && !polling ? await catalog(provider) : undefined
      const providers = settings && !owner && !polling ? deps.llmRegistered?.().filter(id => KNOWN_PROVIDERS.has(id)) : undefined
      const manualSetting = settings && !owner && deps.manualModelSetting?.(provider)
      const manual = manualSetting === 'fallback' ? !polling && !models : manualSetting
      const providerModel = modelForProvider(loadAgentConfig(deps.stateDir), provider) ?? null
      const envModel = provider === 'codex' ? process.env.CODEX_MODEL || undefined : undefined
      const inheritedModel = envModel ?? (settings && providerModel === null && isKnownProviderId(provider)
        ? deps.currentModelFor?.(provider) : undefined)
      const state = settings ? changes.get(changeKey(provider, solo ? owner?.chatId : undefined)) : undefined
      return { status: 200, body: {
        provider, model: solo ? solo.model ?? null : providerModel,
        ...(owner ? { scope: solo ? 'conversation' : 'owner-provider', chatId: owner.chatId, providerModel: providerModel ?? inheritedModel ?? null } : {}),
        ...(models ? { catalog: models } : {}),
        ...(providers ? { providers } : {}),
        ...(manual ? { manual: true } : {}),
        ...(settings && isCliId(provider) ? { cliLabel: CLI_SPECS[provider].label } : {}),
        ...(settings && inheritedModel ? { defaultModel: inheritedModel, ...(envModel ? { defaultSource: 'CODEX_MODEL' } : {}) } : {}),
        ...(settings && !solo && !canFollowCliDefault(provider) ? { canClear: false } : {}),
        ...(state ? { change: state } : {}),
      } }
    },

    'POST /v1/model': async (q, body, caller) => {
      const b = (body ?? {}) as { model?: unknown; provider?: unknown; scope?: unknown; chatId?: unknown }
      const desktop = caller?.origin === 'operator' && q.get('settings') === '1'
      const clear = desktop && b.model === null
      if (!clear && (typeof b.model !== 'string' || b.model.trim() === '')) {
        return { status: 400, body: { error: 'model required (non-empty string)' } }
      }
      const model = typeof b.model === 'string' ? b.model.trim() : undefined
      const provider = typeof b.provider === 'string' && b.provider.trim() ? b.provider.trim() : loadAgentConfig(deps.stateDir).provider
      const scope = desktop ? b.scope : undefined
      if (scope !== undefined && scope !== 'conversation' && scope !== 'owner-provider' && scope !== 'provider') {
        return { status: 400, body: { error: 'invalid_model_scope' } }
      }
      if (!KNOWN_PROVIDERS.has(provider) && scope !== 'conversation') {
        return { status: 400, body: { error: `unknown provider '${provider}'` } }
      }
      // Recheck the owner, provider and saved value after waiting for the native catalog.
      const readTarget = () => {
        const cfg = loadAgentConfig(deps.stateDir)
        const ownerScoped = scope === 'conversation' || scope === 'owner-provider'
        const owner = ownerScoped ? deps.ownerModelSettings?.() : null
        if (scope === 'provider') {
          if (b.provider !== provider || !deps.llmRegistered?.().includes(provider)) return null
        } else if (ownerScoped) {
          if (!owner || owner.chatId !== b.chatId || owner.provider !== provider || (owner.mode.kind === 'solo') !== (scope === 'conversation')) return null
          if (owner.mode.kind === 'solo') {
            const { chatId, mode } = owner
            if (!deps.setOwnerModel) return null
            return {
              model: mode.model, chatId,
              set: (pin: string | undefined) => deps.setOwnerModel!(chatId, { kind: 'solo', provider, ...(pin === undefined ? {} : { model: pin }) }),
            }
          }
        } else if (desktop && provider !== cfg.provider) return null
        return {
          model: modelForProvider(cfg, provider), chatId: undefined,
          set: (pin: string | undefined) => saveAgentConfig(deps.stateDir, withModelForProvider(loadAgentConfig(deps.stateDir), provider, pin)),
        }
      }
      let target = readTarget()
      if (!target) return { status: 409, body: { error: 'provider_changed' } }
      if (clear && scope !== 'conversation' && !canFollowCliDefault(provider)) return { status: 400, body: { error: 'model_required_by_provider' } }
      if (desktop && model !== undefined && model !== target.model) {
        const models = await catalog(provider)
        target = readTarget()
        if (!target) return { status: 409, body: { error: 'provider_changed' } }
        if (model !== target.model) {
          const manual = scope === 'provider' && !models && deps.manualModelSetting?.(provider)
          if (manual) {
            if (!/^[a-z0-9][a-z0-9._:/\[\]=,+-]{0,199}$/i.test(model)) return { status: 400, body: { error: 'invalid_model_id' } }
          } else if (!models || model === 'default' || !models.models.some(entry => entry.id === model)) {
            return { status: models ? 400 : 503, body: { error: models ? 'model_not_in_catalog' : 'model_catalog_unavailable' } }
          }
        }
      }
      if (model && (/\s/.test(model) || (!desktop && provider !== 'openai' && !/[0-9]/.test(model)))) {
        return { status: 400, body: { error: `invalid model id '${model}' — use a full versioned id (e.g. 'claude-opus-4-8'), not a bare alias` } }
      }
      const { chatId, model: oldPin, set } = target
      const key = changeKey(provider, chatId)
      const reply = { ok: true, provider, model: model ?? null }
      const existing = changes.get(key)
      if (existing && 'pending' in existing) return { status: 409, body: { error: 'model_change_pending' } }
      if (desktop && model === oldPin && !existing) return { status: 200, body: { ...reply, released: 0, forgotten: 0 } }

      const write = {
        save() { set(model); changes.set(key, { pending: true }) },
        rollback() {
          // The owner may have changed modes or another process may have edited the pin.
          // Restore only the value written by this request.
          if (chatId !== undefined) {
            const current = deps.ownerModelSettings?.()
            if (current?.chatId === chatId && current.mode.kind === 'solo' && current.mode.provider === provider && current.mode.model === model) set(oldPin)
          } else if (modelForProvider(loadAgentConfig(deps.stateDir), provider) === model) set(oldPin)
        },
        onFinish(error?: 'model_resume_clear_failed') {
          if (error) changes.set(key, { error })
          else changes.delete(key)
        },
      }
      const result = deps.changeModel
        ? await deps.changeModel({ providerId: provider, chatId }, write).catch((error: unknown) => {
          const code = error instanceof Error ? error.message : ''
          if (code === 'model_change_pending' || code === 'model_resume_clear_failed' || code === 'model_switch_unavailable') return { error: code }
          throw error
        })
        : (() => { write.save(); write.onFinish(); return { released: 0, forgotten: 0 } })()
      if ('error' in result) return { status: result.error === 'model_change_pending' ? 409 : 503, body: result }
      return { status: 200, body: { ...reply, ...result } }
    },

    // Admin remediation — graceful daemon restart. The trigger schedules the
    // shutdown+exit AFTER this response flushes; launchd/systemd respawns.
    'POST /v1/daemon/restart': () => {
      if (!deps.requestRestart) return { status: 503, body: { error: 'restart_not_wired' } }
      deps.requestRestart()
      return { status: 200, body: { ok: true, restarting: true } }
    },

    // Self-maintenance (spec 2026-09-18-self-maintenance §1) — spawn ONE
    // test conversation against a registered provider in a scratch
    // project, scoped so its wechat MCP can only ping (never send/broadcast
    // to the owner's real contacts). 503 until bootstrap wires the runner
    // (registry + mintSessionToken/invalidateSession all come from
    // bootstrap) — the deps.selftestConverse FIELD is wired unconditionally
    // in internal-api/module.ts (same as every other late-read field: the HTTP
    // port opens before bootstrap is up), so "field absent" alone doesn't
    // catch the pre-bootstrap window; the thunk returns `null` there
    // instead, and that maps to 503 too, same as the field being absent.
    // ok:false is a normal 200 — the failure lives in the body so a
    // maintainer/CLI can branch on it without special-casing transport
    // errors vs turn errors.
    'POST /v1/selftest/converse': async (_q, body) => {
      if (!deps.selftestConverse) return { status: 503, body: { error: 'selftest_not_wired' } }
      const b = (body ?? {}) as { providerId?: unknown; text?: unknown; resumeSessionId?: unknown }
      if (typeof b.providerId !== 'string' || !SELFTEST_PROVIDER_ID_RE.test(b.providerId)) {
        return { status: 400, body: { error: 'invalid_request' } }
      }
      if (typeof b.text !== 'string' || b.text.length === 0 || b.text.length > 4000) {
        return { status: 400, body: { error: 'invalid_request' } }
      }
      if (b.resumeSessionId !== undefined && (typeof b.resumeSessionId !== 'string' || b.resumeSessionId.length > 500)) {
        return { status: 400, body: { error: 'invalid_request' } }
      }
      const result = await deps.selftestConverse({
        providerId: b.providerId,
        text: b.text,
        ...(typeof b.resumeSessionId === 'string' ? { resumeSessionId: b.resumeSessionId } : {}),
      })
      if (result === null) return { status: 503, body: { error: 'selftest_not_wired' } }
      return { status: 200, body: result }
    },

    // 外部 agent CLI 自动升级(2026-10-04,docs/maintainer/cli-auto-upgrade.md)——`wechat-cc cli upgrade|rollback`
    // 走这两条(operator 凭据)。照样只在空闲时动手(不空闲 ⇒ 200 + result:'not_idle'),同一时刻只做一件
    // (⇒ result:'busy');升级后自检、不过就退回,都在这一次请求里做完,所以可能要几分钟。
    'POST /v1/cli/upgrade': async (_q, body) => {
      if (!deps.cliUpgrade) return { status: 503, body: { error: 'cli_upgrade_not_wired' } }
      const b = (body ?? {}) as { name?: unknown; force?: unknown }
      if (!isCliId(b.name)) return { status: 400, body: { error: 'invalid_request', hint: 'name: claude | codex | cursor | agy' } }
      // 手动升级之前先查一次最新(手动时主人想要的是「现在就看看有没有新的」)。
      await deps.cliUpgrade.check(b.name, 'manual')
      const outcome = await deps.cliUpgrade.upgrade(b.name, { source: 'manual', force: b.force === true })
      return { status: 200, body: { outcome, status: deps.cliUpgrade.status().clis.find(c => c.id === b.name) ?? null } }
    },
    'POST /v1/cli/rollback': async (_q, body) => {
      if (!deps.cliUpgrade) return { status: 503, body: { error: 'cli_upgrade_not_wired' } }
      const b = (body ?? {}) as { name?: unknown }
      if (!isCliId(b.name)) return { status: 400, body: { error: 'invalid_request', hint: 'name: claude | codex | cursor | agy' } }
      const outcome = await deps.cliUpgrade.rollback(b.name)
      return { status: 200, body: { outcome, status: deps.cliUpgrade.status().clis.find(c => c.id === b.name) ?? null } }
    },

    // Per-turn outcome feed for diagnosis. With chatId → that chat's turns
    // newest-first ("why did chat X stop replying"); without → the daemon's
    // recent turns across all chats. limit defaults to 50, clamped to 500.
    'GET /v1/turns': (q) => {
      if (!deps.turns) return { status: 503, body: { error: 'turns_not_wired' } }
      const chatId = q.get('chatId') ?? undefined
      const rawLimit = Number(q.get('limit') ?? '50')
      const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(1, Math.trunc(rawLimit)), 500) : 50
      const turns = chatId
        ? deps.turns.recentForChat(chatId, limit)
        : deps.turns.recent(limit)
      return { status: 200, body: { turns } }
    },
  }
}
