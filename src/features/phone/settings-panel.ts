import { CLI_SETUP_IDS } from '../../lib/executor-cli-setup'
import { EXECUTOR_FACTS } from '../../lib/executor-facts'
import { linkHomeStatus } from '../../domain/matters/phone-scope'
/**
 * settings-panel.ts — the WeChat-openable graphical settings page
 * (2026-08-25, owner: 微信用户不会背命令,前期一个设置面板能非常好地帮助他们).
 *
 * Shape: a tiny LAN-bound HTTP server inside the daemon. The owner asks for
 * 设置 in WeChat → the daemon mints a ONE-ACTIVE, 10-minute token and replies
 * with `http://<mac-lan-ip>:<port>/set?t=…`; tapping it opens a warm-paper
 * settings page in WeChat's built-in browser.
 *
 * Security posture:
 *  - the server starts LAZILY on first link request; before that, nothing
 *    listens. Once up, EVERY endpoint requires the current token — an idle
 *    panel is a wall of 401s.
 *  - one active token at a time (reissue revokes), TTL 10 min.
 *  - writes go through the same guarded primitives as everything else:
 *    normalizeUserName, chat-prefs store, config-surface's writable
 *    whitelist (further narrowed to PANEL_CONFIG_KEYS) with the standard
 *    config_changed audit.
 *  - dangerous / flow-shaped operations (provider switch, guest approval,
 *    pairing, restore, restart) are deliberately NOT here — they stay
 *    conversational where CC can confirm context.
 */
import { executorNames } from '../../domain/provider-display-names'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { normalizeUserName } from '../../lib/user-name'
import { writeConfigKey, readConfigSurface } from '../../daemon/config-surface'
import { kickAtelierModelProvision, readModelStatus, shouldProvisionOnConfigChange } from '../atelier'
import { makePortraitPng, type PortraitRender } from '../../daemon/portrait-png'
import { safeSvgFile, EXPIRED_HTML, SW_JS, M_BOOTSTRAP_HTML, pageHtml, phoneHtml } from './settings-panel-html'
import { disabledProviders, loadAgentConfig, saveAgentConfig, modelForProvider } from '../../lib/agent-config'
import { saveLlmKey } from '../../daemon/llm-keys'
import { PROVIDER_SETUP_HINTS, type LlmHealthReport } from '../../daemon/llm-health'
import { capabilitiesFor } from '../../domain/capability-matrix'
import { GROK_PHONE_LOGIN_HINT, grokHomeProblem } from '../../lib/grok-home'
import { providerDenialFor } from '../../domain/provider-policy'
import { PROVIDER_IDS } from '../../lib/provider-ids'
import { buildFeed, FEED_DEFAULT_LIMIT, dayKey, type FeedSources, type TurnLite } from './mobile-feed'
import presenceArt from './mobile-presence-art.json'
import { MOBILE_BRAND_ICON_PNG, MOBILE_BRAND_ICON_SIZES } from './mobile-brand-icon'
import { mobileChatRoutes, type MobileChatDeps } from './mobile-chat'
import { mobileActivityRoutes } from './mobile-activity'
import { legacyRoutes } from './legacy-routes'
import { combinePhoneRoutes, lookupPhoneRoute, ownsMethod, routePhone, type PhoneHandler, type PhoneRouteTable } from '../../lib/phone-route-table'
import {mobileSessionContinueRoutes,mobileWorkbenchRoutes,mobileSayInput,type MobileMatterActions,type MobileUploadActions,type MobileSessionContinueActions} from './mobile-workbench'
import {MAX_MOBILE_DETAIL_BYTES,mobileMatterDetailResponse} from './mobile-matter-response'
import {mobileHomeFocus} from './mobile-home-focus'
import type {MatterSayInput} from '../../app/matters/service'
import { MATTER_KINDS, type MatterKindT, pairCheckCode, PushPlatform, pushTokenValid, type PushPlatformT } from '@wechat-cc/protocol'
import type { Presence } from '../../domain/companion-presence'
import type { CatchRow } from '../../adapters/store/journal-store'
import type { PlanLogEntry } from '../../domain/companion-plan'

export const SETTINGS_LINK_TTL_MS = 10 * 60_000

/** Config-surface keys the panel may show/write (surface whitelist ∩ panel). */
export const PANEL_CONFIG_KEYS: readonly string[] = [
  'bot_name', 'model', 'knowledge_enabled', 'social_enabled', 'autoStart',
  'companion.atelier_mode',
  'companion.project_memory_into_sessions',
  // 「模型与后端」一块(2026-09-08):各家模型、/api 地址、后台评估用哪家。
  'openaiModel', 'openaiBaseUrl', 'agyModel', 'cursorModel', 'geminiModel', 'cheap_eval_provider', 'trusted_providers',
  'provider',
]

/** 面板「模型与后端」表格覆盖的六家,顺序即显示顺序。 */
const PANEL_PROVIDERS = PROVIDER_IDS
const ALIAS_RE = /^[A-Za-z0-9._-]{1,32}$/
const MODEL_NAME_RE = /^[A-Za-z0-9._/:-]{1,100}$/

const PREF_KEYS = new Set(['split', 'care', 'stickers', 'hunt'])
/** 中继手 id(与 `wechat-cc hand invite` 同一条规矩):小写字母数字开头,最长 64。 */
const HAND_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/
const HAND_NAME_MAX = 64
/**
 * 「多机协同与容灾」里只在家做的三个操作:生成配对口令(口令就是一把接进大脑的钥匙)、移除一台手(会把它锁在门外)、
 * 把主权技能库同步进这台电脑的 Claude / Codex CLI(会改本机 CLI 的技能目录)。
 * 路由表(packages/protocol/src/routes.ts)的 lanOnlyOps 是冻结的快照,这几条不进那张表 —— 在 apply 处理器里另挡一道。
 */
const PAI_LAN_ONLY_OPS: ReadonlySet<string> = new Set(['mint_hand_invite', 'revoke_relay_hand', 'sync_skills_vault'])
/** 技能库 / 远程手进度在 state 里最多带几条(页面只给人扫一眼,不是全量导出)。 */
const PAI_SKILLS_MAX = 200
const PAI_PROGRESS_MAX = 20

/**
 * 设置页「多机协同与容灾」的只读状态(PAI,2026-12)。全是给人看的字段:S3 密钥、手的令牌一律不在这里
 * (面板按这个形状逐字段抄一遍,deps 多给的字段不会漏进 /set/api/state)。
 */
export interface SettingsPanelPaiState {
  hubHa: {
    configured: boolean
    role: 'primary' | 'standby' | 'fenced'
    epoch: number
    primaryOnline: boolean
    appPromoted: boolean
    wechatPromoted: boolean
    canConfirmWechatTakeover: boolean
  } | null
  continuity: {
    configured: boolean
    clusterId: string
    targetSummary: string
    publishingEnabled: boolean
    lastSync: { at: string; ok: boolean; epoch?: number; error?: string } | null
  } | null
  hands: Array<{
    id: string
    name: string
    online: boolean
    reconnecting?: boolean
    own?: boolean
    capabilities: string[]
    seats: Array<{ seatId: string; provider: string; egressTag?: string }>
  }>
  /** 主权技能库(Sovereign Skills Vault)里的技能:只有名字和文件数,不带技能正文。 */
  skills?: Array<{ slug: string; name: string; filesCount: number }>
  /** 远程手最近几步(活儿跑到哪了):给人看的短摘要。 */
  recentProgress?: Array<{ handId: string; taskId: string; kind: string; summary: string; at: number }>
}

/** 「多机协同与容灾」的读与四个动作(组装的地方注入;面板不 import daemon 那边的主备 / 容灾 / 乙)。缺哪个动作 ⇒ 那个 op 回 unavailable。 */
export interface SettingsPanelPaiDeps {
  readState(): SettingsPanelPaiState
  /** 备机:主人确认接管微信收发(主机真的不在了)。 */
  confirmWechatTakeover?(): Promise<{ ok: boolean; steps?: string[]; error?: string }>
  /** 立即备份一次(容灾快照)。 */
  syncContinuityNow?(): Promise<{ ok: boolean; epoch?: number; error?: string }>
  /** 生成零 VPN 配对口令(wcc-hand://…),给另一台电脑 `wechat-cc hand relay-join`。 */
  mintHandInvite?(o: { id: string; name?: string }): Promise<{ ok: boolean; uri?: string; handId?: string; error?: string }>
  /** 移除一台配对过的中继手(吊销它的令牌)。 */
  revokeHand?(id: string): Promise<{ ok: boolean; error?: string }>
  /** 切换一台配对过的中继手是不是「这是我用的电脑」。 */
  setOwnComputer?(id: string, active: boolean): { ok: true; id: string; active: boolean; online: boolean } | { ok: false; error: string }
  /** 把主权技能库同步到这台电脑的 Claude / Codex CLI(只在家做)。 */
  syncSkillsVault?(): Promise<{ ok: boolean; synced?: string[]; skippedUnmanaged?: string[]; error?: string }>
}

/** apply 的回包:老几个 op 只有 ok / error / restart;PAI 那几个多带结果字段。 */
export interface SettingsPanelApplyResult {
  ok: boolean
  error?: string
  restart?: 'requested' | 'required'
  steps?: string[]
  epoch?: number
  uri?: string
  handId?: string
  id?: string
  active?: boolean
  online?: boolean
  synced?: string[]
  skippedUnmanaged?: string[]
}
const PERSONA_MAX_CHARS = 8000

export interface SettingsPanelDeps {
  stateDir: string
  ownerChatId: () => string | null
  uploads?:MobileUploadActions
  chatPrefs: {
    get(chatId: string): Record<string, unknown>
    set(chatId: string, patch: Record<string, unknown>): Record<string, unknown>
  }
  getUserName: (chatId: string) => string | null
  setUserName: (chatId: string, name: string) => Promise<void>
  /**
   * 随身 CC 数据面(待办) — 注入 facts + 联系人显示名。缺省 ⇒ 手机页无待办区。
   * 改状态(P3c-3 起)不经这里:`/m/api/todo` 是别名,翻到 `POST /v1/knowledge/facts/set_fact_status`。
   */
  todos?: {
    facts: {
      findFacts(kind: string | null, predicate: string | null, query: string | null, status: string | null, limit: number | null): object
    }
    names: () => Array<{ username: string; display: string }>
  }
  /** 表情库(只读展示 + 图片文件服务)。 */
  stickers?: { list(): Array<{ file: string; tags: string[]; desc?: string }>; dir: string }
  /** 「CC 画的你」SVG → base64 PNG(给原生 App,收敛清单 ④)。测试注入;默认 macOS qlmanage(portrait-png.ts)。 */
  portraitRender?: PortraitRender
  /**
   * 随身 CC 首屏「伙伴的一天」的三个来源(spec 2026-09-06-mobile-home-feed §5.4)。
   * 缺省 ⇒ /m/api/home 三项 sources_degraded。IO 全在这里,mobile-feed.ts 是纯函数。
   */
  feed?: {
    journal: { list(limit?: number): readonly CatchRow[] }
    planLogDays: (days: number) => readonly PlanLogEntry[]
    turnsRecent: (limit: number) => readonly TurnLite[]
    timezone: () => string
  }
  /** 三轴 presence,经 internal-api lifecycle.getPresence 共用。缺省/抛 ⇒ 手机页显示「不知道」。 */
  presence?: () => Promise<Presence | null>
  /** 分享一件事给合伙人(share-panel.ts)。缺省 ⇒ 分享令牌一律不认,和乱写的令牌一样 401。 */
  shares?: SharePort
  /** 手机洞察(批准说明 + 进展概括,spec 2026-09-30-tendhearth-app-v1 §5)。缺省 ⇒ /m/api/matter/insight 503。 */
  insight?: import('./phone-insight').PhoneInsight
  // 手机看改动、逐文件审阅(§5.3 / 2026-10-17)P3e 起是 /v1/matter/changes、review-* 那一个处理器(内部 API,MattersService 那一层)。
  /** 「一件事」(2026-09-16):手机看同一份 matter 列表 / 详情,并能往里说话。seenOnPhone 记「在手机露过面」。 */
  matters?: MobileMatterActions & {
    list(filter: { kind?: MatterKindT; statuses?: Array<'open' | 'replied' | 'done' | 'archived'>; limit?: number }): unknown[]
    detail(id: string): Promise<unknown> | unknown
    say(id: string, text: string, input?:MatterSayInput): Promise<unknown>
    seenOnPhone(id: string): void
    /** act 行带上发起方与最近那一轮(M5c);只在点名 kind=act 时调。缺省 ⇒ 原样。 */
    withActs?(matters: never[]): unknown[]
  }
  /** 跟 CC 说(spec 2026-10-01):主人对话一页 + 说一句。缺省 ⇒ /m/api/chat* 503。 */
  chat?: MobileChatDeps
  /**
   * 别的功能交来的 `/m/api/*` 处理器(架构终态 A5 · 手机):处理器归那个功能,表从它的 index.ts 导出,组装的地方
   * (wiring/wire-settings-panel.ts)填进来 —— 面板不 import 别的功能。现在是信、定时、终端会话(看着它跑 / 拍板 / 接着说)、
   * 记忆(整理好的那份 / 纠错)、表情原图(P3d-3 起后三样也搬回各自的功能)。
   * 路由表里登记了、这里没交 ⇒ 查不到(404);生产里组装的地方总会交(功能自己的 deps 缺了由它的处理器回 503)。
   */
  featureRoutes?: ReadonlyArray<PhoneRouteTable<unknown>>
  /** 「CC 做过的事」(B9):只给设备令牌。 */
  activity?: import('./mobile-activity').MobileActivityDeps
  /** 在手机上接着做电脑上的会话(spec 2026-10-01-tendhearth-continue-sessions)。缺省 ⇒ /m/api/session/continue 503。 */
  sessionContinue?: MobileSessionContinueActions
  /** 执行者 id → 正式名字(收敛清单 ⑥,接 registry.namesOf(id).name)。缺省 ⇒ 会话行不带 displayName,App 退回 id。 */
  executorName?: (id: string) => string
  /**
   * 主人「看到哪了」的水位(首屏算未读),与桌面觅食台同一个文件(一个主人一个水位)。缺省 ⇒ 当没有水位。
   * 推水位(P3c-3 起)不经这里:`/m/api/seen` 是别名,翻到 `POST /v1/journal/seen`。
   */
  seen?: { read: () => string | null }
  phoneJoinApprovals?: () => PhoneJoinApprovals | undefined
  /** 推送(中继 v2,spec 2026-09-30 §5)。缺省 ⇒ /m/api/push/* 503。按设备 id,不是令牌。 */
  push?: {
    register(deviceId: string, platform: PushPlatformT, token: string): boolean
    test(deviceId: string): Promise<{ ok: boolean; code: string }>
    unregister(deviceId: string): void
    forgetAll(): void
  }
  /** 远程隧道信息(启用时):relay wss + 本机 daemon id。手机页出门时用它
   *  经中继访问。缺省 ⇒ 手机页只能在同一 Wi-Fi 直连。 */
  remoteInfo?: () => { relay: string; id: string } | null
  /** agent-config.json 的 relay_v2_url 现在非空吗(桌面「连接手机」用;只读,主人事项)。缺省 ⇒ 当没开通。 */
  relayV2Configured?: () => boolean
  /** 这次启动时配置就要连中继吗(remote_tunnel 开 + relay_v2_url 非空;开机快照,wire-settings-panel 传入)。
   *  为 true 而运行中没有中继 = v2 身份坏了(relay-identity.json 读不出等),重启也换不来 ⇒ 不重启,直接
   *  relay_unavailable(否则每个新进程都会再重启一次,成了重启循环)。缺省 ⇒ false(当开机时没配)。 */
  remoteAtBoot?: boolean
  /** 远程访问一键开关(2026-08-26):读/写 remote_tunnel + 触发重启。
   *  缺省 ⇒ 设置页不显示远程访问开关。 */
  remote?: {
    isEnabled: () => boolean
    setEnabled: (on: boolean) => void
    requestRestart: () => void
  }
  /**
   * 「模型与后端」的数据源:哪些 provider 注册了、上次体检结果(只读缓存,
   * 面板绝不主动外呼)、key 配了没(只回 boolean)。缺省 ⇒ 表格只显示模型字段。
   */
  llm?: {
    registered: () => string[]
    cached: () => LlmHealthReport | null
    hasKey: (provider: 'openai' | 'gemini') => boolean
  }
  /** 改了要重启才生效的键(provider)写完后触发 daemon 重启。缺省 ⇒ 只写不重启,回复里说明。 */
  requestRestart?: (reason: string) => void
  /** config_changed audit sink (events store append) — best-effort. */
  audit?: (reasoning: string) => void
  log: (tag: string, line: string) => void
  now?: () => number
  /**
   * 内部 API 的 token-registry 窄接口(梳理第 6 步):链接令牌与设备令牌登记在这里,
   * 带 origin / routeAllow,撤销走 invalidateSession。缺省 ⇒ 面板自建一个(测试用)。
   */
  tokens?: PanelTokens
  /**
   * 面板收到的 `/v1/*` 交给内部 API 同一个分发(P3b,设计稿 2026-11-05-p3-one-route-family):令牌面板先认(device / link)、
   * routeAllow 先挡(`/v1` 那一行得有 `phone` 块才在 PHONE_ROUTES / LINK_ROUTES 里),分发那边再判一遍。缺省(测试)⇒ 404。
   * `/m/api/*` 照旧走面板自己的处理器表;手机独有的 `/v1` 行(只有 `phone` 块,P3d 起)处理器也在这张表里,不交给分发。
   */
  v1?: import('../../daemon/internal-api/types').PanelDispatch
  /** 「多机协同与容灾」(PAI,2026-12):主备 / 容灾快照 / 配对过的中继手。缺省 ⇒ state.pai 为 null,页面不出这一节。 */
  pai?: SettingsPanelPaiDeps
}

export interface SettingsPanel {
  joinCredentials: Pick<DeviceCredentials, 'reserveJoin' | 'activateJoin' | 'clearPendingJoin'>
  issueToken(): string
  validToken(t: string | null | undefined): boolean
  /** 当前还有效的链接令牌(没有或已过期就 null)—— 隧道只额外认这一个。 */
  activeLinkToken(): string | null
  /** 已配对设备的令牌 —— 隧道握手要逐个试(替代裸读 settings-devices.json)。 */
  deviceTokens(): string[]
  /** 隧道握手报的 App 构建号(M6b):是已配对设备的令牌才记(链接令牌不记),落在 settings-devices.json 那一台上。 */
  noteDeviceBuild(token: string, build: string): void
  /** `currentToken`:调用者自己的令牌,用来在设备列表里标「这台」。 */
  state(currentToken?: string | null): object
  apply(op: unknown): Promise<SettingsPanelApplyResult>
  /** Start the HTTP server (idempotent). port 0 = ephemeral. */
  start(port?: number): Promise<{ port: number }>
  stop(): Promise<void>
  /** Mint a fresh token and return the tappable URL (starts the server on
   *  first use). Null when no LAN address / no owner is resolvable. */
  linkUrl(): Promise<string | null>
  /** 桌面「连接手机」(spec 2026-10-01-tendhearth-pairing-ux §4.1):按需打开远程隧道;只在 v2 中继就绪时铸码。 */
  phoneLink(opts: { enableRemote: boolean }): Promise<PhoneLinkResult>
  /** 主人开一个分享链接(只在 v2 中继就绪时开;不替主人打开远程访问)。 */
  shareLink(matterId: string, name: unknown, mode?: unknown): ShareLinkResult
  /** 没撤销、没过期的分享令牌 —— 隧道握手的候选。 */
  shareTokens(): string[]
  /** 这枚分享令牌此刻还能用吗(撤销、过期、这件事归档都算不能)。 */
  shareTokenValid(token: string): boolean
  /** 已配对设备(不含令牌),桌面轮询「已连上」用。 */
  phoneDevices(): DeviceRow[]
  /** Route one request — shared by the LAN Bun.serve and the remote tunnel
   *  client, so /m/* and /set/* behave identically over both transports. */
  handleRequest(req: Request): Promise<Response>
  /** Route one request coming from an authenticated "own computer" hand over Yi (`desk/http`).
   *  Runs only `PHONE_ROUTES` (minus self-promotion / pairing / HTML shell) with `_via=tunnel` forced. */
  handleHandRequest(req: Request): Promise<Response>
  /** 处理器表里的键("METHOD /path"),scripts/phone-routes.guard.test.ts 对着路由表核对用。 */
  routeKeys(): string[]
  /** `/m/api/home` 的载荷,不经 HTTP(手机事件集线器的 `home` 主题用)。`work: false` 跳过「手头这件事」。 */
  home(limit: number, opts?: { work?: boolean }): Promise<HomePayload>
}

/** `/m/api/home` 的回包形状。 */
export interface HomePayload {
  ok: true
  synced_at: string
  today: string
  presence: Presence | null
  work?: Awaited<ReturnType<typeof mobileHomeFocus>>
  presence_error?: 'unavailable'
  unread: number
  seen_until: string | null
  events: ReturnType<typeof buildFeed>['events']
  next_cursor: ReturnType<typeof buildFeed>['next_cursor']
  sources_degraded: ReturnType<typeof buildFeed>['sources_degraded']
}

/** First non-internal IPv4 address (en0 preferred). Re-exported from
 *  lib/local-address —— 「本机对外该报哪个地址」现在只有那一处判定
 *  (配手的 `hand invite` 也要用它)。 */
export { lanIp } from '../../lib/local-address'
import { lanIp } from '../../lib/local-address'
import { serve, type Server } from '../../lib/runtime/http'
import { makeTokenRegistry, type PanelTokens } from '../../daemon/internal-api/token-registry'
import { deviceIdOf, makeDeviceCredentials, makeDeviceStore, type DeviceCredentials, type DeviceRow } from './device-store'
import { normalizeLang } from './phone-insight-llm'
import { LAN_ONLY_OPS, LINK_ROUTES, PHONE_ROUTES, phoneRouteAllowed } from './phone-routes'
import { ROUTES } from '@wechat-cc/protocol/routes'
import { makeRouteUsage } from '../../lib/route-usage'
import { phoneJoinHttpError, resolvePhoneJoin, type PhoneJoinApprovals } from '../../lib/phone-join-approval'
import { isTunnelDeviceRequest, phoneBuildOf, phoneClientOf, withPhoneClient } from './phone-client'
import { phoneLinkState, psetUrl, type PhoneLinkResult } from './phone-link'
import { isShareToken, shareRequest, shareUrl, type ShareLinkResult, type SharePort } from './share-panel'

/** 手机能看哪几件(P3c-1 起规矩在 domain/matters/phone-scope.ts,`/v1/matters`、`/v1/matter` 按 caller 用它)。 */
export { phoneMayOpenMatter } from '../../domain/matters/phone-scope'

const str = (v: unknown, max = 200): string => (typeof v === 'string' ? v.slice(0, max) : '')
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
const strList = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').map(x => x.slice(0, 64)) : [])
const HUB_ROLES: ReadonlySet<string> = new Set(['primary', 'standby', 'fenced'])

/**
 * 把注入的 PAI 状态按声明的形状逐字段抄一遍:deps 那边多带的字段(S3 secretAccessKey、手的 authToken……)
 * 进不了 /set/api/state;类型不对的字段落成安全的空值。
 */
export function projectPaiState(raw: SettingsPanelPaiState): SettingsPanelPaiState {
  const h = raw?.hubHa
  const c = raw?.continuity
  const ls = c?.lastSync
  return {
    hubHa: h ? {
      configured: h.configured === true,
      role: HUB_ROLES.has(h.role) ? h.role : 'fenced',
      epoch: num(h.epoch),
      primaryOnline: h.primaryOnline === true,
      appPromoted: h.appPromoted === true,
      wechatPromoted: h.wechatPromoted === true,
      canConfirmWechatTakeover: h.canConfirmWechatTakeover === true,
    } : null,
    continuity: c ? {
      configured: c.configured === true,
      clusterId: str(c.clusterId, 128),
      targetSummary: str(c.targetSummary),
      publishingEnabled: c.publishingEnabled === true,
      lastSync: ls ? {
        at: str(ls.at, 64),
        ok: ls.ok === true,
        ...(typeof ls.epoch === 'number' && Number.isFinite(ls.epoch) ? { epoch: ls.epoch } : {}),
        ...(typeof ls.error === 'string' ? { error: ls.error.slice(0, 160) } : {}),
      } : null,
    } : null,
    hands: (Array.isArray(raw?.hands) ? raw.hands : []).map(x => ({
      id: str(x.id, 64),
      name: str(x.name, HAND_NAME_MAX),
      online: x.online === true,
      ...(x.reconnecting === true ? { reconnecting: true } : {}),
      ...(typeof x.own === 'boolean' ? { own: x.own } : {}),
      capabilities: strList(x.capabilities),
      seats: (Array.isArray(x.seats) ? x.seats : []).map(seat => ({
        seatId: str(seat.seatId, 64),
        provider: str(seat.provider, 64),
        ...(typeof seat.egressTag === 'string' ? { egressTag: seat.egressTag.slice(0, 64) } : {}),
      })),
    })),
    ...(Array.isArray(raw?.skills) ? {
      skills: raw.skills.filter(x => x !== null && typeof x === 'object').slice(0, PAI_SKILLS_MAX).map(x => ({
        slug: str(x.slug, 64),
        name: str(x.name, 120),
        filesCount: Math.max(0, Math.floor(num(x.filesCount))),
      })),
    } : {}),
    ...(Array.isArray(raw?.recentProgress) ? {
      recentProgress: raw.recentProgress.filter(x => x !== null && typeof x === 'object').slice(0, PAI_PROGRESS_MAX).map(x => ({
        handId: str(x.handId, 64),
        taskId: str(x.taskId, 64),
        kind: str(x.kind, 32),
        summary: str(x.summary, 200),
        at: num(x.at),
      })),
    } : {}),
  }
}

/** 动作回包里的错误只带一行短的(不把堆栈 / 路径整段搬给手机)。 */
const paiError = (e: unknown): string => (typeof e === 'string' && e ? e.slice(0, 160) : 'failed')

export function makeSettingsPanel(deps: SettingsPanelDeps): SettingsPanel {
  const now = deps.now ?? (() => Date.now())
  let server: Server | null = null
  let remoteRestartRequested = false

  // 令牌都在内部 API 的 token-registry 里(梳理第 6 步):链接令牌 origin 'link'、
  // 10 分钟;长期设备令牌(随身 CC 配对)origin 'device'、永不过期但可按台撤销。
  // 设备的落盘与注册表同步只在 device-store.ts 的 makeDeviceCredentials 一处。
  const tokens: PanelTokens = deps.tokens ?? makeTokenRegistry(undefined, now)
  const noteRouteUsage = makeRouteUsage(deps.stateDir, now)
  const devices = makeDeviceCredentials({ store: makeDeviceStore(deps.stateDir, now, deps.ownerChatId), tokens, routeAllow: PHONE_ROUTES })
  devices.bootRegister()
  const portraitPng = makePortraitPng({ stateDir: deps.stateDir, ...(deps.portraitRender ? { render: deps.portraitRender } : {}) })
  /** 只认面板自己的两种令牌 —— 共享注册表后 session / file / operator 也能 resolve,必须挡住。 */
  const panelToken = (t: string | null | undefined) => {
    if (!t) return null
    const info = tokens.resolve(t)
    return info && (info.origin === 'device' || info.origin === 'link') ? info : null
  }
  const deviceIdOfSession = (sessionKey: string | undefined) =>
    sessionKey?.startsWith('device:') ? sessionKey.slice('device:'.length) : null
  const deviceList = (currentToken: string | null | undefined): Array<DeviceRow & { current: boolean }> => {
    const mine = deviceIdOfSession(panelToken(currentToken)?.sessionKey)
    return devices.list().map(d => ({ ...d, current: d.id === mine }))
  }

  const personaPath = (): string | null => {
    const owner = deps.ownerChatId()
    if (!owner || owner.includes('..') || owner.includes('/') || owner.includes('\\')) return null
    return join(deps.stateDir, 'memory', owner, 'persona.md')
  }

  /** 「模型与后端」:六家一行(注册/体检/模型),openai 的地址·key·别名,后台评估用谁。 */
  const modelsState = () => {
    const cfg = loadAgentConfig(deps.stateDir)
    const registered = new Set(deps.llm?.registered() ?? [])
    const report = deps.llm?.cached() ?? null
    const probe = new Map((report?.results ?? []).map(r => [r.provider, r]))
    const off = disabledProviders(cfg)
    const providers = PANEL_PROVIDERS.map(id => {
      const isReg = registered.has(id)
      const pr = probe.get(id)
      const unavailableReason = id === 'grok' ? grokHomeProblem(deps.stateDir) : capabilitiesFor(id).unavailableReason
      const status = !isReg ? 'unconfigured' : unavailableReason ? 'broken' : pr == null ? 'unknown' : pr.ok === true ? 'ok' : pr.ok === false ? 'broken' : 'unknown'
      return {
        id,
        // 设置页要分清「怎么连的」⇒ 用 settings 那种写法(收敛清单 ⑥;页面不再自带名字表)
        name: executorNames(id, [...registered]).settings,
        registered: isReg,
        model: modelForProvider(cfg, id) ?? null,
        status,
        ...(unavailableReason && isReg ? { error: id === 'grok' ? GROK_PHONE_LOGIN_HINT : unavailableReason } : pr?.error ? { error: pr.error.slice(0, 160) } : {}),
        ...(!isReg && off.has(id) ? { hint: '家里的电脑上停用了。' } : !isReg && PROVIDER_SETUP_HINTS[id] ? { hint: (CLI_SETUP_IDS as readonly string[]).includes(id) ? `${EXECUTOR_FACTS[id as keyof typeof EXECUTOR_FACTS].detect?.binary?.name ?? id}：到电脑上点一下接入。` : PROVIDER_SETUP_HINTS[id] } : {}),
        ...(pr?.latency_ms != null ? { latency_ms: pr.latency_ms } : {}),
      }
    })
    return {
      default_provider: cfg.provider,
      checked_at: report?.checked_at ?? null,
      providers,
      openai: {
        base_url: cfg.openaiBaseUrl ?? '',
        model: cfg.openaiModel ?? '',
        has_key: deps.llm?.hasKey('openai') ?? false,
        aliases: cfg.openaiAliases ?? {},
      },
      gemini: { has_key: deps.llm?.hasKey('gemini') ?? false },
      cheap: cfg.cheapEvalProvider ?? 'auto',
      // 非管理员可用哪些(null = 全部)。两张单子不是一回事:
      //  - shared_token:共享一把 trusted 钥匙(adminMcpTools=false)⇒ 面板上的 🔑 徽章;
      //  - guest_blocked:guest 一律拒的(共享钥匙的 + 约束不住自己工具面的 —— 能力表 confines 里有一件收不住,
      //    如走 ACP 的 cursor)⇒ 面板上"访客不可用"那句。cursor 不是共享钥匙,所以没有 🔑,
      //    但访客照样用不了 —— 两条规矩(core/provider-policy.ts)对得上。
      trusted_providers: cfg.trusted_providers ?? null,
      shared_token: PANEL_PROVIDERS.filter(id => { try { return capabilitiesFor(id).mcpTools !== 'none' && !capabilitiesFor(id).adminMcpTools } catch { return false } }),
      // 从 providerDenialFor 推出来,不另抄一遍规矩:面板说的和分派时真挡的永远是同一个判断。
      guest_blocked: PANEL_PROVIDERS.filter(id => providerDenialFor(id, 'guest', undefined) !== null),
    }
  }

  /** 「多机协同与容灾」:没接 ⇒ null(页面不出这一节);读的时候抛 ⇒ 也是 null,不让整页设置读不出来。 */
  const paiState = (): SettingsPanelPaiState | null => {
    if (!deps.pai) return null
    try { return projectPaiState(deps.pai.readState()) } catch (e) {
      deps.log('SETTINGS', `pai state 读不到: ${e instanceof Error ? e.message : e}`)
      return null
    }
  }

  /** PAI 的五个动作。不是这五个 op ⇒ null(交回给 apply 往下走)。 */
  const applyPai = async (b: Record<string, unknown>): Promise<SettingsPanelApplyResult | null> => {
    const pai = deps.pai
    if (b.op === 'confirm_wechat_takeover') {
      if (!pai?.confirmWechatTakeover) return { ok: false, error: 'unavailable' }
      deps.audit?.('主备接管:主人手动确认接管微信面')
      const r = await pai.confirmWechatTakeover()
      return r.ok
        ? { ok: true, ...(Array.isArray(r.steps) ? { steps: strList(r.steps) } : {}) }
        : { ok: false, error: paiError(r.error) }
    }
    if (b.op === 'sync_continuity_now') {
      if (!pai?.syncContinuityNow) return { ok: false, error: 'unavailable' }
      const r = await pai.syncContinuityNow()
      deps.audit?.(`容灾:主人手动备份一次 — ${r.ok ? '成功' : '没成'}`)
      return r.ok
        ? { ok: true, ...(typeof r.epoch === 'number' && Number.isFinite(r.epoch) ? { epoch: r.epoch } : {}) }
        : { ok: false, error: paiError(r.error) }
    }
    if (b.op === 'mint_hand_invite') {
      if (!pai?.mintHandInvite) return { ok: false, error: 'unavailable' }
      const id = typeof b.id === 'string' ? b.id.trim() : ''
      if (!HAND_ID_RE.test(id)) return { ok: false, error: 'invalid_id' }
      let name: string | undefined
      if (b.name !== undefined && b.name !== null && b.name !== '') {
        if (typeof b.name !== 'string') return { ok: false, error: 'invalid_name' }
        name = b.name.trim()
        // eslint-disable-next-line no-control-regex
        if (name.length > HAND_NAME_MAX || /[\u0000-\u001f\u007f]/.test(name)) return { ok: false, error: 'invalid_name' }
        if (!name) name = undefined
      }
      const r = await pai.mintHandInvite({ id, ...(name ? { name } : {}) })
      if (!r.ok || typeof r.uri !== 'string' || !r.uri) return { ok: false, error: paiError(r.error) }
      // 口令本身只回给这一次请求的主人(要抄到另一台电脑上),不进审计、不进日志。
      deps.audit?.(`多机:生成中继手配对口令(${id}${name ? `,「${name}」` : ''})— 设置面板`)
      return { ok: true, uri: r.uri, handId: typeof r.handId === 'string' && r.handId ? r.handId : id }
    }
    if (b.op === 'revoke_relay_hand') {
      if (!pai?.revokeHand) return { ok: false, error: 'unavailable' }
      const id = typeof b.id === 'string' ? b.id.trim() : ''
      if (!HAND_ID_RE.test(id)) return { ok: false, error: 'invalid_id' }
      const r = await pai.revokeHand(id)
      if (!r.ok) return { ok: false, error: paiError(r.error) }
      deps.audit?.(`多机:移除中继手 ${id} — 设置面板`)
      return { ok: true }
    }
    if (b.op === 'set_own_computer') {
      if (!pai?.setOwnComputer) return { ok: false, error: 'unavailable' }
      const id = typeof b.id === 'string' ? b.id.trim() : ''
      if (!HAND_ID_RE.test(id) || typeof b.active !== 'boolean') return { ok: false, error: 'invalid_value' }
      const r = pai.setOwnComputer(id, b.active)
      if (!r.ok) return { ok: false, error: paiError(r.error) }
      deps.audit?.(`多机:${b.active ? '打开' : '关闭'}「这是我用的电脑」(${id}) — 设置面板`)
      return r
    }
    if (b.op === 'sync_skills_vault') {
      if (!pai?.syncSkillsVault) return { ok: false, error: 'unavailable' }
      deps.audit?.('主权技能库:同步到本机 CLI')
      const r = await pai.syncSkillsVault()
      if (!r.ok) return { ok: false, error: paiError(r.error) }
      return {
        ok: true,
        ...(Array.isArray(r.synced) ? { synced: strList(r.synced).slice(0, PAI_SKILLS_MAX) } : {}),
        ...(Array.isArray(r.skippedUnmanaged) ? { skippedUnmanaged: strList(r.skippedUnmanaged).slice(0, PAI_SKILLS_MAX) } : {}),
      }
    }
    return null
  }

  const FEED_WINDOW_DAYS = 14
  const FEED_JOURNAL_LIMIT = 200
  const FEED_TURNS_LIMIT = 2000

  /** 三源各自 try;哪个抛就记 null(buildFeed 会翻译成 sources_degraded)。 */
  const collectSources = (): FeedSources => {
    const f = deps.feed
    if (!f) return { journal: null, thoughts: null, turns: null }
    const since = now() - FEED_WINDOW_DAYS * 86_400_000
    let journal: FeedSources['journal'] = null
    let thoughts: FeedSources['thoughts'] = null
    let turns: FeedSources['turns'] = null
    try { journal = f.journal.list(FEED_JOURNAL_LIMIT) } catch (e) { deps.log('SETTINGS', `feed journal 读不到: ${e instanceof Error ? e.message : e}`) }
    try { thoughts = f.planLogDays(FEED_WINDOW_DAYS) } catch (e) { deps.log('SETTINGS', `feed plan-log 读不到: ${e instanceof Error ? e.message : e}`) }
    try { turns = f.turnsRecent(FEED_TURNS_LIMIT).filter(t => t.endedAt >= since) } catch (e) { deps.log('SETTINGS', `feed turns 读不到: ${e instanceof Error ? e.message : e}`) }
    return { journal, thoughts, turns }
  }
  const feedTimezone = (): string => { try { return deps.feed?.timezone() || 'UTC' } catch { return 'UTC' } }
  const readSeen = (): string | null => { try { return deps.seen?.read() ?? null } catch { return null } }
  const parseLimit = (url: URL): number => {
    const n = Number(url.searchParams.get('limit'))
    return Number.isFinite(n) && n > 0 ? n : FEED_DEFAULT_LIMIT
  }

  // 随身 CC 首页数据:待办(活跃+最近了结,带显示名)、小像、表情库。
  const phoneState = (): { portrait: string | null } & Record<string, unknown> => {
    const owner = deps.ownerChatId()
    const names = new Map((deps.todos?.names() ?? []).map(c => [c.username, c.display]))
    const deco = (rows: Array<{ contact: string } & Record<string, unknown>>) =>
      rows.map(r => ({ ...r, display: names.get(r.contact) ?? r.contact }))
    const active = deps.todos
      ? deco(((deps.todos.facts.findFacts('obligation', null, null, 'active', 200) as { results?: never[] }).results ?? []))
      : []
    const settledAll = deps.todos
      ? deco(((deps.todos.facts.findFacts('obligation', null, null, 'resolved', 100) as { results?: never[] }).results ?? []))
      : []
    const cutoff = Math.floor(now() / 1000) - 7 * 86400
    const settled = settledAll.filter(r => {
      const u = (r as unknown as { updated_at?: number }).updated_at
      return typeof u === 'number' && u > cutoff
    }).slice(0, 20)
    let portrait: string | null = null
    if (owner) {
      const pp = join(deps.stateDir, 'memory', owner, 'portrait.svg')
      if (existsSync(pp)) portrait = safeSvgFile(pp)
    }
    return {
      ok: true,
      name: owner ? deps.getUserName(owner) ?? '' : '',
      todos: { active, settled },
      portrait,
      stickers: deps.stickers?.list() ?? [],
    }
  }

  /**
   * `/m/api/home` 的载荷(手机协议 v2 第 11 步抽出来):路由与手机事件集线器的 `home` 主题
   * 共用这一个构建函数,不经 HTTP。`work: false` 跳过「手头这件事」(要逐个读任务详情,
   * 集线器每 2 s 轮询一次时不该付这个钱;主题只取未读 / CC 状态 / 最新动态游标)。
   */
  const home = async (limit: number, opts: { work?: boolean } = {}): Promise<HomePayload> => {
    let presence: Presence | null = null
    let presenceFailed = false
    try { presence = (await deps.presence?.()) ?? null } catch (e) { presenceFailed = true; deps.log('SETTINGS', `presence 读不到: ${e instanceof Error ? e.message : e}`) }
    const tz = feedTimezone()
    const seenUntil = readSeen()
    const r = buildFeed(collectSources(), { ownerChatId: deps.ownerChatId(), timezone: tz, limit, seenUntil })
    return {
      ok: true,
      synced_at: new Date(now()).toISOString(),
      today: dayKey(now(), tz),
      presence,
      ...(opts.work === false ? {} : { work: await mobileHomeFocus(deps.matters) }),
      ...(presenceFailed ? { presence_error: 'unavailable' as const } : {}),
      unread: r.unread,
      seen_until: seenUntil,
      events: r.events,
      next_cursor: r.next_cursor,
      sources_degraded: r.sources_degraded,
    }
  }

  const json = (body: object, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8' } })

  const HAND_FORBIDDEN_ROUTES: ReadonlySet<string> = new Set([
    'POST /v1/hands/own',
    // PR 用的是家里的 GitHub 登录,合并要主人在手机上点两下:别的电脑不转
    'GET /v1/pulls', 'POST /v1/pulls/fix', 'POST /v1/pulls/merge',
    // 装插件、开关插件是在主脑上跑程序:别的电脑不转
    'GET /v1/plugins/market', 'POST /v1/plugins/market/add', 'POST /v1/plugins/market/switch',
    'GET /set',
    'GET /m',
    'POST /set/api/pair',
  ])
  const HAND_ALLOWED_ROUTES: ReadonlySet<string> = new Set(
    [...PHONE_ROUTES].filter(r => !HAND_FORBIDDEN_ROUTES.has(r)),
  )
  const HAND_FORBIDDEN_APPLY_OPS: ReadonlySet<string> = new Set([
    'set_own_computer',
    'revoke_relay_hand',
    'mint_hand_invite',
    'confirm_wechat_takeover',
    'forget_devices',
    'revoke_device',
    'unpair_self',
    'set_remote',
    'sync_skills_vault',
  ])
  const HAND_CALLER: NonNullable<ReturnType<typeof panelToken>> = {
    tier: 'admin',
    origin: 'device',
    sessionKey: 'hand',
    routeAllow: HAND_ALLOWED_ROUTES,
  }

  async function dispatchVerified(
    url: URL,
    req: Request,
    caller: NonNullable<ReturnType<typeof panelToken>>,
    deviceId: string | null,
    t: string | null,
    verifyGetToken: boolean,
  ): Promise<Response> {
    const finishRead = async (response: Promise<Response> | Response): Promise<Response> => {
      const result = await response
      return verifyGetToken && req.method === 'GET' && !panelToken(t) ? json({ error: 'unauthorized' }, 401) : result
    }
    if (url.pathname.startsWith('/v1/')) {
      const row = (ROUTES as Readonly<Record<string, { desktop?: object; phone?: object }>>)[`${req.method} ${url.pathname}`]
      if (!row?.desktop) {
        const local = lookupPhoneRoute(routes, req.method, url.pathname)
        if (local) return await finishRead(local(url, req, { t: t ?? 'hand', caller, deviceId }))
        if (row?.phone || Object.entries(ROUTES).some(([key, spec]) => key.slice(key.indexOf(' ') + 1) === url.pathname && spec.phone && !spec.desktop)) return json({ error: 'not_found' }, 404)
      }
      if (!deps.v1) return json({ error: 'not_found' }, 404)
      return await finishRead(deps.v1(req, caller, { frameBudget: MAX_MOBILE_DETAIL_BYTES, client: phoneClientOf(req) }))
    }
    return await finishRead(routePhone(routes, url, req, { t: t ?? 'hand', caller, deviceId }).then(result => result ?? json({ error: 'not_found' }, 404)))
  }

  // Shared router — the LAN Bun.serve and the remote tunnel client both call
  // this, so /m/* and /set/* behave identically over both transports.
  const handleRequest = async (req: Request): Promise<Response> => {
    const url = new URL(req.url)
    const t = url.searchParams.get('d') ?? url.searchParams.get('t')
    // 原生 App(中继 v2 帧)还是浏览器(直连 / v1 隧道):只看传输,见 phone-client.ts。下游建一件事时取它当出生地。
    return await withPhoneClient(phoneClientOf(req), () => routeRequest(url, t, req))
  }

  const handleHandRequest = async (req: Request): Promise<Response> => {
    const handUrl = new URL(req.url)
    handUrl.searchParams.set('_via', 'tunnel')
    const routeKey = `${req.method} ${handUrl.pathname}`
    if (HAND_FORBIDDEN_ROUTES.has(routeKey)) {
      deps.log('SETTINGS', `hand_forbidden path=${routeKey}`)
      return json({ error: 'hand_forbidden' }, 403)
    }
    if (!phoneRouteAllowed(HAND_ALLOWED_ROUTES, req.method, handUrl.pathname)) {
      deps.log('SETTINGS', `route_not_allowed origin=hand path=${routeKey}`)
      return json({ error: 'route_not_allowed' }, 403)
    }
    let forwardedReq = new Request(handUrl.toString(), req)
    if (routeKey === 'POST /set/api/apply') {
      const rawText = await req.text()
      let parsed: { op?: unknown } | null = null
      try { parsed = rawText ? (JSON.parse(rawText) as { op?: unknown }) : null } catch { return json({ ok: false, error: 'bad_json' }, 400) }
      if (typeof parsed?.op === 'string' && HAND_FORBIDDEN_APPLY_OPS.has(parsed.op)) {
        return json({ ok: false, error: 'hand_forbidden' }, 403)
      }
      forwardedReq = new Request(handUrl.toString(), { method: req.method, headers: req.headers, body: rawText })
    }
    return await withPhoneClient('app', () => dispatchVerified(handUrl, forwardedReq, HAND_CALLER, null, null, false))
  }

  const panel: SettingsPanel = {
    joinCredentials: devices,
    issueToken() {
      // 't' 前缀:手机页按首字母 'd' 认长期设备令牌,裸 hex 有 1/16 会被误认。
      // 同一时刻只一枚:发新的之前撤掉旧的。
      tokens.invalidateSession('link')
      const token = 't' + randomBytes(16).toString('hex')
      tokens.register(token, { tier: 'admin', origin: 'link', sessionKey: 'link', routeAllow: LINK_ROUTES, ttlMs: SETTINGS_LINK_TTL_MS })
      return token
    },

    activeLinkToken() {
      return tokens.listSessions('link')[0]?.token ?? null
    },

    deviceTokens() {
      return devices.tokens()
    },

    noteDeviceBuild(token, build) {
      if (devices.tokens().includes(token)) devices.noteBuild(deviceIdOf(token), build)
    },

    validToken(t) {
      return panelToken(t) !== null
    },

    state(currentToken) {
      const owner = deps.ownerChatId()
      if (!owner) return { ok: false, error: 'no_owner' }
      const pp = personaPath()
      const persona = pp && existsSync(pp) ? readFileSync(pp, 'utf8') : ''
      const config: Record<string, string | boolean | number | null> = {}
      for (const row of readConfigSurface(deps.stateDir)) {
        if (PANEL_CONFIG_KEYS.includes(row.key)) config[row.key] = row.value
      }
      return {
        ok: true,
        name: deps.getUserName(owner) ?? '',
        persona,
        prefs: deps.chatPrefs.get(owner),
        config,
        remote: deps.remote
          ? { available: true, enabled: deps.remote.isEnabled(), devices: deviceList(currentToken) }
          : { available: false, enabled: false, devices: [] },
        // Paint-set download progress so the phone can show "已开始 / 62%" right
        // after the owner flips the switch; the download itself runs on the Mac.
        atelier: { model_status: readModelStatus(deps.stateDir) },
        models: modelsState(),
        pai: paiState(),
      }
    },

    async apply(raw) {
      const owner = deps.ownerChatId()
      if (!owner) return { ok: false, error: 'no_owner' }
      const b = (raw ?? {}) as Record<string, unknown>
      try {
        const pai = await applyPai(b)
        if (pai) return pai
        if (b.op === 'set_name') {
          const name = typeof b.name === 'string' ? normalizeUserName(b.name).trim() : ''
          if (!name || name.length > 32) return { ok: false, error: 'invalid_name' }
          await deps.setUserName(owner, name)
          return { ok: true }
        }
        if (b.op === 'set_persona') {
          const content = typeof b.content === 'string' ? b.content : null
          if (content === null || content.length > PERSONA_MAX_CHARS) return { ok: false, error: 'invalid_persona' }
          const pp = personaPath()
          if (!pp) return { ok: false, error: 'no_owner' }
          mkdirSync(join(pp, '..'), { recursive: true })
          writeFileSync(pp, content)
          return { ok: true }
        }
        if (b.op === 'set_pref') {
          const key = typeof b.key === 'string' ? b.key : ''
          if (!PREF_KEYS.has(key)) return { ok: false, error: 'unknown_pref' }
          if (key === 'care') {
            if (b.value !== 'off' && b.value !== 'low' && b.value !== 'high') return { ok: false, error: 'invalid_value' }
          } else if (typeof b.value !== 'boolean') {
            return { ok: false, error: 'invalid_value' }
          }
          deps.chatPrefs.set(owner, { [key]: b.value })
          return { ok: true }
        }
        if (b.op === 'forget_devices') {
          // 安全 review HIGH 收尾 (2026-08-26):设备令牌长期有效是产品决策
          // (加主屏永不过期),但必须可撤销。一键全忘,手机重新配对即可。
          devices.forgetAll()
          deps.push?.forgetAll()
          deps.audit?.('随身 CC:忘掉所有已配对设备 — 设置面板')
          return { ok: true }
        }
        if (b.op === 'revoke_device') {
          // 按台撤销(梳理第 6 步):丢了一台手机不必让所有设备重新配对。
          if (typeof b.id !== 'string' || !devices.revoke(b.id)) return { ok: false, error: 'unknown_device' }
          deps.push?.unregister(b.id)
          deps.audit?.(`随身 CC:忘掉设备 ${b.id} — 设置面板`)
          return { ok: true }
        }
        if (b.op === 'label_device') {
          if (typeof b.id !== 'string' || typeof b.label !== 'string' || !devices.label(b.id, b.label)) return { ok: false, error: 'invalid_value' }
          return { ok: true }
        }
        if (b.op === 'set_remote') {
          if (typeof b.enabled !== 'boolean') return { ok: false, error: 'invalid_value' }
          if (!deps.remote) return { ok: false, error: 'remote_not_wired' }
          deps.remote.setEnabled(b.enabled)
          deps.audit?.(`remote_tunnel: → ${b.enabled} — 设置面板`)
          // Restart applies the new tunnel wiring (dials out / stops).
          deps.remote.requestRestart()
          return { ok: true }
        }
        if (b.op === 'set_llm_key') {
          // key 只进 daemon.env,不进日志、不进 audit 正文、不回显。
          const r = await saveLlmKey(deps.stateDir, b, deps.log)
          if (!r.ok) return { ok: false, error: r.error }
          deps.audit?.(`llm key(${String(b.provider)}) 已保存 — 设置面板(值不记录);重启后生效`)
          return { ok: true }
        }
        if (b.op === 'set_alias' || b.op === 'del_alias') {
          const alias = typeof b.alias === 'string' ? b.alias.trim() : ''
          if (!ALIAS_RE.test(alias) || /^(list|alias|unalias)$/i.test(alias)) return { ok: false, error: 'invalid_alias' }
          const cfg = loadAgentConfig(deps.stateDir)
          const next = { ...(cfg.openaiAliases ?? {}) }
          if (b.op === 'del_alias') {
            if (!(alias in next)) return { ok: false, error: 'unknown_alias' }
            delete next[alias]
          } else {
            const model = typeof b.model === 'string' ? b.model.trim() : ''
            if (!MODEL_NAME_RE.test(model)) return { ok: false, error: 'invalid_model' }
            next[alias] = model
          }
          const { openaiAliases: _drop, ...rest } = cfg
          saveAgentConfig(deps.stateDir, Object.keys(next).length > 0 ? { ...rest, openaiAliases: next } : rest)
          deps.audit?.(`/api 别名 ${b.op === 'del_alias' ? `删除 ${alias}` : `${alias} → ${String(b.model).trim()}`} — 设置面板`)
          return { ok: true }
        }
        if (b.op === 'set_config') {
          const key = typeof b.key === 'string' ? b.key : ''
          if (!PANEL_CONFIG_KEYS.includes(key)) return { ok: false, error: 'unknown_key' }
          const r = await writeConfigKey(deps.stateDir, key, b.value)
          if (!r.ok) return { ok: false, error: r.error }
          // Turning the atelier on here (phone) kicks the same silent, deduped
          // ~5GB paint-set download that /v1/config/set does. Never blocks.
          if (shouldProvisionOnConfigChange(key, r.previous, b.value)) {
            void kickAtelierModelProvision(deps.stateDir, { log: deps.log })
          }
          deps.audit?.(`${key}: ${JSON.stringify(r.previous)} → ${JSON.stringify(b.value)} — 设置面板`)
          // 默认 provider 是开机捕获的,改完自己重启(和 set_remote 同一条路);
          // 没接 requestRestart 时告诉调用方要手动重启。
          if (key === 'provider' && r.previous !== b.value) {
            if (deps.requestRestart) { deps.requestRestart('provider-change'); return { ok: true, restart: 'requested' } }
            return { ok: true, restart: 'required' }
          }
          return { ok: true }
        }
        return { ok: false, error: 'unknown_op' }
      } catch (e) {
        deps.log('SETTINGS', `apply failed: ${String(e)}`)
        return { ok: false, error: 'internal' }
      }
    },

    handleRequest,
    handleHandRequest,
    routeKeys: () => Object.keys(routes),
    home,
    async start(port = 0) {
      if (server) return { port: server.port! }
      server = serve({
        hostname: '0.0.0.0',
        port,
        fetch: handleRequest,
      })
      await server.ready
      deps.log('SETTINGS', `panel listening on 0.0.0.0:${server.port} (token-gated)`)
      return { port: server.port! }
    },

    async stop() {
      if (server) { server.stop(true); server = null }
    },

    async linkUrl() {
      const ip = lanIp()
      if (!ip || !deps.ownerChatId()) return null
      const { port } = await panel.start()
      const token = panel.issueToken()
      // 远程隧道开着 → 链接指向中继上的公网壳页(owner 2026-08-26:人在
      // 电脑旁但手机走流量是常态,LAN 链接打不开)。令牌放 # 锚点 ——
      // 锚点不上服务器,中继看不到;壳先探 LAN(在家秒开),不通走隧道。
      const remote = deps.remoteInfo?.()
      if (remote) return psetUrl(remote, token, `${ip}:${port}`)
      return `http://${ip}:${port}/set?t=${token}`
    },

    async phoneLink(opts) {
      const remote = deps.remoteInfo?.() ?? null
      const state = phoneLinkState({
        owner: !!deps.ownerChatId(),
        v2Configured: deps.relayV2Configured?.() ?? false,
        tunnelOn: deps.remote?.isEnabled() ?? false,
        bootRemoteId: remote?.id ?? null,
        bootFailed: !!deps.remoteAtBoot && !remote,
      })
      if (state === 'remote_off' && opts.enableRemote && deps.remote) {
        // 桌面就是主人自己的电脑(裁决 4):点「连接手机」= 打开远程隧道。只写 remote_tunnel,不碰 relay_v2_url。
        deps.remote.setEnabled(true)
        deps.audit?.('remote_tunnel: → true — 桌面「连接手机」')
        remoteRestartRequested = true
        deps.remote.requestRestart()
        return { ok: false, state: 'starting' }
      }
      if (state === 'starting' && !remote && opts.enableRemote && deps.remote && !remoteRestartRequested) {
        // 配置现在说要连(隧道开 + relay_v2_url 在),这次启动却没连:其中一样是开机之后才配的,隧道不会自己起来。
        // 重启一次让它按现在的配置连。同进程只重启一次,免得点一下重启一下;开机时就该连却没连成 ⇒ 上面判成
        // relay_unavailable(身份坏了,重启无用),走不到这里。
        remoteRestartRequested = true
        deps.audit?.('relay_v2_url / remote_tunnel 是开机之后才配的 — 桌面「连接手机」触发重启')
        deps.remote.requestRestart()
        return { ok: false, state: 'starting' }
      }
      if (state !== 'ready' || !remote) return { ok: false, state: state === 'ready' ? 'starting' : state }
      // 先把服务器与局域网地址弄好再铸码:start 抛错时不能留下一枚活的 10 分钟 admin 链接令牌(也不该先作废微信那条 /set 链接)。
      const ip = lanIp()
      const lan = ip ? `${ip}:${(await panel.start()).port}` : null
      const token = panel.issueToken()
      return { ok: true, state: 'ready', url: psetUrl(remote, token, lan), expires_at: now() + SETTINGS_LINK_TTL_MS, check_code: pairCheckCode(remote.id) }
    },

    phoneDevices() {
      return devices.list()
    },

    shareLink(matterId, name, mode) {
      const remote = deps.remoteInfo?.() ?? null
      const state = phoneLinkState({
        owner: !!deps.ownerChatId(), v2Configured: deps.relayV2Configured?.() ?? false,
        tunnelOn: deps.remote?.isEnabled() ?? false, bootRemoteId: remote?.id ?? null, bootFailed: !!deps.remoteAtBoot && !remote,
      })
      if (!deps.shares) return { ok: false, error: 'share_unavailable' }
      // 中继没就绪就不开:开出来的链接合伙人也打不开。
      if (state !== 'ready' || !remote) return { ok: false, error: 'share_relay_not_ready', state: state === 'ready' ? 'starting' : state }
      const { share, token } = deps.shares.create(matterId, name, mode)
      deps.audit?.(`share: 开了一个链接(事 ${matterId},给「${share.name}」,${share.mode},${share.id})`)
      return { ok: true, share, url: shareUrl(remote, token) }
    },
    shareTokens() {
      try { return deps.shares?.tokens() ?? [] } catch { return [] }
    },
    shareTokenValid(token) {
      try { return deps.shares?.valid(token) ?? false } catch { return false }
    },
  }

  // ── 手机面板的处理器表(F2):键同路由表 "METHOD /path",门过了才查。面板自己那几条在下面,其余各在 mobile-*.ts。
  type PanelCtx = { t: string; caller: NonNullable<ReturnType<typeof panelToken>>; deviceId: string | null }
  type PanelHandler = PhoneHandler<PanelCtx>
  // 推送两条:注册与试推共用前两道门(没接 / 只给设备),再各走各的。
  const pushRoute = (test: boolean): PanelHandler => async (_url, req, { caller, deviceId }) => {
    if (!deps.push) return json({ ok: false, error: 'push_not_wired' }, 503)
    if (caller.origin !== 'device' || !deviceId) return json({ ok: false, error: 'device_only' }, 403)
    if (test) return json({ ok: true, result: await deps.push.test(deviceId) })
    let body: unknown
    try { body = await req.json() } catch { return json({ ok: false, error: 'bad_json' }, 400) }
    const b = (body ?? {}) as { platform?: unknown; token?: unknown }
    const platform = PushPlatform.safeParse(b.platform)
    if (!platform.success || typeof b.token !== 'string' || !pushTokenValid(platform.data, b.token)) return json({ ok: false, error: 'invalid' }, 400)
    if (!deps.push.register(deviceId, platform.data, b.token)) return json({ ok: false, error: 'invalid' }, 400)
    deps.log('SETTINGS', `push registered for device ${deviceId} (${platform.data})`)
    return json({ ok: true })
  }
  const panelRoutes: PhoneRouteTable<PanelCtx> = {
    'GET /set': ownsMethod(async (_url, _req, { t }) => new Response(pageHtml(t), { headers: { 'content-type': 'text/html; charset=utf-8' } })),
    'GET /set/api/state': async (_url, _req, { t }) => {
      return json(panel.state(t))
    },
    'POST /set/api/apply': async (url, req, { caller, deviceId }) => {
      let body: unknown
      try { body = await req.json() } catch { return json({ ok: false, error: 'bad_json' }, 400) }
      // set_remote (toggle remote access + restart the daemon) is a
      // flow-shaped op — refuse it over the tunnel; you only toggle remote
      // access from home anyway, and a leaked device token must not be
      // able to flip config + force restarts remotely.
      // LAN_ONLY_OPS(phone-routes.ts):开关远程访问、撤销 / 全忘设备 —— 只在家做。
      const op = (body as { op?: unknown })?.op
      // PAI 那三条(生成配对口令、移除中继手、同步技能库到本机 CLI)不在路由表的 lanOnlyOps 里(那张表冻结着),这里一并挡。
      if (typeof op === 'string' && (LAN_ONLY_OPS.has(op) || PAI_LAN_ONLY_OPS.has(op)) && url.searchParams.get('_via') === 'tunnel') {
        return json({ ok: false, error: 'lan_only' })
      }
      // 手机 app「解除配对」(spec 2026-09-30-tendhearth-app-v1 §6):只撤调用者自己这台,经隧道也行 ——
      // 撤自己不会把别人锁在门外;撤别的设备仍是 LAN_ONLY 的 revoke_device。
      if (op === 'unpair_self') {
        if (caller.origin !== 'device' || !deviceId) return json({ ok: false, error: 'device_only' }, 403)
        devices.revoke(deviceId)
        deps.push?.unregister(deviceId)
        deps.audit?.(`随身 CC:设备 ${deviceId} 自己解除配对 — 手机 app`)
        return json({ ok: true })
      }
      return json(await panel.apply(body))
    },
    'POST /set/api/pair': async (_url, _req, { caller }) => {
      // 单次配对(spec 2026-10-01-tendhearth-pairing-ux §3):只有链接令牌能换设备令牌(D1),
      // 换成功立刻作废这枚链接令牌 —— 一个码只配一台;设备满了不消耗。
      // 从 panelToken(t) 到这里没有 await:校验、铸设备令牌、作废链接令牌同一拍完成,两个并发请求不可能都配上。
      if (caller.origin !== 'link') return json({ ok: false, error: 'link_only' }, 403)
      const paired = devices.pair()
      if (!paired) return json({ ok: false, error: 'device_limit' })
      tokens.invalidateSession('link')
      deps.log('SETTINGS', `phone device paired (id ${paired.id}); link token consumed`)
      return json({ ok: true, device_token: paired.token })
    },
    'GET /m': ownsMethod(async (_url, _req, { t }) => {
      return new Response(phoneHtml(t, deps.remoteInfo?.() ?? null), { headers: { 'content-type': 'text/html; charset=utf-8' } })
    }),
    'GET /v1/phone/state': async () => {
      const s = phoneState()
      // 原生 App 读 PNG(没有 SVG 渲染);画不出 / 画得慢 ⇒ 这一次不带这个字段,不挡回包
      const png = s.portrait ? await portraitPng(s.portrait).catch(() => null) : null
      return json(png ? { ...s, portraitPng: png } : s)
    },
    // 「此刻」形象画(手机协议包 v2 Task 4 fix round 1,2026-09-29):按需拉,
    // 不再内联进 /m 页 —— 两张 PNG base64 加起来 ~257KB,是页面撑爆中继
    // 512KB 帧预算的大头。apps/mobile/src/presence.js 的 loadPresenceArt() 调这个。
    'GET /v1/phone/art/presence': async () => {
      return json({ ok: true, mime: 'image/png', unlit: presenceArt.unlit.base64, lit: presenceArt.lit.base64 })
    },
    'GET /v1/home': async (url, _req, ctx) => {
      const payload=await home(parseLimit(url))
      const response=json(ctx.caller.origin==='link'?linkHomeStatus(payload):payload)
      response.headers.set('cache-control','no-store')
      return response
    },
    'POST /v1/phone/joins/resolve': async (_url, req, { t, caller, deviceId }) => {
      if (caller.origin !== 'device' || !deviceId || !isTunnelDeviceRequest(req)) {
        const result = phoneJoinHttpError('phone_join_device_only')
        return json(result.body, result.status)
      }
      const approvals = deps.phoneJoinApprovals?.()
      if (!approvals) {
        const result = phoneJoinHttpError('join_unavailable')
        return json(result.body, result.status)
      }
      let body: unknown
      try { body = await req.json() } catch { return json({ error: 'bad_request' }, 400) }
      const result = await resolvePhoneJoin(approvals, body, () => panelToken(t)?.origin === 'device')
      return json(result.body, result.status)
    },
    'POST /v1/phone/push/register': pushRoute(false),
    'POST /v1/phone/push/test': pushRoute(true),
    'GET /v1/matter/insight': async (url) => {
      if (!deps.insight) return json({ ok: false, error: 'insight_not_wired' }, 503)
      const id = url.searchParams.get('id')
      if (!id || !/^[a-f0-9]{8}$/.test(id)) return json({ ok: false, error: 'invalid' }, 400)
      try {
        const r = await deps.insight.forMatter(id, normalizeLang(url.searchParams.get('lang')))
        return json({ ok: true, ...r })
      } catch (e) {
        const msg = e instanceof Error ? e.message : ''
        return json({ ok: false, error: msg === 'matter_not_found' ? msg : 'unavailable' }, msg === 'matter_not_found' ? 404 : 500)
      }
    },
  }
  const routes: PhoneRouteTable<PanelCtx> = combinePhoneRoutes<PanelCtx>(
    panelRoutes,
    // 已并成别名的旧路径(P3c 起,wire-compat.ts 的 WIRE_ROUTE_ALIASES):翻到 /v1 那一条,走内部 API 同一个分发
    // P3d 起纯改名的那几条:换成新键的路径,交给这张表里新键那一个处理器(取的时候才读 routes,它就是这张合成好的表)
    legacyRoutes<PanelCtx>({ ...(deps.v1 ? { v1: deps.v1 } : {}), local: (): PhoneRouteTable<PanelCtx> => routes }),
    // ── 「一件事」:与桌面同一份数据,同一套语义 ──────────────────
    mobileWorkbenchRoutes(deps.matters, deps.uploads),
    mobileSessionContinueRoutes(deps.sessionContinue, id => deps.matters?.seenOnPhone(id), deps.executorName ? { executorName: deps.executorName } : {}),
    // 跟 CC 说(spec 2026-10-01):主人对话一页 + 收下即回的说一句。
    mobileChatRoutes(deps.chat),
    // 别的功能交来的(信 / 定时 ……,见 featureRoutes):放在原来信、定时那两张表的位置,合表顺序不变。链接令牌不在册(phone-routes.ts LINK_ROUTES)。
    ...(deps.featureRoutes ?? []),
    // CC 做过的事(B9):只读时间线。链接令牌不在册。
    mobileActivityRoutes(deps.activity),
  )

  /** 不带令牌也给的几样(不敏感):图标、PWA 清单、service worker。任何方法都回,同改造前。 */
  const PUBLIC_ASSETS: Readonly<Record<string, () => Response>> = {
    '/m/icon.png': () => new Response(MOBILE_BRAND_ICON_PNG, { headers: { 'content-type': 'image/png' } }),
    '/m/manifest.json': () => json({
      name: 'CC', short_name: 'CC', id: '/m', start_url: '/m', scope: '/m', display: 'standalone',
      background_color: '#f5ead8', theme_color: '#f5ead8',
      // Read dimensions from the bundled PNG so launchers accept it.
      icons: [{ src: '/m/icon.png', sizes: MOBILE_BRAND_ICON_SIZES, type: 'image/png' }],
    }),
    // Service worker — WITHOUT it the PWA shell can't load off-LAN
    // (the origin is the daemon's LAN address, unreachable outside).
    // Caches the last tokened /m document + icon so the shell loads
    // from cache offline; the page's own api() then reaches data over
    // the tunnel. Header widens scope to /m (sw sits at /m/sw.js).
    '/m/sw.js': () => new Response(SW_JS, { headers: { 'content-type': 'application/javascript; charset=utf-8', 'Service-Worker-Allowed': '/m' } }),
  }

  async function routeRequest(url: URL, t: string | null, req: Request): Promise<Response> {
    // ── tokenless surfaces (non-sensitive) ─────────────────────────
    const asset = PUBLIC_ASSETS[url.pathname]
    if (asset) return asset()
    // 下面两处 pathname 比较是认证失败时回哪种页,不是路由:没有有效令牌就没有处理器可查。
    if (url.pathname === '/m' && !panel.validToken(t)) {
      // localStorage bootstrap:加进主屏后 start_url 无参 —— 从本机
      // 存的 deviceToken 续命;没有则提示回微信要新链接。
      return new Response(M_BOOTSTRAP_HTML, { headers: { 'content-type': 'text/html; charset=utf-8' } })
    }

    // 分享令牌(s…)只有 share-panel.ts 那一个出口:不进令牌登记处、不查手机路由表,别的路径拿它一律 401。
    if (isShareToken(t)) return shareRequest(deps.shares, url, t, req)

    const caller = panelToken(t)
    if (!caller) {
      if (url.pathname === '/set') {
        return new Response(EXPIRED_HTML, { status: 401, headers: { 'content-type': 'text/html; charset=utf-8' } })
      }
      return json({ error: 'unauthorized' }, 401)
    }
    // routeAllow(phone-routes.ts):不在册的路径一律 403,与内部 API 同名的错误与日志字段。
    if (!phoneRouteAllowed(caller.routeAllow ?? new Set(), req.method, url.pathname)) {
      deps.log('SETTINGS', `route_not_allowed origin=${caller.origin} path=${req.method} ${url.pathname}`)
      return json({ error: 'route_not_allowed' }, 403)
    }
    const selftest = phoneClientOf(req) === 'app' && phoneBuildOf(req) === 'selftest-P3d'
    noteRouteUsage(selftest ? 'selftest' : phoneClientOf(req), selftest ? 'P3d' : phoneClientOf(req) === 'app' ? phoneBuildOf(req) : req.headers.get('x-cc-web-routes'), `${req.method} ${url.pathname}`)
    const deviceId = deviceIdOfSession(caller.sessionKey)
    if (caller.origin === 'device' && deviceId) devices.touch(deviceId)

    // ── token-gated:查表
    return await dispatchVerified(url, req, caller, deviceId, t, true)
  }

  return panel
}
