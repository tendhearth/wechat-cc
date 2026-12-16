/**
 * 乙 v3 HAND 的零 VPN 传输 —— 经官方中继 v2 端到端加密连回大脑(Hub)。
 *
 *  - `openYiRelayStream`:像一台手机那样拨 `<relay>/v2/phone?id=<hub>`(子协议 `wcc.relay.v2` + `id.<hub>`),
 *    握手 `{hs, v:[2], client:'yi-hand'}`,等 Hub 回 `{hs, v:2}`,用「X25519 共享密钥 + 本手配对令牌」HKDF
 *    派生 v2 通道(packages/protocol v2.ts)。令牌永不上线;中继只见密文,知道 id 的人认不出令牌就只拿到
 *    `auth_failed`。大脑那头由隧道(src/features/phone/tunnel-client.ts)认出是哪只手,再交给
 *    attachYiHandStream。
 *  - `openYiDirectStream`:局域网 / tailnet 直连大脑的 rendezvous(yi-ws-server.ts),明文帧,initialize 自带令牌。
 *  - `createYiResilientHandClient`:先直连(配了才试)、不通就走中继(connectYiHandTransport),流断了按
 *    指数退避(setTimeout 链,不用定时器轮询)重连;断线期间完成的结果留在手的 outbox 里,下一次 initialize 补交。
 */
import {
  RELAY_ID_RE, RELAY_SUBPROTOCOL, SealedV2Frame, b64uDecode, b64uEncode, deriveV2Keys, makeV2Channel, relayIdProtocol,
  x25519KeyPair, x25519Shared,
} from '@wechat-cc/protocol'
import type { V2Channel } from '@wechat-cc/protocol'
import type { TunnelWS } from '../features/phone'
import { createYiHand, type YiHand, type YiHandDeps } from '../app/yi-hand'
import { parseMessage } from '../domain/yi-protocol'
import { connectYiHandTransport, type YiFrameStream, type YiHandConnection } from './yi-stream-transport'

const MAX_TIMER_MS = 0x7fffffff
const clampTimer = (ms: number): number => Math.min(Math.max(0, ms), MAX_TIMER_MS)
/** 中继边缘直接回 pong 的固定串(apps/relay room.ts 的 auto-response),不唤醒房间、不进隧道。 */
const PING_FRAME = '{"ping":1}'
const KEEPALIVE_MS = 25_000

export type YiWsConnect = (url: string, protocols?: string[]) => TunnelWS

const globalConnect: YiWsConnect = (url, protocols) =>
  new (globalThis as unknown as { WebSocket: new (u: string, p?: string[]) => TunnelWS }).WebSocket(url, protocols)

function dataText(ev: { data?: unknown }): string {
  return typeof ev.data === 'string' ? ev.data : String(ev.data)
}

/**
 * `relayUrl` 可以是中继根(`wss://relay.example`)、或已经拼好的 `/v2/phone` / `/v2/daemon` 地址;http(s) 当 ws(s)。
 * 一律落到 `<base>/v2/phone?id=<hubDaemonId>`(中继按 `?id=` 把手机流路由进那台 Hub 的房间)。
 */
export function yiRelayPhoneUrl(relayUrl: string, hubDaemonId: string): string {
  const u = new URL(relayUrl.trim())
  if (u.protocol === 'https:') u.protocol = 'wss:'
  else if (u.protocol === 'http:') u.protocol = 'ws:'
  if (u.protocol !== 'wss:' && u.protocol !== 'ws:') throw new Error(`yi_relay_bad_url: ${u.protocol}`)
  const base = u.pathname.replace(/\/+$/, '').replace(/\/v2\/(phone|daemon|join)$/, '')
  u.pathname = `${base}/v2/phone`
  u.search = ''
  u.hash = ''
  u.searchParams.set('id', hubDaemonId)
  return u.toString()
}

export interface OpenYiRelayStreamOpts {
  /** 中继根或 `<relay>/v2/phone`。 */
  relayUrl: string
  /** 大脑(Hub)那台 daemon 的中继 id(`r…`)。 */
  hubDaemonId: string
  /** 本手的配对令牌:v2 通道密钥的 HKDF 绑定。不上线。 */
  authToken: string
  connect?: YiWsConnect
  /** 等 Hub 握手回复多久。默认 15s。 */
  handshakeTimeoutMs?: number
  /** 空闲保活:每隔这么久发一次 `{"ping":1}`,一轮没回 pong 就判死、关流(触发重连)。默认 25s;<= 0 关掉。 */
  keepaliveMs?: number
}

/** HAND 侧:经中继开一条到 Hub 的端到端加密 v2 流。握手完成才 resolve;中继报错 / 关 / 超时 ⇒ reject。 */
export function openYiRelayStream(opts: OpenYiRelayStreamOpts): Promise<YiFrameStream> {
  return new Promise<YiFrameStream>((resolve, reject) => {
    if (!RELAY_ID_RE.test(opts.hubDaemonId)) { reject(new Error('yi_relay_bad_hub_id')); return }
    if (!opts.authToken) { reject(new Error('yi_relay_no_auth_token')); return }
    let url: string
    try { url = yiRelayPhoneUrl(opts.relayUrl, opts.hubDaemonId) } catch (e) { reject(e instanceof Error ? e : new Error(String(e))); return }
    const connect = opts.connect ?? globalConnect
    const configuredHandshakeMs = opts.handshakeTimeoutMs ?? 15_000
    const configuredKeepaliveMs = opts.keepaliveMs ?? KEEPALIVE_MS

    let ws: TunnelWS
    try { ws = connect(url, [RELAY_SUBPROTOCOL, relayIdProtocol(opts.hubDaemonId)]) } catch (e) { reject(e instanceof Error ? e : new Error(String(e))); return }

    let kp: ReturnType<typeof x25519KeyPair> | null = null
    let channel: V2Channel | null = null
    let settled = false
    let closed = false
    const msgListeners: Array<(raw: string) => void> = []
    const closeListeners: Array<() => void> = []
    let keepaliveTimer: ReturnType<typeof setTimeout> | null = null
    let awaitingPong = false

    const handshakeTimer = setTimeout(() => fail(new Error('yi_relay_handshake_timeout')), clampTimer(configuredHandshakeMs))

    function fail(err: Error): void {
      if (settled) return
      settled = true
      closed = true
      clearTimeout(handshakeTimer)
      try { ws.close() } catch { /* 已经关了 */ }
      reject(err)
    }

    /** 握手之后的关:停保活、关 socket、通知监听者(只一次)。 */
    function shutdown(): void {
      if (closed) return
      closed = true
      if (keepaliveTimer) { clearTimeout(keepaliveTimer); keepaliveTimer = null }
      try { ws.close() } catch { /* 已经关了 */ }
      for (const cb of [...closeListeners]) { try { cb() } catch { /* 监听者自己的事 */ } }
    }

    function scheduleKeepalive(): void {
      if (configuredKeepaliveMs <= 0 || closed) return
      keepaliveTimer = setTimeout(() => {
        keepaliveTimer = null
        if (closed) return
        if (awaitingPong) { shutdown(); return }   // 上一轮没回 —— 连接已死(代理静默掐断)
        awaitingPong = true
        try { ws.send(PING_FRAME) } catch { shutdown(); return }
        scheduleKeepalive()
      }, clampTimer(configuredKeepaliveMs))
    }

    const stream: YiFrameStream = {
      send(raw) {
        if (closed || !channel) throw new Error('yi_relay_stream_closed')
        ws.send(JSON.stringify(channel.seal(new TextEncoder().encode(raw))))
      },
      close: shutdown,
      onMessage(cb) { msgListeners.push(cb) },
      // 关了之后才登记的监听也要听到(否则一条早夭的流会让上层以为还连着)
      onClose(cb) { if (closed) queueMicrotask(cb); else closeListeners.push(cb) },
    }

    ws.addEventListener('open', () => {
      if (settled) return
      kp = x25519KeyPair()
      try { ws.send(JSON.stringify({ hs: b64uEncode(kp.pub), v: [2], client: 'yi-hand' })) } catch (e) { fail(e instanceof Error ? e : new Error(String(e))) }
    })

    ws.addEventListener('message', (ev) => {
      if (closed) return
      let frame: unknown
      try { frame = JSON.parse(dataText(ev)) } catch { return }
      if (!frame || typeof frame !== 'object') return
      awaitingPong = false   // 任何来帧都证明连接活着
      const f = frame as { hs?: unknown; v?: unknown; error?: unknown; pong?: unknown }
      if (f.pong !== undefined) return
      if (!channel) {
        if (typeof f.error === 'string') { fail(new Error(`yi_relay_${f.error}`)); return }
        if (typeof f.hs !== 'string' || f.v !== 2 || !kp) return
        try {
          channel = makeV2Channel(deriveV2Keys(x25519Shared(kp.priv, b64uDecode(f.hs)), opts.authToken), 'client')
        } catch { fail(new Error('yi_relay_bad_server_hello')); return }
        settled = true
        clearTimeout(handshakeTimer)
        scheduleKeepalive()
        resolve(stream)
        return
      }
      // 握手之后的明文 {error}(auth_failed / stream_unknown / daemon_offline …)⇒ 这条流废了,干净地关。
      if (typeof f.error === 'string') { shutdown(); return }
      const sealed = SealedV2Frame.safeParse(frame)
      if (!sealed.success) return
      let pt: Uint8Array
      try { pt = channel.open(sealed.data) } catch { return }   // 篡改 / 重放:丢,流不断
      const raw = new TextDecoder().decode(pt)
      for (const cb of [...msgListeners]) { try { cb(raw) } catch { /* 监听者自己的事 */ } }
    })

    ws.addEventListener('close', () => {
      if (!settled) { fail(new Error('yi_relay_closed_before_handshake')); return }
      shutdown()
    })
    ws.addEventListener('error', () => { try { ws.close() } catch { /* noop */ } })
  })
}

/** HAND 侧直连:大脑 rendezvous(yi-ws-server.ts)的明文 WS。连上才 resolve;连上前断 / 出错 ⇒ reject。 */
export function openYiDirectStream(url: string, connect?: YiWsConnect): Promise<YiFrameStream> {
  return new Promise<YiFrameStream>((resolve, reject) => {
    const dial = connect ?? globalConnect
    let ws: TunnelWS
    try { ws = dial(url) } catch (e) { reject(e instanceof Error ? e : new Error(String(e))); return }
    let opened = false
    let closed = false
    const msgListeners: Array<(raw: string) => void> = []
    const closeListeners: Array<() => void> = []
    const shutdown = () => {
      if (closed) return
      closed = true
      try { ws.close() } catch { /* 已经关了 */ }
      if (opened) for (const cb of [...closeListeners]) { try { cb() } catch { /* noop */ } }
      else reject(new Error('yi_direct_closed_before_open'))
    }
    ws.addEventListener('open', () => {
      if (closed) return
      opened = true
      resolve({
        send(raw) { if (closed) throw new Error('yi_direct_stream_closed'); ws.send(raw) },
        close: shutdown,
        onMessage(cb) { msgListeners.push(cb) },
        onClose(cb) { if (closed) queueMicrotask(cb); else closeListeners.push(cb) },
      })
    })
    ws.addEventListener('message', (ev) => {
      if (closed) return
      const raw = dataText(ev)
      for (const cb of [...msgListeners]) { try { cb(raw) } catch { /* noop */ } }
    })
    ws.addEventListener('close', shutdown)
    ws.addEventListener('error', shutdown)
  })
}

export interface YiResilientHandClientOpts extends YiHandDeps {
  /** 大脑 rendezvous 的直连地址(局域网 / tailnet)。配了才先试直连。 */
  directUrl?: string
  /** 经中继去哪台 Hub。令牌用 `authToken`。 */
  relay?: { relayUrl: string; hubDaemonId: string }
  /** 直连等多久就放弃、改走中继。默认 3s(connectYiHandTransport)。 */
  directTimeoutMs?: number
  /** 重连退避:首次 `minReconnectMs`(默认 1s),连败翻倍,封顶 `maxReconnectMs`(默认 30s)。 */
  minReconnectMs?: number
  maxReconnectMs?: number
  /** 注入(测试 / 自定义传输):覆盖 directUrl / relay 推出来的打开方式。 */
  openDirect?: () => Promise<YiFrameStream>
  openRelay?: () => Promise<YiFrameStream>
  /** 拨号(测试注入)。 */
  connect?: YiWsConnect
  log?: (m: string) => void
}

export interface YiResilientHandClient {
  start(): void
  stop(): void
  hand: YiHand
  homeConnection(): 'connected' | 'disconnected' | 'unknown'
}

/** HAND 侧总装:一只手 + 直连优先 / 中继兜底 + 断线指数退避重连。 */
export function createYiResilientHandClient(opts: YiResilientHandClientOpts): YiResilientHandClient {
  const hand = createYiHand(opts)
  const log = opts.log ?? (() => {})
  const minMs = clampTimer(opts.minReconnectMs ?? 1_000)
  const maxMs = Math.max(minMs, clampTimer(opts.maxReconnectMs ?? 30_000))
  const relayTarget = opts.relay
  const directUrl = opts.directUrl

  const directOpener: (() => Promise<YiFrameStream>) | undefined =
    opts.openDirect ?? (directUrl ? () => openYiDirectStream(directUrl, opts.connect) : undefined)
  const relayOpener: () => Promise<YiFrameStream> =
    opts.openRelay
    ?? (relayTarget
      ? () => openYiRelayStream({ relayUrl: relayTarget.relayUrl, hubDaemonId: relayTarget.hubDaemonId, authToken: opts.authToken, ...(opts.connect ? { connect: opts.connect } : {}) })
      : () => Promise.reject(new Error('no relay configured')))

  let stopped = true
  let gen = 0
  let attempts = 0
  let conn: YiHandConnection | null = null
  let retryTimer: ReturnType<typeof setTimeout> | null = null
  // 直连和中继都从本流 initialize 成功算到关流。手经中继走 /v2/phone，主机离线时
  // room.ts 的 onDaemonGone 会关流，热替换却只关旧代 join。热替换后或主机卡死但
  // 连接未断时，空闲的手仍可能显示连着。保活只到中继，不另发会唤醒房间的探测。
  let link: ReturnType<YiResilientHandClient['homeConnection']> = 'unknown'

  function tracked(open: () => Promise<YiFrameStream>, myGen: number): () => Promise<YiFrameStream> {
    return async () => {
      const s = await open()
      let first = true
      let closed = false
      function onFrame(raw: string) {
        if (closed || myGen !== gen) return
        // 退避仍在收到 Hub 首帧时清零，令牌被拒直接关流时继续退避。
        if (first) { first = false; attempts = 0 }
        if (link === 'connected') return
        const msg = parseMessage(raw)
        if (msg.kind !== 'response' || msg.id !== 1) return
        if ((msg.result as { sessionId?: unknown } | null)?.sessionId === `s_${opts.handId}`) link = 'connected'
      }
      return {
        send: raw => s.send(raw),
        close: () => s.close(),
        onMessage(cb) { s.onMessage(raw => { onFrame(raw); cb(raw) }) },
        onClose(cb) {
          s.onClose(() => {
            if (closed) return
            closed = true
            if (myGen === gen) link = 'disconnected'
            cb()
          })
        },
      }
    }
  }

  function scheduleRetry(myGen: number): void {
    if (stopped || myGen !== gen || retryTimer) return
    link = 'disconnected'
    const delay = Math.min(maxMs, minMs * 2 ** Math.min(attempts, 30))
    attempts++
    log(`yi: hand ${opts.handId} reconnecting in ${delay}ms`)
    retryTimer = setTimeout(() => { retryTimer = null; void attempt(myGen) }, delay)
  }

  async function attempt(myGen: number): Promise<void> {
    if (stopped || myGen !== gen) return
    let c: YiHandConnection
    try {
      c = await connectYiHandTransport({
        hand,
        ...(directOpener ? { openDirect: tracked(directOpener, myGen) } : {}),
        openRelay: tracked(relayOpener, myGen),
        ...(opts.directTimeoutMs !== undefined ? { directTimeoutMs: opts.directTimeoutMs } : {}),
        log,
      })
    } catch (e) {
      log(`yi: hand ${opts.handId} could not reach the brain (${e instanceof Error ? e.message : String(e)})`)
      scheduleRetry(myGen)
      return
    }
    if (stopped || myGen !== gen) { c.close(); return }
    conn = c
    void c.closed.then(() => {
      if (stopped || myGen !== gen || conn !== c) return
      conn = null
      log(`yi: hand ${opts.handId} lost its ${c.via} link to the brain`)
      scheduleRetry(myGen)
    })
  }

  return {
    hand,
    homeConnection: () => link,
    start() {
      if (!stopped) return
      stopped = false
      attempts = 0
      void attempt(++gen)
    },
    stop() {
      stopped = true
      link = 'unknown'
      gen++
      if (retryTimer) { clearTimeout(retryTimer); retryTimer = null }
      const c = conn
      conn = null
      c?.close()
    },
  }
}
