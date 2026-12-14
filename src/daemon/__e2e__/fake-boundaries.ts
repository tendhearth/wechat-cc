/**
 * 真实形状沙盒(real-shaped.ts)用的系统边界替身:只替身「这台机器以外」的东西,daemon 内部一个模块都不 mock。
 *
 *  - `startFakeInternet`:网络守护的连通探测(generate_204)、出口 IP(ipify)、语音合成(http_tts)那几个外部 HTTP 端点,
 *    全部换成本机的一个 HTTP 服务。守护照真机那样开着,判据走的是真的 probe / ipify 代码路径。
 *  - `startFakeMailboxRelay`:笔友信箱中继(`mailbox_relays`)的 `/drop` `/fetch` `/ack`,存在内存里。不验签 ——
 *    验签是中继自己的事(apps/relay 的测试),这里只要 daemon 的社交 / 配对 / 信箱轮询能照真机那样起来、拨得通。
 *  - `startFakePhoneRelay`:手机中继 v2 的 daemon 那一侧(`/v2/daemon` 的 WebSocket):发 challenge、收到签名就回
 *    login_ok,也能为沙盒里的协议客户端转发流帧。
 *  - `fenceNetwork`:把 `fetch` / `WebSocket` 包一层,只放行本机(127.0.0.1 / localhost / ::1),往外的一律当场失败
 *    并记下来 —— 沙盒「不出网」是被强制的,不是靠自觉;记下来的那张单子让测试能断言「这次开机没想往外打」。
 */
import { b64uEncode, type ProtocolSocket } from '@wechat-cc/protocol'
import {
  FAKE_ACCOUNT_EMAIL, FAKE_ACCOUNT_ID, FAKE_ACCOUNT_JWK, FAKE_DEVICE_CODE, FAKE_REFRESH, FAKE_NONCE,
  fakeAccountCredentials, fakeDeviceCode, verifyFakeComputerJoin,
} from '../../test-support/fake-account-service'
import { serve, type Server } from '../../lib/runtime/http'

const LOOPBACK = /^(wss?|https?):\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?(\/|$)/i

export interface NetworkFence {
  /** 被拦下的往外请求(URL),按发生先后。 */
  blocked(): readonly string[]
  restore(): void
}

export function fenceNetwork(): NetworkFence {
  const blocked: string[] = []
  const g = globalThis as unknown as { fetch: typeof fetch; WebSocket: typeof WebSocket }
  const origFetch = g.fetch
  const origWs = g.WebSocket
  const urlOf = (input: unknown): string => typeof input === 'string' ? input : input instanceof URL ? input.href : String((input as { url?: unknown })?.url ?? input)
  g.fetch = Object.assign(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = urlOf(input)
    if (!LOOPBACK.test(url)) {
      blocked.push(url)
      throw new TypeError(`real-shaped sandbox: outbound network blocked (${url})`)
    }
    return origFetch(input, init)
  }, origFetch)
  class FencedWebSocket extends origWs {
    constructor(url: string | URL, protocols?: string | string[]) {
      const u = typeof url === 'string' ? url : url.href
      if (!LOOPBACK.test(u)) {
        blocked.push(u)
        throw new TypeError(`real-shaped sandbox: outbound websocket blocked (${u})`)
      }
      super(url, protocols)
    }
  }
  g.WebSocket = FencedWebSocket as unknown as typeof WebSocket
  return {
    blocked: () => blocked,
    restore() { g.fetch = origFetch; g.WebSocket = origWs },
  }
}

export interface FakeInternet {
  baseUrl: string
  /** 每个路径被打了几次(`/generate_204`、`/ip`、`/tts` …)。 */
  hits(path: string): number
  stop(): void
}

function fakeAccountEndpoint() {
  let access: string | undefined
  let challengedComputer: string | undefined
  return async (req: Request, url: URL): Promise<Response> => {
    const route = req.method + ' ' + url.pathname
    if (route === 'GET /.well-known/jwks.json') {
      return Response.json({ keys: [FAKE_ACCOUNT_JWK] }, { headers: { 'cache-control': 'public, max-age=300' } })
    }
    if (route === 'POST /v1/device/code') return Response.json(fakeDeviceCode(url.origin, 1))
    if (route === 'POST /v1/device/token') {
      const body = await req.json() as { device_code?: string }
      if (body.device_code !== FAKE_DEVICE_CODE) return Response.json({ error: 'expired_token' }, { status: 400 })
      const issued = fakeAccountCredentials(Date.now())
      access = issued.access_token
      return Response.json(issued)
    }
    if (route === 'POST /v1/logout') {
      const body = await req.json() as { refresh_token?: string }
      if (body.refresh_token !== FAKE_REFRESH) return Response.json({ error: 'invalid_request' }, { status: 400 })
      access = undefined
      return new Response(null, { status: 204 })
    }
    if (!access || req.headers.get('authorization') !== 'Bearer ' + access) {
      return Response.json({ error: 'unauthorized' }, { status: 401 })
    }
    if (route === 'GET /v1/me') return Response.json({ id: FAKE_ACCOUNT_ID, email: FAKE_ACCOUNT_EMAIL })
    if (route === 'POST /v1/computers/join/challenge') {
      const body = await req.json() as { computerId: string }
      challengedComputer = body.computerId
      return Response.json({ nonce: FAKE_NONCE, expires_in: 300 })
    }
    if (route === 'POST /v1/computers/join') {
      const body = await req.json() as Record<string, string>
      if (body.computerId !== challengedComputer || !await verifyFakeComputerJoin(body)) {
        return Response.json({ error: 'invalid_signature' }, { status: 401 })
      }
      return Response.json({ computerId: body.computerId, name: body.name })
    }
    return Response.json({ error: 'not_found' }, { status: 404 })
  }
}

export function startFakeInternet({probeReachable = true} = {}): FakeInternet {
  const hits = new Map<string, number>()
  const account = fakeAccountEndpoint()
  const server: Server = serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url)
      const path = url.pathname
      hits.set(path, (hits.get(path) ?? 0) + 1)
      if (path.startsWith('/v1/') || path === '/.well-known/jwks.json') return account(req, url)
      if (path === '/generate_204') return new Response(null, { status: probeReachable ? 204 : 503 })
      // TEST-NET-3(RFC 5737),不是谁真的地址
      if (path === '/ip') return new Response('203.0.113.7', { headers: { 'content-type': 'text/plain' } })
      // http_tts:回一段假的音频字节(daemon 只转发,不解码)
      if (path.startsWith('/tts')) return new Response(new Uint8Array([0x49, 0x44, 0x33, 0x04]), { headers: { 'content-type': 'audio/mpeg' } })
      return new Response('not found', { status: 404 })
    },
  })
  return { baseUrl: `http://127.0.0.1:${server.port}`, hits: (p) => hits.get(p) ?? 0, stop: () => server.stop(true) }
}

export interface FakeMailboxRelay {
  url: string
  /** 投进来的信封数(按收件箱)。 */
  dropped(mailbox?: string): number
  fetches(): number
  stop(): void
}

export function startFakeMailboxRelay(): FakeMailboxRelay {
  const boxes = new Map<string, Array<{ cursor: number; envelope: string }>>()
  let cursor = 0, fetches = 0
  const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } })
  const server: Server = serve({
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname
      if (req.method !== 'POST') return json({ error: 'method' }, 405)
      const body = await req.json().catch(() => null) as Record<string, unknown> | null
      if (!body) return json({ error: 'bad json' }, 400)
      if (path === '/drop') {
        const to = String(body.to ?? ''), envelope = String(body.envelope ?? '')
        if (!to || !envelope) return json({ error: 'bad drop' }, 400)
        const box = boxes.get(to) ?? []
        box.push({ cursor: ++cursor, envelope })
        boxes.set(to, box)
        return json({ ok: true, cursor })
      }
      if (path === '/fetch') {
        fetches++
        const since = Number(body.since ?? 0)
        const items = (boxes.get(String(body.mailbox ?? '')) ?? []).filter(i => i.cursor > since).slice(0, 64)
        return json({ items, next_cursor: items.at(-1)?.cursor ?? since })
      }
      if (path === '/ack') {
        const box = boxes.get(String(body.mailbox ?? ''))
        if (box) boxes.set(String(body.mailbox), box.filter(i => i.cursor > Number(body.up_to_cursor ?? 0)))
        return json({ ok: true })
      }
      return json({ error: 'not found' }, 404)
    },
  })
  return {
    url: `http://127.0.0.1:${server.port}`,
    dropped: (mailbox) => mailbox ? (boxes.get(mailbox)?.length ?? 0) : [...boxes.values()].reduce((n, b) => n + b.length, 0),
    fetches: () => fetches,
    stop: () => server.stop(true),
  }
}

export interface FakePhoneRelay {
  /** 写进 agent-config 的 `relay_v2_url`。 */
  url: string
  /** 登录成功过几次(daemon 的隧道客户端连上并签了 challenge)。 */
  logins(): number
  openPhone(): ProtocolSocket
  openJoin(): ProtocolSocket
  /** daemon 发上来的控制消息(登录 / ping 以外的:push_sync、push_reg、push …),按到达先后。看 App 推送真发出去没有。 */
  controls(): ReadonlyArray<Record<string, unknown>>
  stop(): void
}

/** 手机中继 v2 的 daemon 侧。WebSocket 服务端只有 Bun.serve 有(同 yi-ws-server 的理由),这里是测试代码,直接用。 */
export function startFakePhoneRelay(): FakePhoneRelay {
  let logins = 0
  let nextStream = 0
  let joinCap = false
  let sendToDaemon: ((raw: string) => void) | undefined
  type Leg = { message(raw: string): void; closed(): void }
  const phones = new Map<string, Leg>()
  const joins = new Map<string, Leg>()
  const controls: Array<Record<string, unknown>> = []
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(req, srv) {
      if (new URL(req.url).pathname === '/v2/daemon' && srv.upgrade(req)) return undefined
      return new Response('not found', { status: 404 })
    },
    websocket: {
      open(ws) { ws.send(JSON.stringify({ challenge: 'sandbox-challenge' })) },
      message(ws, raw) {
        let msg: Record<string, unknown> = {}
        try { msg = JSON.parse(String(raw)) as Record<string, unknown> } catch { return }
        if (typeof msg.sig === 'string' && typeof msg.pub === 'string') {
          logins++
          joinCap = false
          sendToDaemon = raw => { ws.send(raw) }
          ws.send(JSON.stringify({ login_ok: true }))
          return
        }
        if ('ping' in msg) { ws.send(JSON.stringify({ pong: msg.ping })); return }
        if (typeof msg.stream === 'string' && 'frame' in msg) {
          phones.get(msg.stream)?.message(JSON.stringify(msg.frame))
          return
        }
        if ('join_cap' in msg) joinCap = true
        const joinOut = msg.join_out as { flow: string; frame: unknown } | undefined
        if (joinOut) { joins.get(joinOut.flow)?.message(JSON.stringify(joinOut.frame)); return }
        const joinClose = msg.join_close as { flow: string } | undefined
        if (joinClose) {
          joins.get(joinClose.flow)?.closed()
          joins.delete(joinClose.flow)
          return
        }
        if (typeof msg.stream === 'string' && msg.close === true) {
          phones.get(msg.stream)?.closed()
          phones.delete(msg.stream)
          return
        }
        controls.push(msg)
        const push = msg.push as { device?: unknown; ref?: unknown } | undefined
        if (push && typeof push.ref === 'string') ws.send(JSON.stringify({ push_result: { device: push.device, ok: true, code: 'ok', ref: push.ref } }))
      },
    },
  })
  function openLeg(join: boolean): ProtocolSocket {
    const stream = join ? b64uEncode(crypto.getRandomValues(new Uint8Array(16))) : `sandbox-phone-${++nextStream}`
    const legs = join ? joins : phones
    const callbacks: Leg = { message: () => {}, closed: () => {} }
    legs.set(stream, callbacks)
    return {
      send(raw) {
        if (!legs.has(stream)) return
        const frame: unknown = JSON.parse(raw)
        sendToDaemon?.(JSON.stringify(join ? { join_in: { flow: stream, frame } } : { stream, frame }))
      },
      close() {
        if (!legs.delete(stream)) return
        sendToDaemon?.(JSON.stringify(join ? { join_close: { flow: stream } } : { stream, closed: true }))
      },
      onOpen: cb => queueMicrotask(() => {
        cb()
        if (join && (!sendToDaemon || !joinCap)) {
          callbacks.message(JSON.stringify({ error: sendToDaemon ? 'join_unsupported' : 'daemon_offline' }))
          callbacks.closed()
          legs.delete(stream)
        }
      }),
      onMessage: cb => { callbacks.message = cb },
      onClose: cb => { callbacks.closed = cb },
    }
  }
  return {
    url: `ws://127.0.0.1:${server.port}`,
    logins: () => logins,
    controls: () => [...controls],
    openPhone() { return openLeg(false) },
    openJoin() { return openLeg(true) },
    stop: () => server.stop(true),
  }
}

/** 三个平台的自动分配范围(Linux 32768–60999,macOS / Windows 49152–65535)之外的一段。 */
export const FIXED_PORT_MIN = 20000, FIXED_PORT_MAX = 32767
const handedOut = new Set<number>()
const bindOnce = (port: number): void => { serve({ port, hostname: '127.0.0.1', fetch: () => new Response('') }).stop(true) }

/**
 * 给配置里必须写死端口的监听挑一个端口(A2A / 乙 hub 不接受 0)。
 *
 * 不能「绑 0、读出端口、关掉」:那样拿到的是系统自动分配范围里的端口,关掉以后内核随时会把它再发给别人 ——
 * 任何一条往外的连接、任何一个绑 0 的监听(internal-api 就绑 0)。沙盒一轮要重启 daemon 几十次,
 * 每次重启这个端口都要空出来再占回去;2026-12-13 合并队列里撞上了(乙 hub:`Is port 35705 in use?`)。
 * 所以从自动分配范围之外随机取一个,真绑一下确认此刻空着;同一进程里发过的不再发。
 */
export function freePort(random: () => number = Math.random, probe: (port: number) => void = bindOnce): number {
  let last: unknown
  for (let attempt = 0; attempt < 200; attempt++) {
    const port = FIXED_PORT_MIN + Math.floor(random() * (FIXED_PORT_MAX - FIXED_PORT_MIN + 1))
    if (handedOut.has(port)) continue
    try { probe(port) } catch (error) { last = error; continue }
    handedOut.add(port)
    return port
  }
  throw new Error(`freePort: ${FIXED_PORT_MIN}–${FIXED_PORT_MAX} 里连试 200 次都没拿到端口(最后一次:${last === undefined ? '都是发过的' : String(last)})`)
}

/**
 * 沙盒里「等一条外发消息」超时的时候,daemon 那段时间在干什么。
 *
 * 光有 outbox 只知道哪条没发出来,不知道卡在哪。2026-12-13 Windows 上两次(同一天、两个不相干的 PR)卡在同一步:
 * 主人批准访客后,给访客的那句「主人同意啦!」没到假微信,此后 30 秒 daemon 对主人的下一条消息也没有回应;
 * 当时的失败输出里没有 daemon 日志,定位不了。所以超时的时候把日志带出来:等待开始前的几行(卡住之前在做什么)
 * 和等待期间的全部(上限 `max` 行,超了留头留尾 —— 头是卡住的那一步,尾是最后还在动的东西)。
 * 只在失败时跑;日志里只有沙盒的假数据。
 */
export function stallEvidence(lines: readonly string[], from: number, failedSends: readonly unknown[] = [], max = 120): string {
  const clip = (line: string) => line.length > 400 ? `${line.slice(0, 400)}…(共 ${line.length} 字)` : line
  const during = lines.slice(from), head = Math.ceil(max / 3)
  const shown = during.length <= max ? during : [...during.slice(0, head), `…(中间略去 ${during.length - max} 行)`, ...during.slice(-(max - head))]
  return [
    `--- daemon 日志:等待开始前 ${Math.min(from, 15)} 行 ---`, ...lines.slice(Math.max(0, from - 15), from).map(clip),
    `--- daemon 日志:等待期间 ${during.length} 行${during.length ? '' : '(一行都没有:daemon 这段时间没有任何动静)'} ---`, ...shown.map(clip),
    `--- 假微信拒掉的发送:${failedSends.length} 条${failedSends.length ? ',最后几条 ' + JSON.stringify(failedSends.slice(-5)) : ''} ---`,
  ].join('\n')
}

