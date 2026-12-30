import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { readJsonObject, writeJsonAtomic } from './json-file'
import { stripBom } from './read-json-file'
import { log } from './log'
// zod v4: `import { z } from 'zod'` resolves to undefined under vitest's
// bundler; use the default export instead (both forms are equivalent at
// runtime — this is a build-tool interop quirk, not a zod API difference).
import z from 'zod'

import { PROVIDER_IDS, isKnownProviderId, type KnownProviderId } from './provider-ids'
import { EXECUTOR_FACTS } from './executor-facts'
export type AgentProviderKind = KnownProviderId

export interface AgentConfig {
  provider: AgentProviderKind
  checkup?: Partial<Record<'short'|'full',{maxOutputTokens?:number;maxRequests?:number}>>
  /** Legacy pin, owned by the provider recorded in the same file. */
  model?: string
  claudeModel?: string
  codexModel?: string
  /** Explicit capacity for this exact backend endpoint and model. */
  modelContextWindows?: Array<{provider:string;address:string;model:string;windowTokens:number}>
  // Cursor-specific model id (e.g. 'composer-2'). Mirrors `model?`'s
  // optional-string shape so an operator can persist a Cursor model
  // alongside the Claude one without overloading a single field.
  cursorModel?: string
  /** Grok 账号 ACP 的独立模型/二进制覆盖；不参与后台评估。 */
  grokModel?: string
  grokBin?: string
  // OpenAI-compatible provider fields (also covers OpenAI-compatible
  // endpoints like DeepSeek). Mirrors `cursorModel?`'s shape: kept separate
  // from `model?` so switching providers doesn't clobber another
  // provider's pinned model/endpoint.
  openaiBaseUrl?: string
  openaiModel?: string
  /** `/api` 的短名表:alias → 网关模型名(ds → DeepSeek)。主人自己起、自己
   *  记得住的名字;网关上的原名照样能直接用。 */
  openaiAliases?: Record<string, string>
  /** openai 后台评估(cheapEval/strongEval:记忆整理、管家指称、评测裁判…)单独用的网关模型;不设 ⇒ 跟 openaiModel。 */
  openaiEvalModel?: string
  geminiModel?: string
  // agy provider fields (Antigravity CLI — subscription Gemini via Google AI
  // Pro OAuth). Mirrors `geminiModel?`'s optional-string shape: kept
  // separate so switching providers doesn't clobber another provider's
  // pinned model. `agyBin?` is the resolved `agy` binary path (bootstrap
  // probes `--version` before registering) — not a model field, so it has
  // no modelForProvider/withModelForProvider counterpart.
  agyModel?: string
  agyBin?: string
  /** Resolved `cursor-agent` binary path override (tests opt in; production
   *  falls back to PATH lookup — see providers.ts's cursor CLI branch). */
  cursorAgentBin?: string
  /** 自定义 ACP 执行者(2026-10-07):任何会说 ACP 的 CLI 接进一起做。见 core/acp/agents.ts。 */
  acp_agents?: Array<{ id: string; name: string; command: string; args?: string[]; auth_method?: string }>
  /** 随身 CC 远程隧道开关(2026-08-26):true 且设了 `relay_v2_url` 则 daemon 拨中继,手机出门
   *  可访问。默认关。 */
  remote_tunnel?: boolean
  /** 老 VPS 中继的地址。2026-10-25 随协议 v1 退休:还读进来(老配置文件不报错),但 daemon 不再用它。 */
  remote_relay_url?: string
  /** 官方中继 v2 的地址(wss 源,不带路径)。**不设(或空串)⇒ 远程关**(老中继已退休);没有隐式缺省。
   *  桌面点「连接手机」时显式写入官方地址；仍允许维护者保留手动配置。 */
  relay_v2_url?: string
  /** Tendhearth account sign-in is opt-in. */
  account_enabled?: boolean
  /** HTTPS origin for Tendhearth account requests. */
  account_origin?: string
  /** 「等你定」纸条的意见节奏。 */
  ask_opinion?: z.infer<typeof AskOpinionSettings>
  /** cheapEval 显式指定(外部集成反馈 #2):设定后内部一次性评估只走
   *  该 provider,openai 注册不再静默劫持。 */
  turnJudgeProvider?: string
  cheapEvalProvider?: string
  /** 「谁来做」里主人选的(没写 = 自动):新任务 / 定时任务 / 要问别的 AI 时问谁。选的那家用不了就按自动来。 */
  taskProvider?: string
  jobProvider?: string
  delegatePeer?: string
  /** 非管理员对话可以切到哪些 provider(core/provider-policy.ts)。缺省 =
   *  全部已注册。guest 对共享钥匙的 provider(agy/cursor)无论如何都拒。 */
  trusted_providers?: string[]
  /** 这台电脑不用的 provider(主人 2026-12-24:「家里那台不用 Claude」)。开机时不注册 ⇒ 对话、后台评估、
   *  工作台、CC 之间的转交都当它不存在,也不自动升级它的 CLI。默认 provider 关不掉。读它用 {@link disabledProviders}。 */
  disabled_providers?: string[]
  /**
   * 外部 agent CLI 自动升级(主人 2026-10-04:默认开)。缺省 = 全开、每天本地 4 点之后查一次;
   * `per_cli.<claude|codex|cursor|agy>.enabled: false` 逐个关。只停「自动」,`wechat-cc cli upgrade` 照样能用。
   * 解析成确定值在 core/cli-upgrade/config.ts。见 docs/maintainer/cli-auto-upgrade.md。
   */
  cli_auto_upgrade?: CliAutoUpgradeSettings
  /** openai delegate peer 开关(外部集成反馈 #3):默认 true(向后兼容,
   *  配齐即所有会话可 delegate_openai);false 则不构建该 peer —— 端点只
   *  服务特定会话的场景用它关掉这条"通往端点的路"。 */
  delegateOpenai?: boolean
  // When true, the daemon spawned by `service install` runs with
  // `cli.ts run --dangerously` (Claude SDK permissionMode=bypassPermissions).
  // Wizard-installed daemons need this on by default — there is no human
  // to answer permission prompts triggered by inbound WeChat messages.
  dangerouslySkipPermissions: boolean
  // When true, `service install` registers the unit for auto-start at
  // login/boot (macOS RunAtLoad, systemd `enable`, schtasks ONLOGON).
  // v0.6 default: true — first-time GUI users expect the daemon to
  // survive reboot without an extra step.
  autoStart: boolean
  // When true, closing the desktop window terminates the daemon. Default
  // false (advanced setting): the GUI is the daemon's launcher, not its
  // host — closing the window should not stop inbound message handling.
  closeStopsDaemon: boolean
  // Admin-chosen self-name. Null/undefined → fall back to botNameFromModeFallback(mode).
  // Constrained to NICKNAME_RE (1-24 chars, CJK/Latin/digits/space/_/-).
  // Set via the daemon's onboarding flow (first admin scan) or `/name` command.
  bot_name?: string | null
  // A2A: optional listener and registered peer agent records.
  a2a_listen?: A2AListen
  a2a_agents?: A2AAgentRecord[]
  // Mailbox transport (sub-project B): this daemon's OWN relay list — where
  // it advertises its mailbox reachability to peers and polls for inbound
  // envelopes. Mirrors `a2a_agents?`'s optional-array shape.
  mailbox_relays?: string[]
  // Dialogue private-thread lock. Stores a scrypt-derived passphrase hash
  // as `salt:hexhash` (both hex). Absent → no lock configured (the desktop
  // dialogue page hides its unlock affordance). Set/verified via the
  // `dialogue lock set` / `dialogue unlock` CLI commands.
  dialogue_lock_hash?: string
  // 乙 v2 — BRAIN side: listen for hand WebSocket connections on this host:port.
  //
  // REACHABILITY (2026-08-31 audit — read this before deleting anything):
  // these two fields, `core/yi-hub.ts`, `daemon/yi-ws-{server,client}.ts` and
  // the `transport === 'ws'` branch in wiring/pipeline-deps.ts have NO CLI or
  // desktop entry point, and no pairing path ever writes `transport:'ws'`
  // (hand invite/join, /v1/a2a/install and /a2a/pair all write 'push';
  // the 6-digit pairing code writes 'mailbox'). So the ws limb is reachable
  // ONLY by hand-editing agent-config.json — which reads as dead code and has
  // already been proposed for deletion once.
  //
  // It is NOT dead, and deleting it removes a capability nothing else covers:
  // push delegation requires the hand to have a reachable url, so a hand
  // behind NAT can only be driven over a hand-dialled WebSocket. (The mailbox
  // transport solves the same NAT problem for the SOCIAL layer only — it does
  // not carry /a2a/exec.) The real gap is the missing entry point, not the
  // code. Wire one before assuming nobody wants it.
  yi_hub_listen?: { host: string; port: number }
  // 乙 Wave 2 — BRAIN side without an open port: create the hub anyway; hands reach it over the E2E relay.
  yi_hub_relay?: boolean
  // 乙 Wave 2 — BRAIN side: credentials of hands that connect over the relay. `name` = display name (「让<name>…」).
  yi_hands?: Array<{ handId: string; authToken: string; name?: string }>
  // 乙 v2 — HAND side: connect outbound to this brain WebSocket URL (`url`), over the E2E relay (`relay`),
  // or both (direct first, relay fallback). Wave 2 adds `relay` / `capabilities` / `seats`; one of url / relay is required.
  yi_brain?: YiBrain
  // 乙 v3 — BRAIN side: how long a dropped hand's in-flight tasks wait for it to reconnect (ms; 0 = fail at once).
  yi_reconnect_grace_ms?: number
  // 多机 hub 主备(src/daemon/hub-ha)。不写 = 单机(缺省);写坏了也按单机。
  hub_ha?: HubHaSettings
  /** 主权延续(2026-12-06):定期把加密封好的延续包推到目录 / S3 兼容桶(R2、MinIO、S3、B2)。见 src/features/continuity。 */
  continuity_sync?: ContinuitySyncSettings
  // 社交(去邻居家串门,src/features/social)的总开关,缺省关。Mirrors `openaiBaseUrl?`'s
  // optional-field shape — absent/false → the feature stays inert.
  social_enabled?: boolean
  // Free-text disclosure policy the operator writes (e.g. "兴趣可说;住址不可"), put into the
  // visit prompt. Required alongside social_enabled for bootstrap to wire the feature.
  social_disclosure_policy?: string
  // Sub-project C (中间人转发预算): per-upstream-sender token-bucket budget on
  // how many DISTINCT intents this daemon will forward as intermediary W.
  // Optional/additive, same posture as mailbox_relays?/a2a_listen? — absent
  // means "use resolveForwardBudget's default", not "budget disabled".
  forward_budget?: { per_sender: number; window_ms: number }
  // Stable-unique self slug (spec §2): this daemon's own a2a id, crossed on the
  // pairing card and used as the registry id peers file this daemon under.
  // Additive/optional, same posture as mailbox_relays?/forward_budget?. Resolved
  // (and persisted here on first need) by resolveSelfAgentId in core/self-agent-id.ts.
  self_agent_id?: string
  // Knowledge Kernel Phase 01 (T5) — gates the daemon-owned KnowledgeStore +
  // wxvault source-adapter ingestion off by default (opt-in during the
  // walking-skeleton slice). Mirrors `social_enabled?`'s optional-boolean
  // shape — absent/false → bootstrap skips wiring entirely and
  // /v1/knowledge/* stays 503 (see routes-knowledge.ts).
  knowledge_enabled?: boolean
  // Override for the wxvault-decrypted output dir the source adapter reads
  // from. Optional — defaults to `<stateDir>/plugin-data/wxvault/out/decrypted`
  // when absent. Mirrors `openaiBaseUrl?`'s optional-string shape.
  knowledge_source_dir?: string
  // Knowledge Kernel T7' — embedding model id passed to the in-process
  // indexer (src/app/knowledge/indexer.ts) and, via embed-runner.ts, to the
  // Python embed subprocess (`--model-id`) as the provenance tag every
  // semantic.db row is stamped with. Optional — defaults to
  // 'bge-small-zh-v1.5' (wxsearch's existing default embedding model, see
  // wechat-cc-plugins packages/wxsearch/wxsearch/embed.py's `_FE` map).
  knowledge_embed_model?: string
  // Override for the embed subprocess script path the indexer spawns
  // (normally resolved from the loaded wxsearch plugin's dir — see
  // bootstrap/index.ts's knowledge_enabled block). Optional escape hatch for
  // a non-standard wxsearch install location.
  knowledge_embed_script?: string
  // Which runtime computes embeddings. 'python' (default) spawns wxsearch's
  // embed_subprocess.py; 'js' runs transformers.js in-process, with no venv,
  // no subprocess, and a model that can be warmed directly (see
  // core/knowledge/js-embedder.ts).
  //
  // Still defaulting to 'python' on purpose: the two runtimes produce
  // equivalent vectors (cosine > 0.9999, so an existing semantic.db stays
  // valid either way), but 'js' cannot run inside the packaged desktop
  // sidecar — a `bun build --compile` binary cannot dlopen onnxruntime's
  // native binding. Selecting 'js' there falls back to 'python' rather than
  // failing. Flip the default only once that is solved and the equivalence
  // check runs in CI with a model cache.
  knowledge_embed_runtime?: 'python' | 'js'
  // Knowledge Graph inproc Task 4 — explicit override for "my own username"
  // fed into rebuildGraphFromSource's `detectOwner` call (graph-build.ts).
  // Optional — absent means "let detectOwner vote from 1:1 message senders"
  // (see graph.ts's `detectOwner` doc comment); bootstrap/index.ts falls
  // back further to the `WXGRAPH_OWNER` env var when this is also unset,
  // mirroring wxgraph's own env-var escape hatch for undetectable-owner
  // accounts.
  knowledge_owner?: string
  // 「连续 N 天」这类按天分桶功能用的时区偏移(相对 UTC 的分钟,东为正:
  // UTC+8 → 480,PDT → -420)。缺省/ null → 跟随运行机器的系统时区(自动,
  // 夏令时也对;daemon 在用户机器上,系统时区即用户此刻所在)。手动设值是
  // 「万一用户想自己钉一个时区」的口子。见 core/prompt-format.ts localDayKey。
  day_tz_offset_minutes?: number | null
  /** 免审执行者(UNATTENDED_CAPABILITIES,如 agy/cursor 的 --dangerously-skip-permissions
   *  旁路)的一次性确认时间戳(ms)。缺省 ⇒ 未确认,工作台 service 拒绝派给免审执行者的
   *  create(见 features/workbench/service.ts requireInput 的 unattended_ack_required)。 */
  workbench_unattended_ack_at?: number
  /** 工作台的保留会话空闲自动收工:安静下来而**没人等这个文件夹**时等多久关掉会话、让出文件夹
   *  (ms;缺省 600000 = 10 分钟)。0 = 立刻关;很大的数会被封顶到约 24.8 天(setTimeout 的
   *  合法上限 2³¹−1ms),不是真的永不武装。 */
  workbench_retained_idle_close_ms?: number
  /** 同上,但**有人在等这个文件夹**时的短让位时长(ms;缺省 15000)。 */
  workbench_handoff_grace_ms?: number
  /** 自改流水线(`wechat-cc self change`,src/cli/self-change/)的配置。全部可选:
   *  没写就吃 policy.ts 的缺省值。`halted_at` / `halt_reason` / `fail_streak` 是流水线
   *  自己回写的停机状态(连红两次就停,直到 `--unhalt`),不是主人手填的。
   *  见 docs/superpowers/specs/2026-09-18-self-change-pipeline-design.md §配置。 */
  self_change?: SelfChangeSettings
  /** 意外重启通知(daemon/notify-startup.ts)。计划内的重启永远不通知,这里只管意外的那种:
   *  `enabled` 缺省 true;`min_downtime_s` 停机至少多久才说(缺省 120);
   *  `min_interval_h` 两条之间至少隔多久(缺省 6)。 */
  restart_notice?: { enabled?: boolean; min_downtime_s?: number; min_interval_h?: number }
}

// ── A2A sub-schemas ──────────────────────────────────────────────────────────

export const A2AAgentRecord = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/, 'agent id must match ^[a-z0-9][a-z0-9-]{0,63}$ (lowercase slug)'),
  name: z.string().min(1).max(128),
  url: z.string().url().optional(),
  inbound_api_key: z.string().min(16),
  outbound_api_key: z.string().min(1),
  capabilities: z.array(z.string()),
  paused: z.boolean().default(false),
  transport: z.enum(['push', 'ws', 'mailbox']).default('push'),
  /** Mailbox transport (sub-project B): the peer's Ed25519 mailbox address (drop `to` + sig key). */
  mailbox_addr: z.string().optional(),
  /** The peer's X25519 encryption pubkey — the sealed-box target for envelopes. */
  mailbox_enc_pub: z.string().optional(),
  /** Relay URLs the peer's mailbox is reachable through. */
  relays: z.array(z.string().url()).optional(),
  /** Peer's A2A proto_version captured at install time; unset = unknown (treat as 1). */
  proto_version: z.number().int().optional(),
  /**
   * 这个对端是不是**我授权可以派活给我**的大脑(brain)。
   *
   * WHY(2026-09-02):`/a2a/exec` 此前只验 bearer —— 任何在 registry 里、
   * bearer 对的对端都能在这台机器上跑一个本地 agent。而 registry 是一张
   * **平的**信任表,里面同时装着两种完全不同的东西:
   *   · 我自己的另一台机器(hand invite / hand join / hand accept —— 两端
   *     都要 CLI 访问权,等价于一次 SSH 密钥交换)
   *   · 朋友的 bot(六位配对码 / /a2a/pair / a2a install —— 社交层)
   * 而 hand 侧给 brain 写的记录 `capabilities: []`,跟社交对端**长得一模
   * 一样**,路由根本分不出来。
   *
   * 于是「非 claude 的 delegate 一律 guest」那道闸其实是在**用能力钳制补
   * 一个缺失的授权检查** —— 而且补错了地方:它卡死了合法用途(我自己的
   * 手连自己机器上的文件都读不了),却没挡住真正的口子(claude 那条路
   * 是 trusted,对任何已配对的对端开放)。
   *
   * 缺省 false ⇒ **fail closed**:现有的每一条记录(社交对端、以及本字段
   * 之前建立的手)都不能派活,要重新 `hand invite` / `hand join` 一次。
   * 这个功能上线至今零使用(零注册手、零 `让X执行`),所以不留兼容后门。
   */
  may_exec: z.boolean().default(false),
}).superRefine((rec, ctx) => {
  // url is optional ONLY for mailbox transport (pure-NAT peers have no public
  // url). push/ws still require a reachable url. spec §6.
  if (rec.transport !== 'mailbox' && !rec.url) {
    ctx.addIssue({ code: 'custom', path: ['url'], message: `url is required for transport '${rec.transport}'` })
  }
})

/** 与 hand list 一致。配对只确定本机角色，不能用来判断家里的电脑是否在线。 */
export function isConfiguredHand(config: AgentConfig): boolean {
  return !!config.yi_brain || !!config.a2a_agents?.some(a =>
    !(a.url && a.capabilities.includes('exec')) && (a.may_exec || a.outbound_api_key === 'unused'))
}

/** 「连接手机」是否已打开。只看配置，不受这次启动时网络状态影响。 */
export function isPhoneRemoteEnabled(config: Pick<AgentConfig, 'remote_tunnel' | 'relay_v2_url'>): boolean {
  return config.remote_tunnel === true && typeof config.relay_v2_url === 'string' && config.relay_v2_url.trim() !== ''
}

export const A2AListen = z.object({
  host: z.string().default('127.0.0.1'),
  port: z.number().int().min(1).max(65535),
})

export const YiHubListen = z.object({ host: z.string(), port: z.number() })
const YiSeat = z.object({ seatId: z.string().min(1), provider: z.string().min(1), egressTag: z.string().min(1).optional() })
export const YiBrain = z.object({
  url: z.string().optional(),
  relay: z.object({ relayUrl: z.string().min(1), hubDaemonId: z.string().min(1) }).optional(),
  handId: z.string(),
  authToken: z.string().min(16),
  capabilities: z.array(z.string().min(1)).optional(),
  seats: z.array(YiSeat).optional(),
  /** 静音后台手(macOS,Wave 4A-1):daemon 降到后台 QoS、委派子进程走非交互环境。见 lib/macos-quiet.ts。
   *  写坏了(非布尔)只丢这一项 —— 一个开关不该让这只手连不上。 */
  quiet: z.boolean().optional().catch(undefined),
}).refine(b => b.url !== undefined || b.relay !== undefined, { message: 'yi_brain needs url or relay' })
// `name`:显示名(trim 后非空、≤64)。写坏了只丢 name、不丢整条凭据 —— 一个显示名不该让这只手连不上。
export const YiHandCredential = z.object({
  handId: z.string().min(1),
  authToken: z.string().min(16),
  name: z.string().trim().min(1).max(64).optional().catch(undefined),
})
export const HubHaSettings = z.object({
  role: z.enum(['primary', 'standby']),
  initialEpoch: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  appTakeoverMs: z.number().min(0).finite().optional(),
  wechatTakeoverMs: z.number().min(0).finite().optional(),
  tickIntervalMs: z.number().positive().finite().optional(),
})

/** `continuity_sync`(2026-12-06):整块要么合格要么丢掉(读盘时)。clusterId 会变成路径 / 对象键的一段,适配器另外再查一遍。 */
export const ContinuitySyncSettings = z.object({
  clusterId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/),
  intervalMinutes: z.number().positive().optional(),
  includeClusterIdentity: z.boolean().optional(),
  keyFile: z.string().min(1).optional(),
  target: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('dir'), dirPath: z.string().min(1) }),
    z.object({
      kind: z.literal('s3'), endpoint: z.string().min(1), bucket: z.string().min(1), region: z.string().optional(),
      accessKeyId: z.string().min(1), secretAccessKey: z.string().min(1), prefix: z.string().optional(),
    }),
  ]),
})
export type ContinuitySyncSettings = z.infer<typeof ContinuitySyncSettings>

export const ForwardBudgetConfig = z.object({
  per_sender: z.number().int().positive(),
  window_ms: z.number().int().positive(),
})

/**
 * `self_change` 整块的 schema。`.strict()` 是有意的:这一块里每个键都直接决定
 * 流水线花多少钱、跑多久、什么时候停机,**打错一个键名要被看见,而不是被静默
 * 忽略然后按缺省值烧 20 刀**。任何一处不合格(错类型、错键名)⇒ loadAgentConfig
 * 丢掉整块 + 日志一行,其余字段不受影响。
 */
export const SelfChangeSettings = z.object({
  repo_url: z.string().optional(),
  branch: z.string().optional(),
  workdir: z.string().optional(),
  // 预算是钱,允许小数(0.5 刀也是个有效的封顶)。
  implement_budget_usd: z.number().positive().optional(),
  review_budget_usd: z.number().positive().optional(),
  max_turns: z.number().int().positive().optional(),
  max_per_day: z.number().int().positive().optional(),
  approval_timeout_h: z.number().positive().optional(),
  selftest_executor: z.string().optional(),
  selftest_provider: z.string().optional(),
  halted_at: z.number().int().positive().optional(),
  halt_reason: z.string().optional(),
  // 归零是正常写法(report 步成功后清零),所以 nonnegative 不是 positive ——
  // 写 positive 的话 `fail_streak: 0` 会让整块在下次 load 时被丢掉。
  fail_streak: z.number().int().nonnegative().optional(),
}).strict()

export type SelfChangeSettings = z.infer<typeof SelfChangeSettings>

const CliAutoUpgradeSettings = z.object({
  enabled: z.boolean().optional(),
  check_hour: z.number().int().min(0).max(23).optional(),
  per_cli: z.record(z.string(), z.object({ enabled: z.boolean().optional() })).optional(),
})
export type CliAutoUpgradeSettings = z.infer<typeof CliAutoUpgradeSettings>

export type A2AAgentRecord = z.infer<typeof A2AAgentRecord>
export type A2AListen = z.infer<typeof A2AListen>
export type YiHubListen = z.infer<typeof YiHubListen>
export type YiBrain = z.infer<typeof YiBrain>
export type YiHandCredential = z.infer<typeof YiHandCredential>
export type HubHaSettings = z.infer<typeof HubHaSettings>
export type ForwardBudgetConfig = z.infer<typeof ForwardBudgetConfig>

const AcpAgentEntry = z.object({ id: z.string(), name: z.string(), command: z.string(), args: z.array(z.string()).optional(), auth_method: z.string().max(64).optional() })

const ModelContextWindow = z.object({provider:z.string().min(1).max(64),address:z.string().refine(s=>s==='default'||URL.canParse(s)),model:z.string().min(1).max(200),windowTokens:z.number().int().min(1024).max(10_000_000)}).strict()
const CheckupLimits = z.object({maxOutputTokens:z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),maxRequests:z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional()}).strict()
const CheckupSettings = z.object({short:CheckupLimits.optional(),full:CheckupLimits.optional()}).strict()
const AskOpinionSettings = z.object({
  min_interval_ms: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  daily_limit: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  backoff_base_ms: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
  backoff_max_ms: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
})
const AgentConfigSchema = z.object({
  checkup:CheckupSettings.optional(),
  modelContextWindows:z.array(ModelContextWindow).max(200).optional(),
  provider: z.enum(PROVIDER_IDS).default('claude'),
  model: z.string().optional(),
  claudeModel: z.string().optional(),
  codexModel: z.string().optional(),
  cursorModel: z.string().optional(),
  grokModel: z.string().optional(),
  grokBin: z.string().optional(),
  openaiBaseUrl: z.string().optional(),
  openaiModel: z.string().optional(),
  openaiEvalModel: z.string().optional(),
  openaiAliases: z.record(z.string(), z.string()).optional(),
  geminiModel: z.string().optional(),
  agyModel: z.string().optional(),
  agyBin: z.string().optional(),
  cursorAgentBin: z.string().optional(),
  acp_agents: z.array(AcpAgentEntry).max(20).optional(),
  remote_tunnel: z.boolean().optional(),
  remote_relay_url: z.string().optional(),
  relay_v2_url: z.string().optional(),
  account_enabled: z.boolean().optional(),
  account_origin: z.string().optional(),
  ask_opinion: AskOpinionSettings.optional(),
  turnJudgeProvider: z.string().optional(),
  cheapEvalProvider: z.string().optional(),
  taskProvider: z.string().optional(),
  jobProvider: z.string().optional(),
  delegatePeer: z.string().optional(),
  trusted_providers: z.array(z.string()).optional(),
  disabled_providers: z.array(z.string()).optional(),
  cli_auto_upgrade: CliAutoUpgradeSettings.optional(),
  delegateOpenai: z.boolean().optional(),
  dangerouslySkipPermissions: z.boolean().default(true),
  autoStart: z.boolean().default(true),
  closeStopsDaemon: z.boolean().default(false),
  a2a_listen: A2AListen.optional(),
  yi_hub_listen: YiHubListen.optional(),
  yi_brain: YiBrain.optional(),
  continuity_sync: ContinuitySyncSettings.optional(),
  yi_hub_relay: z.boolean().optional(),
  yi_hands: z.array(YiHandCredential).optional(),
  yi_reconnect_grace_ms: z.number().int().min(0).optional(),
  hub_ha: HubHaSettings.optional(),
  a2a_agents: z.array(A2AAgentRecord).optional()
    .superRefine((arr, ctx) => {
      const ids = new Set<string>()
      for (const a of arr ?? []) {
        if (ids.has(a.id)) ctx.addIssue({ code: 'custom', message: `duplicate a2a agent id: ${a.id}` })
        ids.add(a.id)
      }
    }),
  bot_name: z.string().nullable().optional(),
  dialogue_lock_hash: z.string().optional(),
  social_enabled: z.boolean().optional(),
  social_disclosure_policy: z.string().optional(),
  mailbox_relays: z.array(z.string().url()).optional(),
  forward_budget: ForwardBudgetConfig.optional(),
  self_agent_id: z.string().optional(),
  knowledge_enabled: z.boolean().optional(),
  knowledge_source_dir: z.string().optional(),
  knowledge_embed_model: z.string().optional(),
  knowledge_embed_script: z.string().optional(),
  knowledge_embed_runtime: z.enum(['python', 'js']).optional(),
  knowledge_owner: z.string().optional(),
  day_tz_offset_minutes: z.number().int().min(-720).max(840).nullable().optional(),
  workbench_unattended_ack_at: z.number().int().positive().optional(),
  // 两档都允许 0(=立刻关);负数由 service 侧当缺省处理。
  workbench_retained_idle_close_ms: z.number().int().nonnegative().optional(),
  workbench_handoff_grace_ms: z.number().int().nonnegative().optional(),
  self_change: SelfChangeSettings.optional(),
  restart_notice: z.object({
    enabled: z.boolean().optional(),
    min_downtime_s: z.number().nonnegative().optional(),
    min_interval_h: z.number().nonnegative().optional(),
  }).strict().optional(),
})

/**
 * Parse and validate an agent config object using the Zod schema.
 * Throws a ZodError (with descriptive messages) on invalid input.
 * Use this when you have a raw/untrusted object (e.g. loaded from disk
 * by a caller that wants strict validation).
 */
export function parseAgentConfig(raw: unknown): AgentConfig {
  return AgentConfigSchema.parse(raw) as AgentConfig
}

const CONFIG_FILE = 'agent-config.json'

export function loadAgentConfig(stateDir: string): AgentConfig {
  try {
    const raw = stripBom(readFileSync(join(stateDir, CONFIG_FILE), 'utf8'))
    const parsed = JSON.parse(raw) as Partial<AgentConfig> & { keepAlive?: boolean }
    const dangerouslySkipPermissions = parsed.dangerouslySkipPermissions ?? true
    const autoStart = parsed.autoStart ?? true
    const closeStopsDaemon = parsed.closeStopsDaemon ?? false
    // 名单来自 lib/provider-ids(唯一事实源)。以前这里手写五家、漏了 agy,
    // provider:"agy" 被静默映射成 claude —— 主人机器上就是这样跑了半个月。
    const provider: AgentProviderKind = isKnownProviderId(parsed.provider) ? parsed.provider : 'claude'
    // Preserve `model` for both providers. Pre-2026-05-08 only codex
    // honored it; claude inherited the spawned CLI's default which read
    // `~/.claude/.claude.json` and broke daemons whenever the user's
    // interactive alias was something the SDK subprocess couldn't resolve
    // (e.g. fast-mode `opus[1m]` returning 404 from 2.1.133).
    // Parse a2a fields through the sub-schemas so we get validated types.
    // safeParse: if the sub-field is malformed we silently drop it rather
    // than crashing the entire config load (same lenient posture as the
    // rest of this function).
    const modelContextWindows=Array.isArray(parsed.modelContextWindows)?parsed.modelContextWindows.flatMap(value=>{const r=ModelContextWindow.safeParse(value);return r.success?[r.data]:[]}).slice(0,200):undefined
    const askOpinion = AskOpinionSettings.safeParse(parsed.ask_opinion).data
    const a2aListen = parsed.a2a_listen != null
      ? A2AListen.safeParse(parsed.a2a_listen).data
      : undefined
    const yiHubListen = parsed.yi_hub_listen != null ? YiHubListen.safeParse(parsed.yi_hub_listen).data : undefined
    const yiBrainParsed = parsed.yi_brain != null ? YiBrain.safeParse(parsed.yi_brain).data : undefined
    // 坏掉的 quiet 被 .catch 成 undefined —— 别留一个 `quiet: undefined` 键(同 yi_hands 的 name)。
    const yiBrain = yiBrainParsed && yiBrainParsed.quiet === undefined
      ? (({ quiet: _drop, ...rest }) => rest)(yiBrainParsed)
      : yiBrainParsed
    const continuitySync = parsed.continuity_sync != null ? ContinuitySyncSettings.safeParse(parsed.continuity_sync).data : undefined
    // 逐条挑合格的(跟 a2a_agents 一样):一条写坏了不连累别的手。
    const yiHands = Array.isArray(parsed.yi_hands)
      ? parsed.yi_hands.flatMap(r => {
          const result = YiHandCredential.safeParse(r)
          if (!result.success) return []
          // 坏掉的 name 被 .catch 成 undefined —— 别留一个 `name: undefined` 键。
          const { name, ...cred } = result.data
          return [name !== undefined ? { ...cred, name } : cred]
        })
      : undefined
    const yiGrace = typeof parsed.yi_reconnect_grace_ms === 'number' && Number.isSafeInteger(parsed.yi_reconnect_grace_ms) && parsed.yi_reconnect_grace_ms >= 0
      ? parsed.yi_reconnect_grace_ms : undefined
    const hubHa = parsed.hub_ha != null ? HubHaSettings.safeParse(parsed.hub_ha).data : undefined
    // 读盘不经 zod:手改出错的条目(null / 缺字段)逐条丢掉,别让 wire-workbench 在开机时读 agent.id 崩掉(2026-10-10)
    const acpAgents = Array.isArray(parsed.acp_agents)
      ? parsed.acp_agents.flatMap(r => { const result = AcpAgentEntry.safeParse(r); return result.success ? [result.data] : [] }).slice(0, 20)
      : undefined
    const a2aAgentsRaw = Array.isArray(parsed.a2a_agents) ? parsed.a2a_agents : undefined
    const a2aAgents = a2aAgentsRaw != null
      ? a2aAgentsRaw.flatMap(r => {
          const result = A2AAgentRecord.safeParse(r)
          return result.success ? [result.data] : []
        })
      : undefined
    // self_change:整块要么全对要么不要(见 SelfChangeSettings 的 .strict())。
    // 这里比别处吵一句 —— 静默丢掉预算/停机配置,主人只会在账单上发现。
    let selfChange: SelfChangeSettings | undefined
    if (typeof parsed.self_change === 'object' && parsed.self_change !== null) {
      const result = SelfChangeSettings.safeParse(parsed.self_change)
      if (result.success) selfChange = result.data
      else console.warn(`[agent-config] self_change 配置不合格,整块忽略:${result.error.issues.map(i => `${i.path.join('.') || '(根)'}: ${i.message}`).join('; ')}`)
    }
    // `reply_delivery`(回复交付的回滚开关)D3 起退休:旧盘里还写着也照常开机 —— 和别的不认识的键一样,
    // 这里只挑认识的字段,它被安静地丢掉(下次 saveAgentConfig 也不会再写回去)。
    // CLI 自动升级:坏一项不该把整块(尤其 enabled)作废 —— 逐项挑合法的留下,其余由 core 侧补缺省。
    const cliAutoUpgrade = typeof parsed.cli_auto_upgrade === 'object' && parsed.cli_auto_upgrade !== null && !Array.isArray(parsed.cli_auto_upgrade)
      ? CliAutoUpgradeSettings.safeParse(parsed.cli_auto_upgrade).data ?? (() => {
          const r = parsed.cli_auto_upgrade as Record<string, unknown>
          return typeof r.enabled === 'boolean' ? { enabled: r.enabled } : undefined
        })()
      : undefined
    // 重启通知:逐项挑合法的留下(坏一项不该把 enabled 也作废)。
    const restartNotice = typeof parsed.restart_notice === 'object' && parsed.restart_notice !== null && !Array.isArray(parsed.restart_notice)
      ? (() => {
          const r = parsed.restart_notice as Record<string, unknown>
          const ok = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0
          return {
            ...(typeof r.enabled === 'boolean' ? { enabled: r.enabled } : {}),
            ...(ok(r.min_downtime_s) ? { min_downtime_s: r.min_downtime_s } : {}),
            ...(ok(r.min_interval_h) ? { min_interval_h: r.min_interval_h } : {}),
          }
        })()
      : undefined
    const forwardBudget = parsed.forward_budget != null
      ? ForwardBudgetConfig.safeParse(parsed.forward_budget).data
      : undefined

    return {
      provider,
      ...(CheckupSettings.safeParse(parsed.checkup).success?{checkup:CheckupSettings.parse(parsed.checkup)}:{}),
      ...(modelContextWindows?.length?{modelContextWindows}:{}),
      ...(typeof parsed.model === 'string' ? { model: parsed.model } : {}),
      ...(typeof parsed.claudeModel === 'string' ? { claudeModel: parsed.claudeModel } : {}),
      ...(typeof parsed.codexModel === 'string' ? { codexModel: parsed.codexModel } : {}),
      ...(typeof parsed.cursorModel === 'string' ? { cursorModel: parsed.cursorModel } : {}),
      ...(typeof parsed.grokModel === 'string' ? { grokModel: parsed.grokModel } : {}),
      ...(typeof parsed.grokBin === 'string' ? { grokBin: parsed.grokBin } : {}),
      ...(typeof parsed.openaiBaseUrl === 'string' ? { openaiBaseUrl: parsed.openaiBaseUrl } : {}),
      ...(typeof parsed.openaiModel === 'string' ? { openaiModel: parsed.openaiModel } : {}),
      ...(typeof parsed.openaiEvalModel === 'string' && parsed.openaiEvalModel ? { openaiEvalModel: parsed.openaiEvalModel } : {}),
      ...(parsed.openaiAliases && Object.keys(parsed.openaiAliases).length > 0 ? { openaiAliases: parsed.openaiAliases } : {}),
      ...(typeof parsed.geminiModel === 'string' ? { geminiModel: parsed.geminiModel } : {}),
      ...(typeof parsed.agyModel === 'string' ? { agyModel: parsed.agyModel } : {}),
      ...(typeof parsed.agyBin === 'string' ? { agyBin: parsed.agyBin } : {}),
      ...(typeof parsed.cursorAgentBin === 'string' ? { cursorAgentBin: parsed.cursorAgentBin } : {}),
      ...(acpAgents && acpAgents.length ? { acp_agents: acpAgents } : {}),
      ...(typeof parsed.remote_tunnel === 'boolean' ? { remote_tunnel: parsed.remote_tunnel } : {}),
      ...(typeof parsed.remote_relay_url === 'string' ? { remote_relay_url: parsed.remote_relay_url } : {}),
      ...(typeof parsed.relay_v2_url === 'string' ? { relay_v2_url: parsed.relay_v2_url } : {}),
      ...(typeof parsed.account_enabled === 'boolean' ? { account_enabled: parsed.account_enabled } : {}),
      ...(typeof parsed.account_origin === 'string' ? { account_origin: parsed.account_origin } : {}),
      ...(askOpinion ? { ask_opinion: askOpinion } : {}),
      ...(typeof parsed.turnJudgeProvider === 'string' ? { turnJudgeProvider: parsed.turnJudgeProvider } : {}),
      ...(typeof parsed.cheapEvalProvider === 'string' ? { cheapEvalProvider: parsed.cheapEvalProvider } : {}),
      ...(typeof parsed.taskProvider === 'string' ? { taskProvider: parsed.taskProvider } : {}),
      ...(typeof parsed.jobProvider === 'string' ? { jobProvider: parsed.jobProvider } : {}),
      ...(typeof parsed.delegatePeer === 'string' ? { delegatePeer: parsed.delegatePeer } : {}),
      ...(Array.isArray(parsed.trusted_providers) ? { trusted_providers: parsed.trusted_providers } : {}),
      ...(Array.isArray(parsed.disabled_providers) ? { disabled_providers: parsed.disabled_providers } : {}),
      ...(cliAutoUpgrade ? { cli_auto_upgrade: cliAutoUpgrade } : {}),
      ...(typeof parsed.delegateOpenai === 'boolean' ? { delegateOpenai: parsed.delegateOpenai } : {}),
      dangerouslySkipPermissions,
      autoStart,
      closeStopsDaemon,
      ...(a2aListen ? { a2a_listen: a2aListen } : {}),
      ...(yiHubListen ? { yi_hub_listen: yiHubListen } : {}),
      ...(yiBrain ? { yi_brain: yiBrain } : {}),
      ...(continuitySync ? { continuity_sync: continuitySync } : {}),
      ...(typeof parsed.yi_hub_relay === 'boolean' ? { yi_hub_relay: parsed.yi_hub_relay } : {}),
      ...(yiHands && yiHands.length > 0 ? { yi_hands: yiHands } : {}),
      ...(yiGrace !== undefined ? { yi_reconnect_grace_ms: yiGrace } : {}),
      ...(hubHa ? { hub_ha: hubHa } : {}),
      ...(a2aAgents && a2aAgents.length > 0 ? { a2a_agents: a2aAgents } : {}),
      ...(parsed.bot_name === null ? { bot_name: null } : {}),
      ...(typeof parsed.bot_name === 'string' ? { bot_name: parsed.bot_name } : {}),
      ...(typeof parsed.dialogue_lock_hash === 'string' ? { dialogue_lock_hash: parsed.dialogue_lock_hash } : {}),
      ...(typeof parsed.social_enabled === 'boolean' ? { social_enabled: parsed.social_enabled } : {}),
      ...(typeof parsed.social_disclosure_policy === 'string' ? { social_disclosure_policy: parsed.social_disclosure_policy } : {}),
      ...(Array.isArray(parsed.mailbox_relays) ? { mailbox_relays: parsed.mailbox_relays } : {}),
      ...(forwardBudget ? { forward_budget: forwardBudget } : {}),
      ...(typeof parsed.self_agent_id === 'string' ? { self_agent_id: parsed.self_agent_id } : {}),
      ...(typeof parsed.knowledge_enabled === 'boolean' ? { knowledge_enabled: parsed.knowledge_enabled } : {}),
      ...(typeof parsed.knowledge_source_dir === 'string' ? { knowledge_source_dir: parsed.knowledge_source_dir } : {}),
      ...(typeof parsed.knowledge_embed_model === 'string' ? { knowledge_embed_model: parsed.knowledge_embed_model } : {}),
      ...(typeof parsed.knowledge_embed_script === 'string' ? { knowledge_embed_script: parsed.knowledge_embed_script } : {}),
      ...(parsed.knowledge_embed_runtime === 'python' || parsed.knowledge_embed_runtime === 'js' ? { knowledge_embed_runtime: parsed.knowledge_embed_runtime } : {}),
      ...(typeof parsed.knowledge_owner === 'string' ? { knowledge_owner: parsed.knowledge_owner } : {}),
      ...(typeof parsed.day_tz_offset_minutes === 'number' ? { day_tz_offset_minutes: parsed.day_tz_offset_minutes } : {}),
      ...(typeof parsed.workbench_unattended_ack_at === 'number' ? { workbench_unattended_ack_at: parsed.workbench_unattended_ack_at } : {}),
      ...(typeof parsed.workbench_retained_idle_close_ms === 'number' ? { workbench_retained_idle_close_ms: parsed.workbench_retained_idle_close_ms } : {}),
      ...(typeof parsed.workbench_handoff_grace_ms === 'number' ? { workbench_handoff_grace_ms: parsed.workbench_handoff_grace_ms } : {}),
      ...(selfChange ? { self_change: selfChange } : {}),
      ...(restartNotice && Object.keys(restartNotice).length > 0 ? { restart_notice: restartNotice } : {}),
    }
  } catch (err) {
    // 文件不在 = 新装,照常用缺省;文件在但读不出来 = 被写坏了 —— 以前这里一声不吭地退回缺省,主人只看到「配置怎么
    // 全没了」。现在记一行(3e,2026-10-22);saveAgentConfig 也会拒绝拿缺省覆盖这个坏文件(见下)。
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') log('CONFIG', `agent-config.json 读不出来,这次按缺省跑(文件没动):${err instanceof Error ? err.message : String(err)}`)
    return { provider: 'claude', dangerouslySkipPermissions: true, autoStart: true, closeStopsDaemon: false }
  }
}

/** Injection seam for {@link makeMtimeCachedConfigReader} — real impls hit
 *  the filesystem; tests stub both to drive cache behaviour deterministically
 *  (no reliance on millisecond-granular mtime between two writes). */
export interface CachedConfigReaderDeps {
  /** Cache signature of the config file — `${mtimeMs}:${size}`, or `"absent"`
   *  if it can't be stat'd (missing / unreadable). Including size as well as
   *  mtime closes the same-millisecond / coarse-mtime collision: a `/model`
   *  switch changes the serialized length, so the signature changes even when
   *  two writes share an mtime. A stable `"absent"` keeps the cache warm while
   *  the file legitimately doesn't exist yet. */
  statSig: (path: string) => string
  load: (stateDir: string) => AgentConfig
}

/**
 * Build a config reader that re-parses `agent-config.json` only when its
 * mtime changes — otherwise it returns the cached object. This is what lets
 * an operator's `/model` switch (which rewrites the file) take effect on the
 * next agent spawn WITHOUT a daemon restart: the daemon captured the model
 * once at boot and baked it into a closure, so a change went unseen until
 * restart (the reported P4). The daemon wires this into the per-spawn
 * `sdkOptionsForProject` closure; the new model applies to the next session
 * spawned per chat (an in-flight session keeps its model until released).
 *
 * The mtime check is one `stat` per spawn (cheap) instead of a full read +
 * JSON parse; a cache hit skips both.
 */
export function makeMtimeCachedConfigReader(
  stateDir: string,
  deps?: Partial<CachedConfigReaderDeps>,
): () => AgentConfig {
  const statSig = deps?.statSig ?? ((p: string) => {
    try { const st = statSync(p); return `${st.mtimeMs}:${st.size}` } catch { return 'absent' }
  })
  const load = deps?.load ?? loadAgentConfig
  const path = join(stateDir, CONFIG_FILE)
  let cached: { sig: string; config: AgentConfig } | null = null
  return () => {
    const sig = statSig(path)
    if (cached && cached.sig === sig) return cached.config
    const config = load(stateDir)
    cached = { sig, config }
    return config
  }
}

/**
 * Every top-level key {@link AgentConfig} owns. Typed as `Record<keyof AgentConfig, true>` so adding a field to the
 * interface without listing it here is a compile error: a key missing from this table would be treated as "unknown"
 * by {@link saveAgentConfig} and survive a save that meant to clear it.
 */
const AGENT_CONFIG_KEY_TABLE: Record<keyof AgentConfig, true> = {
  provider: true, checkup: true, model: true, modelContextWindows: true,
  // `*Model` pins — one per executor (EXECUTOR_FACTS[id].modelField), plus the eval-only openai pin.
  claudeModel: true, codexModel: true, cursorModel: true, grokModel: true, openaiModel: true, geminiModel: true, agyModel: true,
  openaiEvalModel: true,
  grokBin: true, openaiBaseUrl: true, openaiAliases: true, agyBin: true, cursorAgentBin: true, acp_agents: true,
  remote_tunnel: true, remote_relay_url: true, relay_v2_url: true, account_enabled: true, account_origin: true,
  ask_opinion: true, turnJudgeProvider: true, cheapEvalProvider: true, taskProvider: true, jobProvider: true, delegatePeer: true, trusted_providers: true, disabled_providers: true, cli_auto_upgrade: true,
  delegateOpenai: true, dangerouslySkipPermissions: true, autoStart: true, closeStopsDaemon: true, bot_name: true,
  a2a_listen: true, a2a_agents: true, mailbox_relays: true, dialogue_lock_hash: true,
  yi_hub_listen: true, yi_hub_relay: true, yi_hands: true, yi_brain: true, yi_reconnect_grace_ms: true,
  hub_ha: true, continuity_sync: true, social_enabled: true, social_disclosure_policy: true, forward_budget: true,
  self_agent_id: true, knowledge_enabled: true, knowledge_source_dir: true, knowledge_embed_model: true,
  knowledge_embed_script: true, knowledge_embed_runtime: true, knowledge_owner: true, day_tz_offset_minutes: true,
  workbench_unattended_ack_at: true, workbench_retained_idle_close_ms: true, workbench_handoff_grace_ms: true,
  self_change: true, restart_notice: true,
}

/** 这台停用的 provider。默认 provider 永远不算停用(手改配置写出矛盾时,宁可能说话)。 */
export function disabledProviders(cfg: Pick<AgentConfig, 'provider' | 'disabled_providers'>, defaultProvider: string = cfg.provider): ReadonlySet<string> {
  return new Set((cfg.disabled_providers ?? []).filter(id => id !== defaultProvider))
}

/**
 * Retired keys: once owned by AgentConfig, now deliberately dropped on the next save (they are *not* "someone
 * else's" keys to preserve). `keepAlive` (2026-04-29, crash-respawn is unconditional) and `reply_delivery` (D3).
 */
const RETIRED_AGENT_CONFIG_KEYS = ['keepAlive', 'reply_delivery'] as const

/** Reserved names in the agent-config namespace (owned by this build even though no field models them today). */
const RESERVED_AGENT_CONFIG_KEYS = ['a2a_server'] as const

/** Top-level keys whose value `saveAgentConfig`'s `config` argument is authoritative for (set, or cleared by absence). */
export const KNOWN_AGENT_CONFIG_KEYS: ReadonlySet<string> = new Set<string>([
  ...Object.keys(AGENT_CONFIG_KEY_TABLE),
  // Belt and braces: whatever EXECUTOR_FACTS names as a model field is ours too.
  ...Object.values(EXECUTOR_FACTS).map(f => f.modelField),
  ...RETIRED_AGENT_CONFIG_KEYS,
  ...RESERVED_AGENT_CONFIG_KEYS,
])

/**
 * 整份写回(调用方都是 load → 改 → save)。旧文件存在但读不出来 ⇒ 抛 UnreadableJsonError、不写:loadAgentConfig 在那种
 * 情况下给的是缺省值,写回去就把主人整份配置换成了缺省(3e,2026-10-22)。写法统一走 lib/json-file。
 *
 * Unknown top-level keys already on disk (written by a newer build, a plugin, or by hand) are preserved: load → save
 * must not silently delete what this build doesn't model. Known keys ({@link KNOWN_AGENT_CONFIG_KEYS}) are entirely
 * owned by `config` — absent there ⇒ removed from the file.
 */
export function saveAgentConfig(stateDir: string, config: AgentConfig): void {
  const file = join(stateDir, CONFIG_FILE)
  const preserved: Record<string, unknown> = {}
  if (existsSync(file)) {
    const existingRaw = readJsonObject(file)
    for (const [k, v] of Object.entries(existingRaw)) {
      if (!KNOWN_AGENT_CONFIG_KEYS.has(k)) preserved[k] = v
    }
  }
  writeJsonAtomic(file, { ...preserved, ...config }, { mode: 0o600 })
}

/**
 * Keys that describe *this machine's* place in the cluster, never the cluster itself: its HA role/epoch, its sync
 * target wiring, its hub listener, its own hand→brain link, its own a2a id. A continuity restore carries the
 * primary's agent-config.json; these keys must stay what the restoring machine (e.g. the standby) had.
 */
export const MACHINE_LOCAL_AGENT_CONFIG_KEYS = ['hub_ha', 'continuity_sync', 'yi_hub_listen', 'yi_brain', 'self_agent_id'] as const

/**
 * Merge a freshly restored agent-config.json with the local one it replaced: everything comes from `incomingRestored`
 * (cluster-shared: yi_hands, yi_hub_relay, relay_v2_url, remote_tunnel, providers …) except
 * {@link MACHINE_LOCAL_AGENT_CONFIG_KEYS}, which keep the local value — or stay absent if the local file had none.
 * No local file (`null`) ⇒ a fresh machine adopting the cluster: take the restored config as-is.
 */
export function mergeRestoredAgentConfig(
  localBeforeRestore: Record<string, unknown> | null,
  incomingRestored: Record<string, unknown>,
): Record<string, unknown> {
  if (!localBeforeRestore) return { ...incomingRestored }
  const out: Record<string, unknown> = { ...incomingRestored }
  for (const k of MACHINE_LOCAL_AGENT_CONFIG_KEYS) {
    if (k in localBeforeRestore) out[k] = localBeforeRestore[k]
    else delete out[k]
  }
  return out
}

function legacyModelField(provider: string): 'claudeModel' | 'codexModel' | undefined {
  if (provider === 'claude') return 'claudeModel'
  if (provider === 'codex') return 'codexModel'
}

/** Move a legacy pin before changing the configured provider or any model pin. */
export function migrateLegacyModel(config: AgentConfig): AgentConfig {
  const field = legacyModelField(config.provider)
  if (!field || config.model === undefined) return config
  const { model, ...rest } = config
  return { ...rest, [field]: config[field] ?? model }
}

/** The model id the configured provider actually reads (undefined if unset). */
export function activeModel(config: AgentConfig): string | undefined {
  return modelForProvider(config, config.provider)
}

/** A copy of the config with its default provider's pin updated. */
export function withActiveModel(config: AgentConfig, model: string | undefined): AgentConfig {
  return withModelForProvider(config, config.provider, model)
}

/** These providers omit the model on the next spawn when their CC pin is removed. */
export const canFollowCliDefault = (provider: string) => provider === 'claude' || provider === 'codex'

export function modelForProvider(config: AgentConfig, providerId: string): string | undefined {
  if (!isKnownProviderId(providerId)) return undefined
  const pin = config[EXECUTOR_FACTS[providerId].modelField]
  return pin ?? (config.provider === providerId && legacyModelField(providerId) ? config.model : undefined)
}

export function withModelForProvider(config: AgentConfig, providerId: string, model: string | undefined): AgentConfig {
  if (!isKnownProviderId(providerId)) return config
  return { ...migrateLegacyModel(config), [EXECUTOR_FACTS[providerId].modelField]: model }
}

/** Sub-project C default: 30 forwards/hour per upstream sender. Applied by
 *  resolveForwardBudget when the operator hasn't set config.forward_budget —
 *  the config field itself stays undefined (additive/optional), this is the
 *  one canonical place the default value lives. */
export const DEFAULT_FORWARD_BUDGET: { per_sender: number; window_ms: number } = { per_sender: 30, window_ms: 3_600_000 }

/** `config.forward_budget` if the operator set one, else {@link DEFAULT_FORWARD_BUDGET}. */
export function resolveForwardBudget(config: AgentConfig): { per_sender: number; window_ms: number } {
  return config.forward_budget ?? DEFAULT_FORWARD_BUDGET
}
