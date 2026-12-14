/**
 * tunnel-client.ts — the daemon's outbound leg of the remote relay (官方中继 v2, Cloudflare,
 * `apps/relay`). Dials ONE WebSocket out to `<relay>/v2/daemon` (NAT-piercing; the daemon id rides
 * in the WebSocket subprotocol and the room challenges it to sign a login), then for each phone stream:
 *
 *   1. handshake: the phone sends `{hs:<its X25519 pubkey b64u>, v:[…2], client?:'web'}` plaintext;
 *      the daemon mints a FRESH ephemeral keypair per stream and replies `{hs:<daemon pubkey>, v:2}`.
 *      Perfect forward secrecy per stream (a leaked key can't decrypt other streams).
 *   2. the first sealed frame identifies the device: whichever paired token's HKDF-bound v2 channel
 *      opens it (tunnel-v2-stream.ts `identifyV2`). The token is NEVER on the wire, so a MITM relay
 *      (which knows no token) can't forge a working key.
 *   3. after that the stream speaks protocol v2 (tunnel-v2-stream.ts): per-direction keys, counter
 *      nonces + replay rejection, `req`/`res` with headers + binary bodies, `sub`/`unsub` onto the
 *      PhoneEvents hub. Requests run through the SAME handleRequest the LAN settings panel uses.
 *
 * Protocol v1 (one shared key, random iv, `{path,method,body,rid}`) and the legacy VPS relay
 * (`/tunnel/daemon`, `t…` ids) retired on 2026-10-25 (架构终态 F4). A handshake that doesn't ask for
 * v2 gets a plaintext `{error:'upgrade_required'}` and the stream is closed — the web page then tells
 * its owner to pair again (apps/mobile/src/transport.js).
 *
 * Ordering-sensitive work (handshake, identification, `channel.open` — the counter check needs frames
 * OPENED in arrival order) runs on one promise chain per stream. A `req` is dispatched off the chain
 * once opened, so a slow request (a chat `say` awaiting a model turn) never head-of-line-blocks the
 * requests behind it.
 *
 * The relay never sees plaintext; confidentiality lives entirely here + on the phone. Device-token
 * auth still applies: the synthesized request carries the phone's `d=` token in its URL, so an
 * un-paired phone's requests 401 exactly as on the LAN.
 */
import { PhoneJoinToDaemon, RELAY_SUBPROTOCOL, SealedV2Frame, relayIdProtocol, b64uDecode, b64uEncode, x25519KeyPair, x25519Shared } from '@wechat-cc/protocol'
import type { V2Channel } from '@wechat-cc/protocol'
import type { PhoneJoin } from './phone-join'
import type { PhoneEvents } from './phone-events'
import { identifyV2, makeV2Stream, type V2Stream } from './tunnel-v2-stream'

/** Minimal WS surface (browser-style events) both Bun's WebSocket and a fake satisfy. */
export interface TunnelWS {
  send(data: string): void
  close(): void
  addEventListener(type: 'message' | 'close' | 'open' | 'error', handler: (ev: { data?: unknown }) => void): void
  readyState: number
}

/**
 * 乙 v3 手(yi-hand)经中继连进来的那条流,解密后的文本帧双工。形状与 `src/daemon/yi-stream-transport.ts` 的
 * `YiFrameStream` 一模一样(结构类型,装配处直接交给 attachYiHandStream);这里本地定义,是因为功能目录不往
 * daemon 里伸。中继只见密文:密钥是每流 X25519 + 该手配对令牌 HKDF 绑定的 v2 通道,令牌永不上线。
 */
export interface TunnelYiFrameStream {
  send(raw: string): void
  close(): void
  onMessage(cb: (raw: string) => void): void
  onClose(cb: () => void): void
}

/** 中继 v2 登录时带的 hub 纪元 / 角色(packages/protocol relay.ts 主备护栏)。 */
export interface TunnelLoginOpts { epoch?: number; hubRole?: 'primary' | 'standby' }

export interface TunnelClientDeps {
  daemonId: string
  /** The daemon's request router — the very same closure the LAN panel serves. */
  handleRequest: (req: Request) => Promise<Response>
  /** Current paired device tokens. The tunnel authenticates each stream by
   *  finding the token whose HKDF-bound key decrypts the phone's first frame
   *  (see the handshake below) — so the token is NEVER sent over the wire, and
   *  a MITM relay (which knows no token) can't forge a working key. */
  topicsOwner?: () => string | null
  knownDeviceTokens: () => string[]
  /** 当前还有效的 /set 链接令牌(单活、10 分钟),没有就 null。没配对的手机在外面点链接,
   *  只有它可以用来握手;进去后点「把 CC 带在身上」换长期设备令牌(2026-09-24)。
   *  与设备令牌同一套 HKDF 绑定:令牌只在链接的 # 里,不上中继。 */
  activeLinkToken?: () => string | null
  /**
   * 分享给合伙人的链接令牌(share-panel.ts):没撤销没过期的那些当握手候选;握手之后每个请求再问一遍还有效没有。
   * 它不是设备:不能订阅,进了面板也只到得了分享那一个出口。
   */
  shareTokens?: () => string[]
  shareTokenValid?: (token: string) => boolean
  /** Opens the outbound WS. Default dials the relay via Bun's WebSocket. */
  connect?: (url: string, protocols?: string[]) => TunnelWS
  /** `<relay>/v2/daemon`(remote-relay-config.ts 拼好的)。 */
  relayUrl: string
  reconnectMs?: number
  /** 心跳间隔(ms)。默认 20s。一轮 ping 没等到 pong 就判连接已死、强制重连。 */
  pingIntervalMs?: number
  /** Injected clock (tests). Backoff/down-time accounting only. */
  now?: () => number
  log?: (tag: string, line: string) => void
  /** v2 订阅的事件集线器。没有 ⇒ v2 的 `sub` 一律回 `err subscriptions_unavailable`。 */
  events?: PhoneEvents
  /** 中继 v2 登录:id 放子协议,收到 {challenge} 用它签名回复(带 `loginOpts()` 给的纪元 / 角色)。 */
  login: { sign(challenge: string, opts?: TunnelLoginOpts): Record<string, unknown> }
  /** 每次登录现取的 hub 纪元 / 角色;没有(或返回 undefined)⇒ 老式单机登录。 */
  loginOpts?: () => TunnelLoginOpts | undefined
  /** v2 非流控制帧:push_result / push_invalid / primary_status / primary_offline / error。
   *  `error:'epoch_stale'` ⇒ 这台主机被更高纪元顶掉了:回调之后隧道自己停(不再重连),直到调用方再 start()。 */
  onControl?: (msg: Record<string, unknown>) => void
  /** 已配对的乙手:握手自报 `client:'yi-hand'` 的流只拿这些令牌去认首帧(与手机令牌分开,互不通用)。 */
  knownHands?: () => ReadonlyArray<{ handId: string; token: string }>
  /** 一条乙手流认出来了:交给装配处(attachYiHandStream)。没给它或 knownHands ⇒ 这种流一律 auth_failed。 */
  onYiHandStream?: (handId: string, stream: TunnelYiFrameStream) => void
  /** v2 登录成功(每次重连后都会再来一次)。 */
  onLogin?: () => void
  phoneJoin?: Pick<PhoneJoin, 'connect'>
  /** 已认证的请求/保活活跃版本，P3h 计数；不影响鉴权。 */
  onClientActivity?: (client: 'app' | 'web', build?: string) => void
  /** 一条流认出了令牌、握手里带了构建号(M6b):记到那台设备上。 */
  onDeviceBuild?: (token: string, build: string) => void
}

/** Does this handshake ask for v2? (`v` is an array containing 2; anything else is a retired v1 client.) */
function wantsV2(frame: unknown): boolean {
  const v = (frame as { v?: unknown }).v
  return Array.isArray(v) && v.includes(2)
}

/** 浏览器 /m 页在握手里自报 `client:'web'`(packages/protocol ClientOpts.client);乙手报 `client:'yi-hand'`;不带 ⇒ 原生 App。 */
function handshakeClient(frame: unknown): 'app' | 'web' | 'yi-hand' {
  const c = (frame as { client?: unknown }).client
  return c === 'web' ? 'web' : c === 'yi-hand' ? 'yi-hand' : 'app'
}

const utf8 = new TextEncoder()
const utf8d = new TextDecoder()

/** 一条已认出的乙手流:通道 + 交出去的双工 + 往里喂明文 / 关掉它的两个口子。 */
interface YiHandLink {
  handId: string
  token: string
  channel: V2Channel
  stream: TunnelYiFrameStream
  deliver(raw: string): void
  /** 触发 onClose 监听(只一次);不碰中继。 */
  fireClose(): void
  /** 已报过一次坏帧(重放 / 篡改)就不再刷日志。 */
  warned: boolean
}

/** App 在握手里自报的构建号(M6b,ClientHello.build):短的、只含构建号常见字符才认,否则当没报。 */
export function handshakeBuild(frame: unknown): string | undefined {
  const b = (frame as { build?: unknown }).build
  return typeof b === 'string' && /^[\w.+-]{1,32}$/.test(b) ? b : undefined
}

/** Read a plaintext handshake control frame → the peer's pubkey b64, or null. */
export function handshakePlaintext(frame: unknown): string | null {
  if (frame && typeof frame === 'object' && typeof (frame as { hs?: unknown }).hs === 'string') {
    return (frame as { hs: string }).hs
  }
  return null
}

export interface TunnelClient {
  start(): void
  stop(): void
  /** 发一条控制帧;要已登录,否则 false。 */
  sendControl(msg: object): boolean
  /** 此刻连着中继且已登录 = 控制帧(推送)发得出去。 */
  connected(): boolean
  /** 有活订阅的已识别流对应的设备令牌(= 在线设备)。 */
  subscribedDeviceTokens(): Set<string>
}

/** 一条流的串行链上最多排多少帧;超了丢新帧(每流每 5 秒至多记一行)。 */
export const MAX_QUEUED_FRAMES_PER_STREAM = 64

export function makeTunnelClient(deps: TunnelClientDeps): TunnelClient {
  const relayUrl = deps.relayUrl
  // 指数退避重连(2026-08-27 日志:网络抖动时固定 15s 重连,恢复慢 + 日志
  // 刷屏)。首次断开 2s 重试(瞬时抖动秒回),连败翻倍到 reconnectMs 上限。
  const maxReconnectMs = deps.reconnectMs ?? 15_000
  const minReconnectMs = 2_000
  const log = deps.log ?? (() => {})
  let reconnectAttempts = 0     // 连续失败计数(要等 login_ok 才清零,见 markConnected)
  let downSince = 0             // 首次断开时刻(重连成功时算下线时长)
  let now = deps.now ?? (() => Date.now())
  // Per-stream ephemeral state: the raw ECDH shared secret, who the handshake said it was
  // (app / web), and — once the first sealed frame identifies the device — that device
  // token + its V2Stream.
  type StreamState = { shared: Uint8Array; client: 'app' | 'web' | 'yi-hand'; build?: string; device?: string; v2s?: V2Stream; yi?: YiHandLink }
  const streams = new Map<string, StreamState>()
  // One promise chain per stream for the ordering-sensitive work (handshake, identification
  // + open). req handling is dispatched off it.
  const chains = new Map<string, Promise<void>>()
  const queued = new Map<string, number>()
  const queueWarnedAt = new Map<string, number>()
  function enqueue(stream: string, task: () => Promise<void>): void {
    const n = queued.get(stream) ?? 0
    if (n >= MAX_QUEUED_FRAMES_PER_STREAM) {
      const t = now(), last = queueWarnedAt.get(stream)
      if (last === undefined || t - last >= 5_000) { queueWarnedAt.set(stream, t); log('TUNNEL', `stream ${stream} queue full — dropping frames`) }
      return
    }
    queued.set(stream, n + 1)
    const next = (chains.get(stream) ?? Promise.resolve())
      .then(task)
      .catch(e => log('TUNNEL', `stream ${stream} handler threw: ${String(e)}`))
      .finally(() => { const m = (queued.get(stream) ?? 1) - 1; if (m <= 0) queued.delete(stream); else queued.set(stream, m) })
    chains.set(stream, next)
    void next.then(() => { if (chains.get(stream) === next) chains.delete(stream) })
  }
  /** 释放一条流的状态:退订、乙手流触发 onClose(都幂等)。 */
  function closeState(st: StreamState | undefined): void {
    st?.v2s?.close()
    st?.yi?.fireClose()
  }
  /** Forget a stream: drop its keys and unsubscribe everything it held. */
  function forgetStream(stream: string): void {
    closeState(streams.get(stream))
    streams.delete(stream)
    queueWarnedAt.delete(stream)
  }
  let ws: TunnelWS | null = null
  let stopped = false
  let loggedIn = false
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null
  // 心跳(2026-08-28 实测:过公司安全代理时,长连 WS 会被静默掐断 —— TCP 壳
  // 还在、close 帧不来,于是 daemon 以为还连着、relay 却早把它踢了,手机报
  // daemon_offline / 握手超时)。定时 ping,relay 回 pong;一轮没等到 pong 就
  // 判定连接已死,强制 close 触发重连(relay 端 registerDaemon 会用新 socket
  // 替换僵尸)。
  const PING_INTERVAL_MS = deps.pingIntervalMs ?? 20_000
  let pingTimer: ReturnType<typeof setInterval> | null = null
  let awaitingPong = false
  function stopHeartbeat(): void { if (pingTimer) { clearInterval(pingTimer); pingTimer = null } awaitingPong = false }
  function startHeartbeat(sock: TunnelWS): void {
    stopHeartbeat()
    awaitingPong = false
    pingTimer = setInterval(() => {
      if (ws !== sock || stopped) { stopHeartbeat(); return }
      if (awaitingPong) {                 // 上一轮 ping 没回 pong → 连接已死
        stopHeartbeat()
        try { sock.close() } catch { /* close 会触发 onclose → 重连 */ }
        return
      }
      awaitingPong = true
      // 固定串:新中继的边缘直接回 pong 不唤醒房间
      try { sock.send('{"ping":1}') } catch { /* onclose 会接手 */ }
    }, PING_INTERVAL_MS)
    if (typeof (pingTimer as unknown as { unref?: () => void }).unref === 'function') (pingTimer as unknown as { unref: () => void }).unref()
  }

  // 认不出的流(2026-09-29 终审):心跳判死重连后 streams 清空了,但中继 registerDaemon 让手机
  // 的旧流原样挂到新 socket 上 —— 手机那头 WebSocket 不断,它再发的密封帧在这里一律找不到
  // 状态。以前只记一行就丢,只挂订阅的客户端永远察觉不到(Live Activity / 角标冻住)。现在
  // 明文回 `{error:'stream_unknown'}`,客户端据此断开重握手。握手进行中的流不会走到这里:
  // hs 进了这条流的串行链,后面的帧排在它后面,轮到时状态已经在了。每条流每 5 s 最多回一次,
  // 防止跟一个坏客户端来回打乒乓。
  const STREAM_UNKNOWN_EVERY_MS = 5_000
  const unknownNotified = new Map<string, number>()
  function notifyStreamUnknown(stream: string, frame: unknown): void {
    const ct = (frame as { ct?: unknown } | null)?.ct
    if (typeof ct !== 'string') { log('TUNNEL', `non-sealed frame on unknown stream ${stream} — dropped`); return }
    const t = now()
    const last = unknownNotified.get(stream)
    if (last !== undefined && t - last < STREAM_UNKNOWN_EVERY_MS) return
    for (const [s, at] of unknownNotified) if (t - at >= STREAM_UNKNOWN_EVERY_MS) unknownNotified.delete(s)
    unknownNotified.set(stream, t)
    log('TUNNEL', `sealed frame on unknown stream ${stream} (relay reconnect / before handshake) — told phone stream_unknown`)
    sendToStream(stream, { error: 'stream_unknown' })
  }

  const defaultConnect = (url: string, protocols?: string[]): TunnelWS => new (globalThis as unknown as { WebSocket: new (u: string, p?: string[]) => TunnelWS }).WebSocket(url, protocols)
  const connect = deps.connect ?? defaultConnect

  function sendToStream(stream: string, frame: unknown): void {
    ws?.send(JSON.stringify({ stream, frame }))
  }

  /** 明文告诉手机为什么不收这条流(`auth_failed` 没认出你 / `upgrade_required` 说的是退休了的 v1),紧跟
   *  `{stream, close:true}`:房间关掉这条流、立刻腾名额(否则知道 id 的人能用认不出的流占满 16 个名额)。
   *  房间关流时不再回 `closed`,这里自己忘掉它。 */
  function rejectStream(stream: string, error: 'auth_failed' | 'upgrade_required' = 'auth_failed'): void {
    sendToStream(stream, { error })
    try { ws?.send(JSON.stringify({ stream, close: true })) } catch { /* close 会接手 */ }
    forgetStream(stream)
  }

  async function onStreamFrame(stream: string, frame: unknown): Promise<void> {
    const hsPub = handshakePlaintext(frame)
    if (hsPub) {
      // New stream (or re-handshake): fresh ephemeral keypair, compute the raw ECDH secret,
      // reply with our pubkey. The channel keys aren't derivable yet — they're HKDF-bound to
      // the device token, which we learn by trial-opening the first sealed frame below.
      // A re-handshake on the same stream id drops the old keys + subscriptions.
      closeState(streams.get(stream))
      streams.delete(stream)
      if (!wantsV2(frame)) {
        // v1 退休了(2026-10-25):明文说清楚,老页面据此提示「重新扫码配对」,别让它卡在「连回你的电脑…」。
        log('TUNNEL', `v1 handshake on ${stream} (retired) — told phone upgrade_required`)
        rejectStream(stream, 'upgrade_required')
        return
      }
      const kp = x25519KeyPair()
      let shared: Uint8Array
      try { shared = x25519Shared(kp.priv, b64uDecode(hsPub)) }
      catch { log('TUNNEL', `bad handshake pubkey on ${stream}`); return }
      const build = handshakeBuild(frame)
      streams.set(stream, { shared, client: handshakeClient(frame), ...(build ? { build } : {}) })
      sendToStream(stream, { hs: b64uEncode(kp.pub), v: 2, routes: 'v1', topics: 'v1' })   // P3:面板收 /v1(P3e 部署 soak 绿后打开);老 App 的 shape 丢掉不认识的键
      return
    }
    const st = streams.get(stream)
    if (!st) { notifyStreamUnknown(stream, frame); return }
    await onV2Frame(stream, st, frame)
  }

  /** Token list the tunnel accepts right now: paired devices + the active /set link token. */
  function candidateTokens(): string[] {
    const link = deps.activeLinkToken?.() ?? null
    const shares = deps.shareTokens?.() ?? []
    return [...deps.knownDeviceTokens(), ...(link ? [link] : []), ...shares]
  }

  async function onV2Frame(stream: string, st: StreamState, frame: unknown): Promise<void> {
    const client = st.client
    if (client === 'yi-hand') { onYiHandFrame(stream, st, frame); return }
    if (st.v2s) { await st.v2s.onFrame(frame); return }
    // First sealed frame: identify the device by which token's channel opens it.
    const hit = identifyV2(st.shared, candidateTokens(), frame)
    if (!hit) {
      log('TUNNEL', `frame auth failed on ${stream} (no paired device / expired link / MITM) — dropped`)
      rejectStream(stream)
      return
    }
    const token = hit.token
    st.device = token
    // 认出是哪台之后才记它报的构建号(握手那一刻还不知道是谁);记不下来不挡这条流。
    if (client === 'app' && st.build && st.build !== 'selftest-P3d' && deps.onDeviceBuild) { try { deps.onDeviceBuild(token, st.build) } catch { /* 只少一次记录 */ } }
    st.v2s = makeV2Stream({
      stream, channel: hit.channel, token, client, build: st.build,
      // 合伙人打开分享页不算主人的手机网页在用(那份用量是给「老路由还有没有人走」看的)。
      onActivity: () => { if (token.charAt(0) !== 's') deps.onClientActivity?.(client, st.build) },
      send: (f) => { if (streams.get(stream) === st) sendToStream(stream, f) },
      handleRequest: deps.handleRequest,
      events: deps.events,
      phoneJoinsEnabled: !!deps.phoneJoin,
      device: deps.knownDeviceTokens().includes(token),
      topicsScope: () => deps.knownDeviceTokens().includes(token) ? deps.topicsOwner?.() ?? null : null,
      tokenValid: () => deps.knownDeviceTokens().includes(token) || (deps.activeLinkToken?.() ?? null) === token || (token.charAt(0) === 's' && (deps.shareTokenValid?.(token) ?? false)),
      onRevoked: () => {
        if (streams.get(stream) !== st) return
        streams.delete(stream)
        rejectStream(stream)
      },
      log,
    })
    await st.v2s.onPlaintext(hit.plaintext)
  }

  /** 这只手此刻还在册(令牌没换、没撤)? */
  function handStillPaired(handId: string, token: string): boolean {
    try { return (deps.knownHands?.() ?? []).some(h => h.handId === handId && h.token === token) } catch { return false }
  }

  /**
   * 乙手流(`client:'yi-hand'`):首帧只拿已配对手的令牌去认 —— 认出来就是那只手,装配处把它绑到 hub 上
   * (attachYiHandStream 仍核对 initialize 里的 handId)。之后每帧在本流串行链上按序开封(计数器防重放),
   * 明文 UTF-8 交给监听者;坏帧(篡改 / 重放 / 不是密封帧)丢掉、流不断,只记一次。
   */
  function onYiHandFrame(stream: string, st: StreamState, frame: unknown): void {
    if (st.yi) {
      const link = st.yi
      if (!handStillPaired(link.handId, link.token)) {
        log('TUNNEL', `yi hand ${link.handId} no longer paired — closing stream ${stream}`)
        rejectStream(stream)
        return
      }
      const sealed = SealedV2Frame.safeParse(frame)
      let pt: Uint8Array | null = null
      if (sealed.success) { try { pt = link.channel.open(sealed.data) } catch { /* 篡改 / 重放:下面丢 */ } }
      if (!pt) {
        if (!link.warned) { link.warned = true; log('TUNNEL', `yi hand stream ${stream}: dropped a bad frame (tampered / replayed / unsealed)`) }
        return
      }
      link.deliver(utf8d.decode(pt))
      return
    }
    if (!deps.knownHands || !deps.onYiHandStream) {
      log('TUNNEL', `yi-hand stream ${stream} but no hands are wired — rejected`)
      rejectStream(stream)
      return
    }
    let hands: ReadonlyArray<{ handId: string; token: string }>
    try { hands = deps.knownHands() } catch { hands = [] }
    const hit = identifyV2(st.shared, hands.map(h => h.token), frame)
    const hand = hit ? hands.find(h => h.token === hit.token) : undefined
    if (!hit || !hand) {
      log('TUNNEL', `yi-hand frame auth failed on ${stream} (unpaired hand / MITM) — dropped`)
      rejectStream(stream)
      return
    }
    const link = makeYiHandLink(stream, st, hand.handId, hit.token, hit.channel)
    st.yi = link
    try { deps.onYiHandStream(hand.handId, link.stream) } catch (e) {
      log('TUNNEL', `onYiHandStream threw: ${String(e)}`)
      rejectStream(stream)
      return
    }
    if (streams.get(stream) !== st) return   // 装配处同步就关掉了它
    log('TUNNEL', `yi hand ${hand.handId} connected on ${stream}`)
    link.deliver(utf8d.decode(hit.plaintext))
  }

  function makeYiHandLink(stream: string, st: StreamState, handId: string, token: string, channel: V2Channel): YiHandLink {
    const msgListeners: Array<(raw: string) => void> = []
    const closeListeners: Array<() => void> = []
    let closed = false
    const live = () => !closed && streams.get(stream) === st
    const yiStream: TunnelYiFrameStream = {
      send(raw) {
        if (!live()) throw new Error('yi_stream_closed')
        // 发之前也核一次在不在册:手的保活 ping 由中继边缘直接回、到不了这里,一只闲着的手被撤销 / 换了令牌后
        // 只靠「收帧时核对」永远发现不了 —— 大脑还会把新任务(连同提示词)封进这条旧流发给它。
        if (!handStillPaired(handId, token)) {
          log('TUNNEL', `yi hand ${handId} no longer paired — closing stream ${stream} instead of sending`)
          rejectStream(stream)
          throw new Error('yi_hand_revoked')
        }
        sendToStream(stream, channel.seal(utf8.encode(raw)))
      },
      close() {
        if (closed) return
        // 本端主动关(attachYiHandStream 的 shutdown):让中继关流、腾名额,再触发 onClose。
        if (streams.get(stream) === st) {
          try { ws?.send(JSON.stringify({ stream, close: true })) } catch { /* 连接断了也一样关 */ }
          forgetStream(stream)
        } else {
          link.fireClose()
        }
      },
      onMessage(cb) { msgListeners.push(cb) },
      // 关了之后才登记的监听也要听到(装配处慢一步登记,不能把一条已断的流当活的)
      onClose(cb) { if (closed) queueMicrotask(cb); else closeListeners.push(cb) },
    }
    const link: YiHandLink = {
      handId, token, channel, stream: yiStream, warned: false,
      deliver(raw) {
        if (closed) return
        for (const cb of [...msgListeners]) { try { cb(raw) } catch (e) { log('TUNNEL', `yi hand listener threw: ${String(e)}`) } }
      },
      fireClose() {
        if (closed) return
        closed = true
        for (const cb of [...closeListeners]) { try { cb() } catch (e) { log('TUNNEL', `yi hand onClose threw: ${String(e)}`) } }
      },
    }
    return link
  }

  function open(): void {
    if (stopped) return
    loggedIn = false
    ws = connect(relayUrl, [RELAY_SUBPROTOCOL, relayIdProtocol(deps.daemonId)])
    // 连上后的总账:摘要日志 + 退避清零。中继在 open 之后才可能拒绝(login_failed 4001 /
    // rate_limited 4008 / replaced 4000),所以只在 login_ok 时清零,否则被拒会永远 2s 重连成风暴。
    function markConnected(): void {
      if (reconnectAttempts > 0) {
        // 从一段断连中恢复 —— 一条摘要代替刷屏(N 次尝试 / 下线 Xs)。
        log('TUNNEL', `reconnected to relay after ${reconnectAttempts} attempt(s), down ${Math.round((now() - downSince) / 1000)}s`)
      } else {
        log('TUNNEL', `connected to relay as ${deps.daemonId}`)
      }
      reconnectAttempts = 0
    }
    const socket = ws
    let join: ReturnType<PhoneJoin['connect']> | undefined
    socket.addEventListener('open', () => {
      if (ws) startHeartbeat(ws)
    })
    socket.addEventListener('message', (ev) => {
      if (ws !== socket) return
      const raw = typeof ev.data === 'string' ? ev.data : String(ev.data)
      let msg: { stream?: unknown; frame?: unknown; closed?: unknown; pong?: unknown; ping?: unknown }
      try { msg = JSON.parse(raw) } catch { return }
      if (!msg || typeof msg !== 'object') return
      // 收到任何 relay 帧都证明连接活着 —— 清掉待 pong,别在活跃会话里(pong
      // 被代理拖慢、但数据帧在流)误杀健康连接。ping/pong 只是空闲时的兜底。
      awaitingPong = false
      if (msg.pong !== undefined) return   // 纯心跳回执,不是数据帧
      if (typeof (msg as { challenge?: unknown }).challenge === 'string') {
        try {
          const challenge = (msg as { challenge: string }).challenge
          ws?.send(JSON.stringify(deps.login.sign(challenge, deps.loginOpts?.())))
        } catch (e) { log('TUNNEL', `relay login sign failed: ${String(e)}`) /* 签不出 ⇒ 中继超时关连接,close 接手重连 */ }
        return
      }
      if ((msg as { login_ok?: unknown }).login_ok === true) {
        loggedIn = true
        markConnected()
        log('TUNNEL', 'relay v2 login ok')
        join?.close()
        join = deps.phoneJoin?.connect(message => {
          if (ws !== socket || !loggedIn) return
          try { socket.send(JSON.stringify(message)) } catch { /* Relay close owns recovery. */ }
        })
        try { deps.onLogin?.() } catch (e) { log('TUNNEL', `onLogin threw: ${String(e)}`) }
        return
      }
      if (typeof msg.stream !== 'string') {
        const m = msg as Record<string, unknown>
        if ('join_in' in m || 'join_close' in m) {
          const control = PhoneJoinToDaemon.safeParse(m)
          if (control.success) join?.receive(control.data)
          return
        }
        if (typeof m.error === 'string') log('TUNNEL', `relay error ${m.error}`)
        if (m.error === 'epoch_stale') {
          // 被更高纪元的主机顶掉了(中继随后以 4009 关连接):别再重连 —— 重连只会再拿一次 epoch_stale,
          // 还会跟新主机抢。停到调用方显式 start() 为止。
          stopped = true
          if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null }
          log('TUNNEL', 'relay says epoch_stale — this hub was superseded; reconnect halted until start()')
        }
        if (m.push_result !== undefined || m.push_invalid !== undefined || m.primary_status !== undefined || m.primary_offline !== undefined || typeof m.error === 'string') {
          try { deps.onControl?.(m) } catch (e) { log('TUNNEL', `onControl threw: ${String(e)}`) }
        }
        return
      }
      if (msg.closed === true) { forgetStream(msg.stream); return }   // relay 通知手机断开 — 释放该 stream 的密钥条目与订阅
      const stream = msg.stream, frame = msg.frame
      // Everything goes through the per-stream chain (counter nonces need arrival order);
      // a `req` is dispatched off it once opened (tunnel-v2-stream.ts).
      enqueue(stream, () => onStreamFrame(stream, frame))
    })
    socket.addEventListener('close', () => {
      join?.close()
      if (ws !== socket) return
      stopHeartbeat()
      const dropped = [...streams.values()]
      streams.clear()
      chains.clear()
      queued.clear()
      queueWarnedAt.clear()
      loggedIn = false
      ws = null
      for (const st of dropped) closeState(st)
      if (stopped) return
      // 指数退避:min·2^n,封顶 max。只在首次断开记一条,后续静默重试
      // (避免网络抖动时每 15s 刷一行)—— 恢复时 markConnected 的摘要报清总账(login_ok 时)。
      if (reconnectAttempts === 0) { downSince = now(); log('TUNNEL', 'relay socket closed — reconnecting…') }
      const delay = Math.min(maxReconnectMs, minReconnectMs * 2 ** reconnectAttempts)
      reconnectAttempts++
      reconnectTimer = setTimeout(open, delay)
    })
    socket.addEventListener('error', () => { try { socket.close() } catch { /* noop */ } })
  }

  return {
    start() {
      // 先清掉排着的重连:start() 两次(或被 epoch_stale 停下后再 start)不能叠出两条连接
      if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null }
      if (ws) { stopped = false; return }
      stopped = false
      open()
    },
    sendControl(msg) {
      if (!ws || !loggedIn) return false
      try { ws.send(JSON.stringify(msg)); return true } catch { return false }
    },
    connected() {
      return !!ws && ws.readyState === 1 && loggedIn
    },
    subscribedDeviceTokens() {
      const out = new Set<string>()
      for (const st of streams.values()) if (st.device && st.v2s && st.v2s.subscriptionCount() > 0) out.add(st.device)
      return out
    },
    stop() {
      stopped = true
      stopHeartbeat()
      if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null }
      const dropped = [...streams.values()]
      streams.clear()
      for (const st of dropped) closeState(st)
      try { ws?.close() } catch { /* noop */ }
      ws = null
    },
  }
}
