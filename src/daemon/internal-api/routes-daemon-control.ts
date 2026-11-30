/**
 * internal-api daemon-control routes — the admin self-diagnosis / remediation
 * surface: live sessions, force-release, model get/set, restart, turn feed.
 * Split out of routes.ts; makeRoutes spreads this in. Handlers close over
 * `deps` only. Behavior verbatim from the original table. All admin-tier per
 * route-tiers.ts.
 */
import { type InternalApiDeps, type RouteTable } from './types'
import { loadAgentConfig, saveAgentConfig, activeModel, withActiveModel, modelForProvider, withModelForProvider } from '../../lib/agent-config'
import { PROVIDER_IDS } from '../../lib/provider-ids'
import { CLI_SPECS, isCliId } from '../../domain/cli-upgrade/specs'

/** provider ids /v1/model accepts in its optional `provider` field. Mirrors
 *  the switch inside modelForProvider/withModelForProvider — anything else
 *  would silently land in `model` (claude/codex's shared field) with a
 *  confirming read-back, which is exactly the lie this guard exists to stop. */
const KNOWN_PROVIDERS: ReadonlySet<string> = new Set(PROVIDER_IDS)
/** These providers omit the model on the next spawn when their CC pin is removed. */
const canFollowCliDefault = (provider: string) => provider === 'claude' || provider === 'codex'

/** POST /v1/selftest/converse's providerId — deliberately looser than
 *  KNOWN_PROVIDERS above (that list is /v1/model's closed provider-ids
 *  vocabulary; selftest just needs a syntactically sane registry key so a
 *  future provider doesn't need this file touched). */
const SELFTEST_PROVIDER_ID_RE = /^[a-z][a-z0-9._-]{0,63}$/

export function daemonControlRoutes(deps: InternalApiDeps): RouteTable {
  async function catalog(provider: string) {
    try { return await deps.modelCatalog?.(provider) } catch { return undefined }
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

    // Current pinned agent model (read-back companion to POST /v1/model).
    // `?provider=<id>` asks for THAT provider's model — the caller's own
    // (wechat-mcp model_get passes WECHAT_PARTICIPANT_TAG), so an /api or
    // /agy chat gets its own answer instead of the global default's.
    'GET /v1/model': async (q, _body, caller) => {
      const cfg = loadAgentConfig(deps.stateDir)
      const requested = q.get('provider')
      if (requested && !KNOWN_PROVIDERS.has(requested)) return { status: 400, body: { error: `unknown provider '${requested}'` } }
      const provider = requested || cfg.provider
      const settings = q.get('catalog') === '1' && caller?.origin === 'operator'
      const models = settings ? await catalog(provider) : undefined
      return { status: 200, body: {
        provider, model: (requested ? modelForProvider(cfg, provider) : activeModel(cfg)) ?? null,
        ...(models ? { catalog: models } : {}),
        ...(settings && isCliId(provider) ? { cliLabel: CLI_SPECS[provider].label } : {}),
        ...(settings && !canFollowCliDefault(provider) ? { canClear: false } : {}),
      } }
    },

    // Admin remediation — switch the pinned model. Takes effect on the next
    // session spawn per chat: the live sessions of that provider are released
    // AND their resume rows dropped, so the next spawn is a cold start that
    // uses the selected model. Returns the persisted model plus `released` / `forgotten` counts as a read-back.
    'POST /v1/model': async (q, body, caller) => {
      const b = (body ?? {}) as { model?: unknown; provider?: unknown }
      const desktop = caller?.origin === 'operator' && q.get('settings') === '1'
      const clear = desktop && b.model === null
      if (!clear && (typeof b.model !== 'string' || b.model.trim() === '')) {
        return { status: 400, body: { error: 'model required (non-empty string)' } }
      }
      const model = typeof b.model === 'string' ? b.model.trim() : undefined
      // Optional target provider. 主人在 /api 对话里说「换模型」,改的必须是
      // openai 的字段,不是全局默认 provider 的 —— 老行为(无 provider)保留给
      // 桌面/控制台那些本来就是在改全局默认的调用方。
      const provider = typeof b.provider === 'string' && b.provider.trim() !== '' ? b.provider.trim() : undefined
      if (provider !== undefined && !KNOWN_PROVIDERS.has(provider)) {
        return { status: 400, body: { error: `unknown provider '${provider}'` } }
      }
      let cfg = loadAgentConfig(deps.stateDir)
      const effectiveProvider = provider ?? cfg.provider
      if (clear && !canFollowCliDefault(effectiveProvider)) return { status: 400, body: { error: 'model_required_by_provider' } }
      // Reject obvious bare aliases — a model id with no version digit (e.g.
      // 'opus', 'sonnet') gets mis-resolved by the CLI and 404s EVERY turn (the
      // 2026-05-08 incident this guard exists to prevent). DELIBERATELY
      // permissive on charset: real ids vary wildly across providers and
      // gateways — claude-opus-4-8[1m], anthropic/claude-opus-4, o3,
      // gpt-5.3-codex, us.anthropic.claude-opus-4-8-v1:0.
      // WeChat requires a versioned native id. OpenAI-compatible gateways own
      // their ids (Kimi-Code / DeepSeek / GLM-FLASH can be complete model ids).
      // Whitespace is rejected too. An allowlist would rot as models ship.
      if (model && (/\s/.test(model) || (effectiveProvider !== 'openai' && !/[0-9]/.test(model)))) {
        // The desktop may use an alias only when the native picker actually offers it.
        const native = desktop && model !== 'default' && !/\s/.test(model) && (await catalog(effectiveProvider))?.models.some(entry => entry.id === model)
        if (!native) return {
          status: 400,
          body: { error: `invalid model id '${model}' — use a full versioned id (e.g. 'claude-opus-4-8'), not a bare alias` },
        }
        cfg = loadAgentConfig(deps.stateDir)
      }
      if (desktop && effectiveProvider !== cfg.provider) return { status: 409, body: { error: 'provider_changed' } }
      // Write the field the target provider reads — writing `model` for a
      // cursor daemon would be a silent no-op with a falsely-confirming read-back.
      const updated = provider !== undefined ? withModelForProvider(cfg, provider, model) : withActiveModel(cfg, model)
      saveAgentConfig(deps.stateDir, updated)
      deps.cancelProviderPreparations?.(effectiveProvider)
      // 放掉活 session 还不够:会话存档(sessions 表,7 天)会让下一次 spawn 走 resume,
      // 而 resume 出来的会话沿用它开张时的模型(ACP session/load 不带模型,claude/codex
      // 接的是同一条线)—— 于是"换了模型"在续接的对话上是个空操作。把该 provider 的存档
      // 行删掉,下一次 spawn 冷启动,模型才真的钉得上。代价是那些对话的上下文不再续接。
      let forgotten = 0
      if (deps.forgetProviderSessions) {
        try { forgotten = deps.forgetProviderSessions(effectiveProvider) } catch { /* best effort */ }
      }
      // 主人说「切到 opus5」,期待的是下一句就在 opus5 上。session 缓存键是
      // (provider, alias, chat),不放掉旧 session 它就一直拿着旧模型 ——
      // 「改了但没生效」比「没改」更糟。把该 provider 的活 session 全释放,
      // 下一条入站重新 spawn(currentModelFor 的 mtime 缓存会读到新值)。
      let released = 0
      if (deps.listSessions && deps.releaseSession) {
        const release = deps.releaseSession
        const sessions = (deps.listSessions() ?? []).filter(s => s.providerId === effectiveProvider)
        const results = await Promise.allSettled(sessions.map(async ({ alias, providerId, chatId }) => release({ alias, providerId, chatId })))
        released = results.filter(result => result.status === 'fulfilled').length
      }
      // Read back from the just-persisted value (saveAgentConfig throws on write
      // failure, so reaching here means it landed) — no second disk round-trip.
      return { status: 200, body: { ok: true, provider: effectiveProvider, model: (provider !== undefined ? modelForProvider(updated, provider) : activeModel(updated)) ?? null, released, forgotten } }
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
