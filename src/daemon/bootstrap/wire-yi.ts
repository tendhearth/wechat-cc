/**
 * wire-yi.ts — 乙 v2:BRAIN 侧的 ws rendezvous(yiHub)+ HAND 侧的出站连接。
 * 从 bootstrap/index.ts 逐字搬出(2026-09-27 bootstrap 拆分,spec 2026-09-27-bootstrap-split-design)。
 *
 * 2026-10-22 起是一个 DaemonModule(第三批 3b 第 2 步,设计稿 2026-10-22-daemon-module-design):
 *  - 两段都没配 ⇒ `enabled` 为 false ⇒ off(以前是 fn 返回 null)。
 *  - 起失败 ⇒ degraded,boot 继续(`optional`,以前是 sup.start)。
 *  - hub 的监听、hand 的出站连接在 init 里造好、经 `own` 登记停法,start 段才 listen / connect。以前那两处手写的
 *    「半构造清理」(hand 侧抛了先停 hub)和 HAND_ONLY 哨兵都不要了:init 抛错时容器停掉已经登记的;只配 hand
 *    就是 ok、提供 undefined。
 *
 * 2026-12 乙 v3(durable hand):
 *  - BRAIN:`yi_reconnect_grace_ms`(缺省 120s)⇒ 手掉线后在途任务先不判失败,等它在宽限期内重连对账
 *    (completedOutbox 补交结果 / inFlightTaskIds 继续等);超时才 hand_offline。配 0 = 回到 v2 行为。
 *  - HAND:给了 stateDir ⇒ 没被大脑确认的结果落盘到 `<stateDir>/yi-outbox.json`(0600),重启也能补交。
 *
 * 2026-12 乙 Wave 2(座位 / 中继),全部向后兼容(老配置行为不变):
 *  - BRAIN:`yi_hub_relay: true` ⇒ 不配 `yi_hub_listen` 也造 YiHub(一个 TCP 端口都不开),手经 E2E 中继流接进来
 *    (中继那一侧拿到这个 hub 去 attach);`yi_hands` 是这些中继手的凭据表,经 `configuredYiHands` 取。
 *  - HAND:`yi_brain` 可以给 `url`(直连 ws)、`relay`(经中继,不开端口、不要 VPN)或两者都给(先直连、连不上走中继);
 *    `capabilities`(缺省 ['exec'])与 `seats` 原样交给 hand,大脑按它们路由。中继那条路由 `parts.startRelayHandClient`
 *    提供(整合时接 createYiResilientHandClient);没提供又只配了 relay ⇒ init 抛 ⇒ yi 降级(看得见,不是悄悄不连)。
 *
 * 2026-12 乙 Wave 5B(进度直播):hand 的 onExec 声明两个参数 ⇒ YiHand 把 YiExecContext 交进来,委派的过程
 * (dispatchDelegate 的 onProgress:用了什么工具、说到哪了,节流、≤160 字)经 emitProgress 变成 `task/progress`
 * 发给大脑;大脑的 YiHub 把最近 50 条存进环形缓冲(recentProgress)。
 */
import { createHash, timingSafeEqual } from 'node:crypto'
import type { A2ARegistry } from '../../ports/a2a'
import { loadAgentConfig } from '../../lib/agent-config'
import { createYiHub, type YiHub } from '../../app/yi-hub'
import { createYiWsServer } from '../yi-ws-server'
import type { YiExecContext, YiHandDeps } from '../../app/yi-hand'
import { isYiPlatform, parseSeatList, type YiSeatDescriptor } from '../../domain/yi-protocol'
import { isKnownProviderId } from '../../lib/provider-ids'
import { inspectMacosQuietState, setDarwinBackgroundQos, type MacosQuietDeps } from '../../lib/macos-quiet'
import type { DaemonModule } from '../modules/container'
import type { DelegateDispatch } from './delegate'
import type { BootstrapCtx } from './types'

export type YiBrainRelay = { relayUrl: string; hubDaemonId: string }

export type YiConfig = {
  yi_hub_listen?: { host: string; port: number }
  /** BRAIN: create the hub even without `yi_hub_listen` — hands reach it over the E2E relay (no open TCP port). */
  yi_hub_relay?: boolean
  /** BRAIN: credentials of hands that connect over the relay (see configuredYiHands). */
  yi_hands?: Array<{ handId: string; authToken: string; name?: string }>
  /** HAND: `url` = direct ws, `relay` = via E2E relay, both = direct first with relay fallback. */
  yi_brain?: {
    url?: string
    relay?: YiBrainRelay
    handId: string
    authToken: string
    capabilities?: string[]
    seats?: YiSeatDescriptor[]
    /** 静音后台手(Wave 4A-1):daemon 降到后台 QoS(macOS taskpolicy -b),委派子进程走非交互环境。 */
    quiet?: boolean
  }
  /** BRAIN: how long a dropped hand's in-flight tasks wait for it to reconnect. Default 120_000; 0 = v2 (fail at once). */
  yi_reconnect_grace_ms?: number
}

/** What the relay-capable hand transport gets (integration wires createYiResilientHandClient behind it). */
export type YiRelayHandStartOpts = Omit<YiHandDeps, 'now' | 'maxOutbox'> & {
  relay: YiBrainRelay
  /** Also configured `yi_brain.url` ⇒ try this direct ws first, fall back to the relay. */
  directUrl?: string
  log: (msg: string) => void
}

export type StartRelayHandClient = (opts: YiRelayHandStartOpts) => { start(): void; stop(): void }

const DEFAULT_HAND_CAPABILITIES = ['exec']
/** Same floor as the agent-config schema for yi_brain.authToken. */
const MIN_YI_TOKEN_CHARS = 16

const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0
const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

/**
 * BRAIN: the relay hands' credentials from `yi_hands`. Total: malformed entries (no handId, token shorter than
 * 16 chars, not an object) are dropped; a repeated handId keeps the first entry (never two tokens for one hand).
 */
export function configuredYiHands(configuredAgent: unknown): Array<{ handId: string; token: string }> {
  return validYiHandEntries(configuredAgent).map(e => ({ handId: e.handId, token: e.token }))
}

/**
 * BRAIN: the relay hands as delegation targets — same filtering as configuredYiHands, plus the display name
 * (`name`, falling back to the handId) so 「让<name>…」 resolves a relay hand just like an A2A one.
 */
export function configuredYiHandRecords(configuredAgent: unknown): Array<{ id: string; name: string; token: string }> {
  return validYiHandEntries(configuredAgent).map(e => ({ id: e.handId, name: e.name ?? e.handId, token: e.token }))
}

function validYiHandEntries(configuredAgent: unknown): Array<{ handId: string; token: string; name?: string }> {
  const list = isRecord(configuredAgent) ? configuredAgent.yi_hands : undefined
  if (!Array.isArray(list)) return []
  const seen = new Set<string>()
  const out: Array<{ handId: string; token: string; name?: string }> = []
  for (const e of list) {
    if (!isRecord(e) || !nonEmpty(e.handId) || typeof e.authToken !== 'string' || e.authToken.length < MIN_YI_TOKEN_CHARS) continue
    if (seen.has(e.handId)) continue
    seen.add(e.handId)
    out.push({ handId: e.handId, token: e.authToken, ...(nonEmpty(e.name) ? { name: e.name.trim() } : {}) })
  }
  return out
}

/** Constant-time string compare (digest first, so unequal lengths don't short-circuit either). */
function tokenEquals(a: string, b: string): boolean {
  if (!a || !b) return false
  return timingSafeEqual(createHash('sha256').update(a, 'utf8').digest(), createHash('sha256').update(b, 'utf8').digest())
}

/**
 * BRAIN direct rendezvous (`yi_hub_listen`) auth: a hand may present its A2A bearer (v2 `hand invite`) OR the
 * relay-invite credential recorded in `yi_hands` (`hand relay-invite --direct …` tells the hand to try this direct
 * ws first — before this check it was always refused here and, since the socket did open, never fell back to the
 * relay). `relayHands` is read on every call so a revoke / re-invite bites at once.
 */
export function verifyYiHandToken(
  handId: string,
  token: string,
  d: { a2aRegistry: Pick<A2ARegistry, 'verifyBearer'>; relayHands: () => ReadonlyArray<{ handId: string; token: string }> },
): boolean {
  if (!handId || !token) return false
  try { if (d.a2aRegistry.verifyBearer(handId, token)) return true } catch { /* fall through to the relay credentials */ }
  let hands: ReadonlyArray<{ handId: string; token: string }>
  try { hands = d.relayHands() } catch { return false }
  return hands.some(h => h.handId === handId && tokenEquals(h.token, token))
}

/** HAND: configured capabilities (non-empty strings, deduped); none ⇒ ['exec'] (v2 behaviour). */
function handCapabilities(raw: unknown): string[] {
  const caps = Array.isArray(raw) ? [...new Set(raw.filter(nonEmpty))] : []
  return caps.length ? caps : [...DEFAULT_HAND_CAPABILITIES]
}

function brainRelay(raw: unknown): YiBrainRelay | undefined {
  return isRecord(raw) && nonEmpty(raw.relayUrl) && nonEmpty(raw.hubDaemonId)
    ? { relayUrl: raw.relayUrl, hubDaemonId: raw.hubDaemonId }
    : undefined
}

/** Default reconnect grace for the production hub (tests / embedders calling createYiHub() directly keep v2's 0). */
const DEFAULT_RECONNECT_GRACE_MS = 120_000

export function yiModule(
  configuredAgent: BootstrapCtx['configuredAgent'],
  parts: {
    a2aRegistry: A2ARegistry
    dispatchDelegate: DelegateDispatch
    stateDir?: string
    /** Relay-capable hand transport; required only when `yi_brain.relay` is configured. */
    startRelayHandClient?: StartRelayHandClient
    /** 静音后台手的外部命令接缝(taskpolicy / defaults);测试注入假的。生产不传。 */
    quietDeps?: MacosQuietDeps
  },
): DaemonModule<YiHub | undefined> {
  const cfg = configuredAgent as YiConfig
  return {
    name: 'yi',
    optional: true,
    enabled: () => !!cfg.yi_hub_listen || cfg.yi_hub_relay === true || !!cfg.yi_brain,
    async init(ctx) {
      let yiHub: YiHub | undefined
      // BRAIN side: the hub; plus a WebSocket rendezvous when yi_hub_listen is set (relay-only ⇒ no TCP port).
      if (cfg.yi_hub_listen || cfg.yi_hub_relay === true) {
        const hub = createYiHub({ reconnectGraceMs: cfg.yi_reconnect_grace_ms ?? DEFAULT_RECONNECT_GRACE_MS })
        // Registered before the server so it runs after it on shutdown: pending grace timers are
        // cancelled (their tasks settle hand_offline) instead of holding the process for 2 minutes.
        ctx.own('hub grace timers', () => hub.dispose())
        if (cfg.yi_hub_listen) {
          const listen = cfg.yi_hub_listen
          const server = createYiWsServer({
            host: listen.host,
            port: listen.port,
            hub,
            // A2A bearer, or the relay-invite credential in yi_hands (live from disk when we know stateDir, so a
            // revoke from the panel / CLI takes effect without a restart; the ws server re-checks per frame).
            verify: (id, tok) => verifyYiHandToken(id, tok, {
              a2aRegistry: parts.a2aRegistry,
              relayHands: () => configuredYiHands(parts.stateDir ? loadAgentConfig(parts.stateDir) : configuredAgent),
            }),
          })
          ctx.own('hub server', () => server.stop())   // 没 start 过也能停(server?.stop())
          // 端口在 init 里就占(跟 A2A 服务、internal-api 一样):占不上 ⇒ 在这里抛 ⇒ 只是 yi 降级。放到 onStart 里抛,
          // 拿了 yi 的 bootstrap(wants)会跟着降级,整个 daemon 跟着倒(架构终态 A2 评审)。
          await server.start()
          ctx.log(`hub listening on ws://${listen.host}:${server.port()}`)
        } else {
          ctx.log('hub in relay-only mode (no TCP listener)')
        }
        yiHub = hub
      }
      // HAND side: connect outbound to a brain — direct ws, the E2E relay, or direct-first with relay fallback.
      if (cfg.yi_brain) {
        const brain = cfg.yi_brain
        // 静音后台手:整个 daemon(连同它之后 spawn 的每个子进程)降到后台 QoS,关机时还原。非 darwin 是 no-op。
        // 失败只记一行 —— 少一层保护不该让这只手连不上大脑。
        if (brain.quiet === true) {
          const qos = setDarwinBackgroundQos(process.pid, true, parts.quietDeps)
          ctx.own('quiet background qos', () => setDarwinBackgroundQos(process.pid, false, parts.quietDeps))
          const quiet = inspectMacosQuietState(parts.quietDeps)
          if (!qos.ok) ctx.log(`quiet hand: background QoS failed — ${qos.error ?? 'unknown error'}`)
          else if (quiet.supported) ctx.log('quiet hand: background QoS on (taskpolicy -b)')
          if (quiet.supported && !quiet.crashDialogSuppressed) {
            ctx.log(`quiet hand: macOS crash dialogs are still on (CrashReporter DialogType=${quiet.dialogType ?? 'unset'}) — run \`wechat-cc hand quiet-macos --apply\``)
          }
        }
        const relay = brainRelay(brain.relay)
        if (brain.relay !== undefined && !relay) ctx.log('yi_brain.relay is malformed (needs relayUrl + hubDaemonId) — ignored')
        const directUrl = typeof brain.url === 'string' ? brain.url : undefined
        if (!relay && directUrl === undefined) throw new Error('yi_brain needs url or relay')
        if (relay && !parts.startRelayHandClient && directUrl === undefined) throw new Error('yi_brain.relay configured but no relay hand transport is available')
        const seats = parseSeatList(brain.seats)
        let outboxStore: import('../../ports/yi-outbox').YiOutboxStore | undefined
        if (parts.stateDir) {
          const { createFileYiOutboxStore } = await import('../../adapters/yi-outbox/file-outbox')
          const { join } = await import('node:path')
          outboxStore = createFileYiOutboxStore(join(parts.stateDir, 'yi-outbox.json'))
        }
        const hand = {
          handId: brain.handId,
          authToken: brain.authToken,
          capabilities: handCapabilities(brain.capabilities),
          ...(seats && seats.length ? { seats } : {}),
          ...(isYiPlatform(process.platform) ? { platform: process.platform } : {}),
          ...(outboxStore ? { outboxStore } : {}),
          // The routed seat's provider (any known one — openai / gemini / grok … too) wins over the bare peer.
          // Two declared params on purpose: YiHand passes its YiExecContext only when `onExec.length >= 2`, and with it
          // the delegated run's throttled progress streams to the brain as `task/progress` (direct ws or E2E relay).
          onExec: (t: Parameters<YiHandDeps['onExec']>[0], execCtx?: YiExecContext) => {
            const peer = t.provider && isKnownProviderId(t.provider) ? t.provider : t.peer
            return parts.dispatchDelegate(peer, t.prompt, t.cwd, execCtx
              ? { onProgress: (ev) => execCtx.emitProgress({ kind: ev.kind, summary: ev.summary }) }
              : undefined)
          },
        }
        if (relay && parts.startRelayHandClient) {
          const client = parts.startRelayHandClient({
            ...hand,
            relay,
            ...(directUrl !== undefined ? { directUrl } : {}),
            log: (m) => ctx.log(m),
          })
          ctx.own('hand client', () => client.stop())
          client.start()
          ctx.log(`hand connecting to brain ${directUrl !== undefined ? `at ${directUrl}, falling back to ` : ''}via relay (hub ${relay.hubDaemonId})`)
        } else {
          if (relay) ctx.log('yi_brain.relay configured but no relay hand transport is available — direct url only')
          const { createYiWsClient } = await import('../yi-ws-client')
          const client = createYiWsClient({ brainUrl: directUrl!, ...hand, log: (m) => ctx.log(m) })
          ctx.own('hand client', () => client.stop())
          // 同上:连不上的错(地址畸形)在 init 里抛,只让 yi 降级。
          client.start()
          ctx.log(`hand connecting to brain at ${directUrl}`)
        }
      }
      return yiHub
    },
  }
}

