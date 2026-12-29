/**
 * Bare delegate providers + one-shot dispatch (RFC 03 P4).
 *
 * Constructed separately from the registry's main providers because they
 * intentionally have NO mcpServers configured: a delegated peer must not
 * have access to wechat tools (would let it pretend to reply directly to
 * the user) or its own delegate-mcp (would allow recursion). Recursion
 * prevention is structural here, not counter-based.
 *
 * Each delegate call spawns a fresh thread; SessionManager isn't involved
 * because these are throwaway one-shot consultations.
 */
import { withNetworkGate } from '../../app/provider-registry'
import { assertCallAllowed } from '../../lib/network-gate'
import { createClaudeAgentProvider } from '../../adapters/executors/claude/claude-agent-provider'
import { createCodexChatProvider } from '../../adapters/executors/codex/codex-chat-provider'
import { createOpenAiAgentProvider } from '../../adapters/executors/openai/openai-agent-provider'
import { createApiModel } from '../../adapters/executors/openai/api-model'
import { createMcpToolBridge } from '../../adapters/executors/openai/openai-mcp-bridge'
import { collectTurn, type AgentEvent, type AgentProvider } from '../../ports/agent-provider'
import type { Options } from '@anthropic-ai/claude-agent-sdk'
import { executorCredential, executorMissingConfig } from '../../lib/executor-detect'
import type { ProviderId } from '../../domain/conversation'
import { disabledProviders, loadAgentConfig, modelForProvider, type AgentConfig } from '../../lib/agent-config'
import { findCodexBinary } from '../../lib/find-codex-binary'
import { TIER_PROFILES, type TierProfile } from '../../domain/user-tier'
import { QUIET_SUBPROCESS_ENV } from '../../lib/macos-quiet'

export interface DelegateBuildDeps {
  /** State dir — used as the default cwd when caller doesn't pass one. */
  stateDir: string
  /** 网络闸门(2026-10-02):delegate 的 provider 自己建、不进 registry,所以单独套一层。 */
  networkGate?: import('../../lib/network-gate').NetworkGate
  /** Optional override path for the claude-code binary. */
  claudeBin?: string
  /**
   * 这台机器上到底有没有 Claude Code。默认 true(向后兼容:既有调用方/测试
   * 不传就当有)。
   *
   * WHY:codex 和 openai 的 delegate 都是**建成了才进 providers**,唯独
   * claude 是无条件建的。于是一台没装 claude 的机器照样对外宣称能跑 claude
   * delegate —— bootstrap 开机明明打了「WARNING: no Claude Code binary found」,
   * 这里却当没看见。2026-09-02 真机上就是这样:委派过去只拿回
   * 「Claude Code process exited with code 1」。
   */
  claudeAvailable?: boolean
  /** Optional override path for the Codex CLI used by the bundled SDK. */
  codexPathOverride?: string
  /**
   * Boot logger (same shape as BootstrapDeps.log). Optional — defaults to a
   * no-op so existing callers (tests) that don't care about log lines don't
   * need to pass one. Used to surface a BOOT-visible line when the codex
   * delegate is skipped (see the codexPathOverride gate below).
   */
  log?: (tag: string, line: string, fields?: Record<string, unknown>) => void
  /**
   * Test-only: pre-built delegate providers keyed by peer id, merged OVER the
   * built-in claude/codex/openai delegates. Lets a test route a peer to a fake
   * provider instead of spawning a subprocess / hitting the network. Production
   * callers never pass this.
   */
  delegateProviders?: Partial<Record<ProviderId, AgentProvider>>
  /**
   * busy-registry hold (spec 2026-08-11 §2, Task 4 step 3) — a delegate
   * dispatch is a one-shot session outside SessionManager, so without this
   * the idle self-restart check can't see it running. Held for the whole
   * dispatchDelegate call (spawn → dispatch → close), released even on
   * throw. ABSENT ⇒ no-op, exactly as before this feature existed.
   */
  holdBusy?: (label: string) => () => void
  /** 诊断采集(可选):一次 one-shot delegate 失败时交出真实形状。 */
  onProviderFailure?: (info: { provider: string; op: 'delegate'; errorCode: string | null; message: string }) => void
  /**
   * 静音后台手(Wave 4A-1):委派子进程走非交互环境({@link QUIET_SUBPROCESS_ENV}:要密码 ⇒ 立刻失败,不弹窗挂着)。
   * 不给 ⇒ 跟着 agent-config 的 `yi_brain.quiet === true`。
   *
   * 只接到 claude 的 delegate:codex(CodexChatProviderOptions)和 openai(OpenAiAgentProviderOptions)的工厂都没有
   * env 选项 —— codex 子进程的环境在 provider 里由 sessionSubprocessEnv() 定,openai 是进程内的 HTTP 调用。
   */
  quietSubprocess?: boolean
}

/**
 * delegate 的 claude Options(纯函数,便于断言)。`quiet` ⇒ 子进程环境 = daemon 的环境 + QUIET_SUBPROCESS_ENV。
 * 不 quiet ⇒ 不写 env(SDK 照旧继承 process.env,跟以前一字不差)。
 */
export function delegateClaudeOptions(input: { path: string; claudeModel?: string; claudeBin?: string; quiet: boolean }): Options {
  return {
    cwd: input.path,
    ...(input.claudeModel ? { model: input.claudeModel } : {}),
    // Plain claude_code preset — no wechat-specific append. Peer
    // doesn't see wechat conversation history; it's a clean slate.
    systemPrompt: { type: 'preset', preset: 'claude_code' },
    // Same rationale as bootstrap/index.ts: don't inherit user-global
    // ~/.claude/settings.json into the daemon-spawned subprocess.
    settingSources: ['project', 'local'],
    // Safer than bypassPermissions: delegate is read-mostly. Skip
    // the permission relay too — there's no human to ask, and
    // delegated peers shouldn't be writing to disk anyway.
    permissionMode: 'default',
    ...(input.claudeBin ? { pathToClaudeCodeExecutable: input.claudeBin } : {}),
    ...(input.quiet ? { env: { ...process.env, ...QUIET_SUBPROCESS_ENV } } : {}),
  }
}

/** One live progress note from a delegated run (mapped 1:1 onto a 乙 `task/progress` by wire-yi). */
export interface DelegateProgressEvent { kind: 'step' | 'artifact'; summary: string }
export interface DelegateDispatchOpts {
  /** Called synchronously while the turn streams; a throw is swallowed (never breaks the run). */
  onProgress?: (ev: DelegateProgressEvent) => void
}

/** Cap on one progress summary, in UTF-16 chars (ellipsis included). */
export const DELEGATE_PROGRESS_MAX_CHARS = 160
/** At most one progress note per this window — except when the tool being used changes. */
export const DELEGATE_PROGRESS_MIN_INTERVAL_MS = 500

/** Whitespace collapsed to single spaces, trimmed, cut to `maxChars` with a trailing `…`. Never splits a surrogate pair. */
export function clipProgressSummary(text: string, maxChars: number = DELEGATE_PROGRESS_MAX_CHARS): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  const max = Math.max(1, Math.floor(maxChars))
  if (flat.length <= max) return flat
  let cut = max - 1
  if (cut > 0 && (flat.charCodeAt(cut - 1) & 0xfc00) === 0xd800) cut--
  return `${flat.slice(0, cut)}…`
}

export interface DelegateProgressTapOpts {
  now?: () => number
  minIntervalMs?: number
  maxChars?: number
}

/**
 * Turns a delegated turn's AgentEvent stream into concise, throttled progress notes (fed via collectTurn's
 * `onEvent`, so the turn aggregation itself is untouched):
 *  - `tool_call` ⇒ `tool: <name>` (`edit: <name>` as kind `artifact` when the activity is a file edit). Only the
 *    tool NAME — never its input / activity label (paths, commands, search terms stay on the hand, same rule as
 *    TurnSummary.toolCalls). A tool different from the previous one is always reported, even inside the window;
 *  - `text` ⇒ the assistant's current message (streamed `append` deltas of one item accumulate) as a `step`;
 *  - everything else (init / result / error) is not progress — the final result travels in the task response.
 * Throttle: at most one note per `minIntervalMs` (tool changes excepted); an identical consecutive note is dropped.
 * A throwing `onProgress` is swallowed.
 */
export function makeDelegateProgressTap(
  onProgress: (ev: DelegateProgressEvent) => void,
  opts: DelegateProgressTapOpts = {},
): (ev: AgentEvent) => void {
  const now = opts.now ?? (() => Date.now())
  const minIntervalMs = Math.max(0, opts.minIntervalMs ?? DELEGATE_PROGRESS_MIN_INTERVAL_MS)
  const maxChars = opts.maxChars ?? DELEGATE_PROGRESS_MAX_CHARS
  let lastAt = Number.NEGATIVE_INFINITY
  let lastSummary: string | undefined
  let lastTool: string | undefined
  let text = ''
  let textItem: string | undefined

  const emit = (ev: DelegateProgressEvent, force: boolean): void => {
    if (ev.summary === '' || ev.summary === lastSummary) return
    const t = now()
    if (!force && t - lastAt < minIntervalMs) return
    lastAt = t
    lastSummary = ev.summary
    try { onProgress(ev) } catch { /* a progress sink must never break the delegated run */ }
  }

  return (ev) => {
    if (ev.kind === 'tool_call') {
      const name = ev.server ? `${ev.server}/${ev.tool}` : ev.tool
      const changed = name !== lastTool
      lastTool = name
      text = ''
      textItem = undefined
      const edit = ev.activity?.type === 'edit'
      emit({ kind: edit ? 'artifact' : 'step', summary: clipProgressSummary(`${edit ? 'edit' : 'tool'}: ${name}`, maxChars) }, changed)
    } else if (ev.kind === 'text') {
      text = ev.textMode === 'append' && ev.itemId === textItem ? text + ev.text : ev.text
      textItem = ev.itemId
      emit({ kind: 'step', summary: clipProgressSummary(text, maxChars) }, false)
    }
  }
}

export type DelegateDispatch = (
  /**
   * 省略 ⇒ **由本机自己决定**用哪个 agent(见 dispatchDelegate 的实现)。
   *
   * 2026-09-02 真机实验:把一台只跑 openai-compatible(Kimi)、既没有 claude
   * 也没有 codex CLI 的机器配成 hand,委派立刻失败 —— 因为大脑那边写死了
   * `peer: 'claude'`。哪个 agent 跑在**那台机器上**,只有那台机器知道;大脑
   * 可以指定(「让 win 用 codex 跑」),但不指定时不该替它假设。
   */
  peer: ProviderId | undefined,
  prompt: string,
  cwd?: string,
  /** 可选(Wave 5B):`onProgress` ⇒ 跑的过程中按节流吐简短进度(见 makeDelegateProgressTap)。3 参调用方不受影响。 */
  opts?: DelegateDispatchOpts,
) =>
  Promise<
    | { ok: true; response: string; num_turns?: number; duration_ms?: number }
    | { ok: false; reason: string }
  >

/** 自己接的网关能不能临时请来问一句:密钥、地址、模型都有,而且主人没关(delegateOpenai:false)。 */
function delegateEndpoint(config: AgentConfig): { key: string; baseURL: string; model: string } | null {
  const key = executorCredential('openai', process.env)
  if (config.delegateOpenai === false || !key || executorMissingConfig('openai', config).length > 0 || !config.openaiBaseUrl || !config.openaiModel) return null
  return { key, baseURL: config.openaiBaseUrl, model: config.openaiModel }
}

/** 这台能临时请到哪几家(开机挑「问谁」用):和下面真去建的条件一致,只是不等 codex 的版本探测。停用的由调用方另管。 */
export function delegateUsable(on: { claudeBin: string | null | undefined; config: AgentConfig; findCodex?: () => string | null }): (peer: ProviderId) => boolean {
  return peer => peer === 'claude' ? !!on.claudeBin
    : peer === 'codex' ? !!(on.findCodex ?? findCodexBinary)()
    : peer === 'openai' ? delegateEndpoint(on.config) !== null
    : false
}

export function buildDelegateDispatch(deps: DelegateBuildDeps): DelegateDispatch {
  const configuredAgent = loadAgentConfig(deps.stateDir)

  const claudeModel = modelForProvider(configuredAgent, 'claude')
  const codexModel = modelForProvider(configuredAgent, 'codex') || process.env.CODEX_MODEL

  // 静音后台手:显式给了就听显式的,否则看这只手的配置。
  const quietSubprocess = deps.quietSubprocess ?? configuredAgent.yi_brain?.quiet === true

  const delegateClaude = createClaudeAgentProvider({
    sdkOptionsForProject: (_alias: string, path: string, _tierProfile: TierProfile, _chatId: string): Options =>
      delegateClaudeOptions({
        path,
        ...(claudeModel ? { claudeModel } : {}),
        ...(deps.claudeBin ? { claudeBin: deps.claudeBin } : {}),
        quiet: quietSubprocess,
      }),
  })

  // Bug #86 — mirror the openai branch below: only build the codex delegate
  // when bootstrap has already verified a real CLI (deps.codexPathOverride).
  // (Historically the SDK factory resolved the bundled binary eagerly and took
  // a compiled sidecar down at boot; the app-server provider spawns lazily, but
  // without a verified CLI every delegate turn would just fail.) Without an
  // override, we skip construction entirely — dispatchDelegate('codex', …) then
  // falls through to the unknown_peer branch below, same as any other
  // unconfigured peer.
  const delegateCodex: AgentProvider | null = deps.codexPathOverride
    ? createCodexChatProvider({
        // Reuse the verified user CLI path passed by bootstrap, just as the
        // main Codex provider does.
        codexPathOverride: deps.codexPathOverride,
        ...(codexModel ? { model: codexModel } : {}),
        // sandboxMode + approvalPolicy moved out of CodexAgentProviderOptions in
        // Task 6 — they're now derived per-spawn from spawnOpts.tierProfile inside
        // the provider. See the dispatchDelegate call below for the tier choice
        // and its rationale.
        //
        // Deliberately NO mcpServers — bare-bones is the structural
        // recursion-prevention guarantee.
      })
    : (() => {
        deps.log?.('BOOT', 'codex delegate not registered — no verified codex CLI (codexPathOverride absent); delegate_codex will report unknown_peer')
        return null
      })()

  // openai-compatible backends (DeepSeek / Kimi / Qwen / GLM / Ollama / …) as a
  // bare delegate peer. Same clean-slate contract as claude/codex: an EMPTY MCP
  // bridge (no wechat tools → can't reply as the user; no delegate-mcp → can't
  // recurse); only the tier-gated fs/shell builtins remain. Built only when the
  // openai backend is fully configured (env key + base_url + model); otherwise
  // null, so `peer === 'openai'` reports unknown_peer like any unconfigured
  // provider. API key is env-only (WECHAT_OPENAI_API_KEY), mirroring
  // bootstrap/index.ts's main-provider registration.
  // 外部集成反馈 #3 (2026-08-26):配齐即全会话可 delegate 相当于给所有
  // 会话开了一条通往该端点的路;delegateOpenai:false 可关(默认 true 保持
  // 向后兼容 —— "端点只服务某一个会话"的场景显式关掉)。
  const endpoint = delegateEndpoint(configuredAgent)
  const delegateOpenai: AgentProvider | null =
    endpoint
      ? (() => {
          const { key: openaiKey, baseURL, model: defaultModel } = endpoint
          return createOpenAiAgentProvider({
            endpoint: { baseUrl: baseURL, model: defaultModel },
            // 和对话侧同一种会话(B2):首个输出前有界重试;不给 sessions ⇒ 内存,不续接(委派每次都是新的)。
            makeChatModel: (model, limits) =>
              createApiModel({ baseURL, apiKey: openaiKey, model: model ?? defaultModel, maxOutputTokens: limits?.maxOutputTokens ?? null, maxRetries: limits?.maxRetries ?? 2, budget:limits?.budget, providerName: 'wechat-openai', log: deps.log,
                beforeRetry: () => assertCallAllowed(deps.networkGate, { provider: 'openai', baseUrl: baseURL, model: model ?? defaultModel, exact: true }) }),
            // Empty spec set → bridge with zero MCP tools (bare-bones).
            makeMcpBridge: async () => createMcpToolBridge({}),
          })
        })()
      : null

  // Built-in delegates by peer id; test overrides win (see DelegateBuildDeps).
  const disabled = disabledProviders(configuredAgent)
  const claudeAvailable = deps.claudeAvailable !== false && !disabled.has('claude')
  if (!claudeAvailable) {
    deps.log?.('BOOT', `claude delegate not registered — ${disabled.has('claude') ? '这台停用了 claude(disabled_providers)' : 'no Claude Code binary on this machine'}; 委派会点名本机实际可用的 provider`)
  }
  const rawProviders: Partial<Record<ProviderId, AgentProvider>> = {
    ...(claudeAvailable ? { claude: delegateClaude } : {}),
    ...(delegateCodex && !disabled.has('codex') ? { codex: delegateCodex } : {}),
    ...(delegateOpenai && !disabled.has('openai') ? { openai: delegateOpenai } : {}),
    ...(deps.delegateProviders ?? {}),
  }
  const gate = deps.networkGate
  const providers: Partial<Record<ProviderId, AgentProvider>> = gate
    ? Object.fromEntries(Object.entries(rawProviders).map(([id, p]) => [id, p ? withNetworkGate(p, gate, id) : p]))
    : rawProviders

  /**
   * Run a one-shot prompt against the bare delegate provider for `peer`.
   * Used by internal-api's /v1/delegate route. Spawns a fresh thread,
   * dispatches once, closes. Cold-start cost (~3-5s) per call is
   * accepted as the price of "consult the peer cleanly."
   *
   * `cwd` (RFC 03 review #10): when caller passes one, peer can Read /
   * Bash files there (e.g. the calling agent's project). Otherwise
   * peer runs in deps.stateDir (a stable location with no project
   * files), preserving the "ask, don't do" framing.
   */
  /** 本机建成了 delegate 的 provider,按「配置的默认优先」排。 */
  const availablePeers = (): ProviderId[] => {
    const built = (Object.keys(providers) as ProviderId[]).filter(id => providers[id])
    const own = configuredAgent.provider as ProviderId | undefined
    return own && built.includes(own) ? [own, ...built.filter(id => id !== own)] : built
  }

  return async function dispatchDelegate(peer, prompt, cwd, opts) {
    const available = availablePeers()
    // peer 省略 ⇒ 用本机自己的默认(配置的 provider 优先,否则任何一个建成的)。
    // 有手总比没手好:配了 agy 但 agy 的 delegate 没建成时,回落到建成的那个,
    // 而不是让整台机器当不了手。
    const chosen = peer ?? available[0]
    if (!chosen) return { ok: false, reason: 'no_delegate_provider: 这台机器没有任何可用的 delegate provider' }
    const provider = providers[chosen] ?? null
    // 点名它到底有什么。旧行为是照着请求去 spawn 一个不存在的 CLI,拿回
    // 「Claude Code process exited with code 1」—— 那条消息没有任何可行动
    // 的信息,而真相(这台机器上根本没装 claude)一个字都没说。
    if (!provider) return { ok: false, reason: `unknown_peer: ${chosen} —— 这台机器可用的是 [${available.join(', ') || '(无)'}]` }
    // busy-registry hold (spec 2026-08-11 §2, Task 4 step 3) — spans the
    // whole one-shot session below (spawn → dispatch → close), released in
    // the finally alongside session.close() regardless of outcome.
    let releaseBusy: (() => void) | undefined
    try { releaseBusy = deps.holdBusy?.('a2a-delegate') } catch { releaseBusy = undefined }
    const started = Date.now()
    let session: Awaited<ReturnType<typeof provider.spawn>> | null = null
    try {
      // Tier:**所有 provider 一视同仁**,都是 trusted。
      //
      // 2026-09-02 改。此前是 `peer === 'claude' ? trusted : guest`,理由写的是
      // 「非 claude 的 delegate 读多写少、consult 不 act」。两个问题:
      //
      // 1. **它没有实现自己声称的东西。** guest 的 GUEST_ALLOW 是
      //    {reply, share_page, memory_read, observations_read} —— **不含
      //    fs_read**。想要的是 read-only,拿到的是 read-nothing:真机上那台
      //    Kimi 手连自己机器上的 package.json 都读不了,自己报
      //    「工具 "Read" 未被授权使用」。一台读不了任何东西的"手"不是手。
      // 2. **它把安全边界放错了层。** 边界从来不是"哪个 provider",而是
      //    "谁能派活给我" —— 而那件事此前根本没检查(只验 bearer)。现在
      //    `/a2a/exec` 要求 `may_exec`(只有 hand accept / hand invite 那条
      //    两端都需 CLI 访问权的路径会写 true),边界回到了它该在的地方。
      //
      // 授权既然已经等价于一次 SSH 密钥交换(`daemon a2a enable` 自己就警告
      // 「treat the pairing token like a remote-shell key」),再按 provider
      // 分档就只是历史巧合 —— claude 早就是 trusted 了。
      //
      // 仍然**不是 admin**:daemon_remediate / config_admin 那一档留给本机
      // 操作者,派来的活不该能改我的 daemon 配置或重启我。
      //
      // chatId='_delegate' is a sentinel — delegate spawns are
      // daemon-initiated (not tied to any real chat). The delegate's
      // sdkOptionsForProject ignores chatId (no canUseTool wired), but
      // the AgentProvider contract requires the field.
      session = await provider.spawn(
        { alias: '_delegate', path: cwd ?? deps.stateDir },
        {
          tierProfile: TIER_PROFILES.trusted,
          // Delegate is always strict — there's no daemon-wide --dangerously
          // override path that reaches here (delegate is invoked headless
          // for one-shot consultations, not user-initiated dispatch).
          permissionMode: 'strict',
          chatId: '_delegate',
        },
      )
      // Wave 5B:有 onProgress ⇒ 边收边吐进度(collectTurn 的 onEvent 观察者,不改聚合);没有 ⇒ 跟以前一字不差。
      const onProgress = opts?.onProgress
      const result = onProgress
        ? await collectTurn(session.dispatch(prompt), { onEvent: makeDelegateProgressTap(onProgress) })
        : await collectTurn(session.dispatch(prompt))
      if (result.error) {
        return { ok: false, reason: result.errorCode ? `${result.errorCode}: ${result.error}` : result.error }
      }
      const response = result.assistantText.join('\n').trim()
      return { ok: true, response, duration_ms: Date.now() - started }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      try {
        const m = /^([a-z_]+):/.exec(message)
        deps.onProviderFailure?.({ provider: chosen, op: 'delegate', errorCode: m ? m[1]! : null, message })
      } catch { /* 采集永不外泄 */ }
      return { ok: false, reason: message }
    } finally {
      if (session) {
        try { await session.close() } catch { /* swallow shutdown errors */ }
      }
      try { releaseBusy?.() } catch { /* release 幂等且不抛,防御性 */ }
    }
  }
}
