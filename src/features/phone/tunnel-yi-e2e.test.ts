/**
 * 乙 v3 零 VPN:手(openYiRelayStream)⇄ 内存中继 ⇄ 隧道(makeTunnelClient)⇄ attachYiHandStream ⇄ Hub。
 * 两头都是协议包的真密码学;中继这一段只转发 JSON 信封,断言它从头到尾只见密文。
 * 另:隧道登录带纪元 / 角色、主备控制帧转交、epoch_stale 之后不再重连。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  RELAY_SUBPROTOCOL, SealedV2Frame, b64uDecode, b64uEncode, deriveV2Keys, makeV2Channel, relayIdFromPub, relayIdProtocol, relayKeyPair,
  verifyRelayLogin, x25519KeyPair, x25519Shared,
} from '@wechat-cc/protocol'
import { createYiHub } from '../../app/yi-hub'
import { createYiHand } from '../../app/yi-hand'
import { attachYiHandStream, connectYiHandTransport } from '../../daemon/yi-stream-transport'
import { openYiRelayStream } from '../../daemon/yi-relay-client'
import { buildRequest } from '../../domain/yi-protocol'
import { makeTunnelClient, type TunnelClientDeps, type TunnelWS, type TunnelYiFrameStream } from './tunnel-client'
import { loadOrCreateRelayIdentity } from './relay-identity'

const HUB_ID = relayIdFromPub(relayKeyPair().pub)
const HAND_TOKEN = 'yh_home_secret_token_0001'
const DEVICE_TOKEN = 'dphone0000'

const until = (cond: () => boolean, timeout = 2000) => vi.waitFor(() => { if (!cond()) throw new Error('not yet') }, { timeout, interval: 2 })
const later = (fn: () => void) => { setTimeout(fn, 0) }

type Handler = (ev: { data?: unknown }) => void
function eventTarget() {
  const hs: Record<string, Handler[]> = {}
  return {
    on: (t: string, h: Handler) => { (hs[t] ??= []).push(h) },
    emit: (t: string, ev: { data?: unknown } = {}) => { for (const h of hs[t] ?? []) h(ev) },
  }
}

/**
 * 内存里的中继房间:一条 daemon socket、任意条手机 socket。照 apps/relay room.ts 的转发规矩:
 * 手机帧包成 `{stream, frame}` 给 daemon;daemon 的 `{stream, frame}` 拆开原样给那条手机流;`{stream, close:true}`
 * ⇒ 关那条手机流(不回 closed);手机断开 ⇒ daemon 收 `{stream, closed:true}`;固定串 ping 在边缘回 pong。
 */
function relayPipe() {
  const daemonEv = eventTarget()
  const daemonSent: string[] = []
  const phoneSent: Array<{ stream: string; raw: string }> = []
  const phoneReceived: Array<{ stream: string; raw: string }> = []
  const dials: Array<{ url: string; protocols?: string[] }> = []
  const phones = new Map<string, { receive(raw: string): void; closeFromRelay(): void }>()
  let seq = 0
  let daemonOpen = true

  const toDaemon = (o: unknown) => later(() => { if (daemonOpen) daemonEv.emit('message', { data: JSON.stringify(o) }) })

  const daemonWs: TunnelWS = {
    readyState: 1,
    send(s) {
      daemonSent.push(s)
      const m = JSON.parse(s) as { stream?: unknown; frame?: unknown; close?: unknown }
      if (typeof m.stream !== 'string') return
      const p = phones.get(m.stream)
      if (!p) return
      if (m.close === true) { later(() => p.closeFromRelay()); return }
      const raw = JSON.stringify(m.frame ?? {})
      later(() => p.receive(raw))
    },
    close() {
      if (!daemonOpen) return
      daemonOpen = false
      later(() => daemonEv.emit('close'))
      for (const p of [...phones.values()]) later(() => p.closeFromRelay())   // daemon_offline 时房间关掉所有手机流
    },
    addEventListener: (t, h) => daemonEv.on(t, h),
  }

  function phoneConnect(url: string, protocols?: string[]): TunnelWS {
    dials.push({ url, ...(protocols ? { protocols } : {}) })
    const stream = `s${++seq}`
    const ev = eventTarget()
    let closed = false
    const ws: TunnelWS = {
      readyState: 1,
      send(raw) {
        if (closed) throw new Error('closed')
        if (raw === '{"ping":1}') { later(() => { if (!closed) ev.emit('message', { data: '{"pong":1}' }) }); return }
        phoneSent.push({ stream, raw })
        toDaemon({ stream, frame: JSON.parse(raw) })
      },
      close() {
        if (closed) return
        closed = true
        phones.delete(stream)
        later(() => ev.emit('close'))
        toDaemon({ stream, closed: true })
      },
      addEventListener: (t, h) => ev.on(t, h),
    }
    phones.set(stream, {
      receive(raw) { if (closed) return; phoneReceived.push({ stream, raw }); ev.emit('message', { data: raw }) },
      closeFromRelay() { if (closed) return; closed = true; phones.delete(stream); ev.emit('close') },
    })
    later(() => { if (!closed) ev.emit('open') })
    return ws
  }

  return {
    daemonConnect: () => daemonWs,
    phoneConnect,
    toDaemon,
    daemonSent, phoneSent, phoneReceived, dials,
    openPhones: () => phones.size,
    /** 中继里所有经过的字节(两个方向)。 */
    wire: () => [...daemonSent, ...phoneSent.map(p => p.raw), ...phoneReceived.map(p => p.raw)].join('\n'),
  }
}
type Pipe = ReturnType<typeof relayPipe>

function brain(pipe: Pipe, over: Partial<TunnelClientDeps> = {}) {
  const hub = createYiHub({ reconnectGraceMs: 5_000 })
  const yiStreams: Array<{ handId: string; stream: TunnelYiFrameStream }> = []
  const disposers: Array<() => void> = []
  const logs: string[] = []
  const tunnel = makeTunnelClient({
    daemonId: HUB_ID,
    relayUrl: 'wss://relay.test/v2/daemon',
    connect: pipe.daemonConnect,
    handleRequest: async () => new Response('nope', { status: 404 }),
    knownDeviceTokens: () => [DEVICE_TOKEN],
    login: { sign: () => ({ pub: 'p', sig: 's' }) },
    knownHands: () => [{ handId: 'office', token: 'yh_office_other_token' }, { handId: 'home', token: HAND_TOKEN }],
    onYiHandStream: (handId, stream) => { yiStreams.push({ handId, stream }); disposers.push(attachYiHandStream(hub, handId, stream)) },
    log: (_t, l) => logs.push(l),
    ...over,
  })
  tunnel.start()
  pipe.toDaemon({ login_ok: true })
  return { hub, tunnel, yiStreams, disposers, logs }
}

function newHand(onExec?: Parameters<typeof createYiHand>[0]['onExec']) {
  return createYiHand({
    handId: 'home', authToken: HAND_TOKEN, capabilities: ['exec'], seats: [{ seatId: 'home-claude', provider: 'claude' }], platform: 'linux',
    onExec: onExec ?? (async (t, ctx) => { ctx!.emitProgress({ kind: 'step', summary: 'working on it' }); return { ok: true, response: `ran:${t.prompt}` } }),
  })
}

const relayOpen = (pipe: Pipe, authToken = HAND_TOKEN) => () =>
  openYiRelayStream({ relayUrl: 'https://relay.test/', hubDaemonId: HUB_ID, authToken, connect: pipe.phoneConnect, keepaliveMs: 0 })

describe('乙 v3 over relay v2 — end-to-end encrypted hand stream', () => {
  it('dispatches a task to a hand behind the relay: progress + response round-trip, relay sees only ciphertext', async () => {
    const pipe = relayPipe()
    const { hub, tunnel, yiStreams } = brain(pipe)
    const progress: Array<[string, string]> = []
    hub.onProgress((h, ev) => progress.push([h, ev.summary]))

    const conn = await connectYiHandTransport({ hand: newHand(), openRelay: relayOpen(pipe) })
    expect(conn.via).toBe('relay')
    await until(() => hub.isConnected('home'))
    expect(yiStreams.map(s => s.handId)).toEqual(['home'])

    // 手像一台网页手机那样拨号:/v2/phone?id=<hub>,子协议带中继版本 + hub id
    expect(pipe.dials).toHaveLength(1)
    expect(pipe.dials[0]!.url).toBe(`wss://relay.test/v2/phone?id=${HUB_ID}`)
    expect(pipe.dials[0]!.protocols).toEqual([RELAY_SUBPROTOCOL, relayIdProtocol(HUB_ID)])
    // 握手明文:只有临时公钥、v:[2] 与 client:'yi-hand'
    expect(Object.keys(JSON.parse(pipe.phoneSent[0]!.raw)).sort()).toEqual(['client', 'hs', 'v'])
    expect(JSON.parse(pipe.phoneSent[0]!.raw)).toMatchObject({ v: [2], client: 'yi-hand' })

    await until(() => hub.listHands()[0]?.seats !== undefined)
    await expect(hub.dispatchByCapability({ prompt: 'deploy-the-thing', requiredCapabilities: ['exec'] }, 2000))
      .resolves.toEqual({ ok: true, response: 'ran:deploy-the-thing', handId: 'home', seatId: 'home-claude' })
    expect(progress).toEqual([['home', 'working on it']])

    // 中继这一段:令牌、提示词、回复、进展、方法名一个都不该以明文出现
    const wire = pipe.wire()
    for (const secret of [HAND_TOKEN, 'deploy-the-thing', 'ran:deploy-the-thing', 'working on it', 'task/dispatch', 'initialize', 'home-claude']) {
      expect(wire).not.toContain(secret)
    }
    // 握手之后每一帧都是密封帧
    for (const p of pipe.phoneSent.slice(1)) expect(SealedV2Frame.safeParse(JSON.parse(p.raw)).success).toBe(true)

    conn.close()
    await until(() => !hub.isConnected('home'))
    tunnel.stop()
    hub.dispose()
  })

  it('a hand with the wrong token is told auth_failed and never attaches', async () => {
    const pipe = relayPipe()
    const { hub, tunnel, yiStreams, logs } = brain(pipe)
    const conn = await connectYiHandTransport({ hand: newHand(), openRelay: relayOpen(pipe, 'yh_wrong_token') })
    await conn.closed
    expect(pipe.phoneReceived.map(p => JSON.parse(p.raw))).toContainEqual({ error: 'auth_failed' })
    expect(pipe.daemonSent.map(s => JSON.parse(s))).toContainEqual({ stream: 's1', close: true })
    expect(yiStreams).toEqual([])
    expect(hub.isConnected('home')).toBe(false)
    expect(logs.some(l => l.includes('yi-hand frame auth failed'))).toBe(true)
    tunnel.stop()
    hub.dispose()
  })

  it('hand tokens and phone device tokens do not cross over', async () => {
    const pipe = relayPipe()
    const { hub, tunnel, yiStreams } = brain(pipe)
    // 手机的设备令牌拿去开乙手流 ⇒ auth_failed
    const asHand = await connectYiHandTransport({ hand: newHand(), openRelay: relayOpen(pipe, DEVICE_TOKEN) })
    await asHand.closed
    expect(yiStreams).toEqual([])

    // 乙手令牌冒充手机(不报 client:'yi-hand')⇒ 也是 auth_failed
    const kp = x25519KeyPair()
    const phone = pipe.phoneConnect(`wss://relay.test/v2/phone?id=${HUB_ID}`)
    const got: string[] = []
    phone.addEventListener('message', ev => got.push(String(ev.data)))
    await new Promise(r => setTimeout(r, 5))
    phone.send(JSON.stringify({ hs: b64uEncode(kp.pub), v: [2], client: 'web' }))
    await until(() => got.length === 1)
    const hello = JSON.parse(got[0]!) as { hs: string }
    const chan = makeV2Channel(deriveV2Keys(x25519Shared(kp.priv, b64uDecode(hello.hs)), HAND_TOKEN), 'client')
    phone.send(JSON.stringify(chan.seal(new TextEncoder().encode(JSON.stringify({ t: 'ping', rid: '1' })))))
    await until(() => got.length === 2)
    expect(JSON.parse(got[1]!)).toEqual({ error: 'auth_failed' })
    expect(hub.isConnected('home')).toBe(false)
    tunnel.stop()
    hub.dispose()
  })

  it('without knownHands / onYiHandStream wired, yi-hand streams are rejected', async () => {
    const pipe = relayPipe()
    const { hub, tunnel } = brain(pipe, { knownHands: undefined, onYiHandStream: undefined })
    const conn = await connectYiHandTransport({ hand: newHand(), openRelay: relayOpen(pipe) })
    await conn.closed
    expect(pipe.phoneReceived.map(p => JSON.parse(p.raw))).toContainEqual({ error: 'auth_failed' })
    expect(hub.isConnected('home')).toBe(false)
    tunnel.stop()
    hub.dispose()
  })

  it('drops replayed and tampered frames without breaking the stream', async () => {
    const pipe = relayPipe()
    const { hub, tunnel, logs } = brain(pipe)
    const conn = await connectYiHandTransport({ hand: newHand(), openRelay: relayOpen(pipe) })
    await until(() => hub.isConnected('home'))
    const firstSealed = JSON.parse(pipe.phoneSent[1]!.raw) as { c: string; ct: string }

    pipe.toDaemon({ stream: 's1', frame: firstSealed })                                    // 重放
    const flipped = firstSealed.ct.charAt(5) === 'A' ? 'B' : 'A'
    pipe.toDaemon({ stream: 's1', frame: { c: '999', ct: firstSealed.ct.slice(0, 5) + flipped + firstSealed.ct.slice(6) } })   // 篡改
    pipe.toDaemon({ stream: 's1', frame: { not: 'sealed' } })                               // 不是密封帧
    await new Promise(r => setTimeout(r, 10))
    expect(logs.filter(l => l.includes('dropped a bad frame'))).toHaveLength(1)            // 只记一次

    expect(hub.isConnected('home')).toBe(true)
    await expect(hub.dispatchTask('home', { prompt: 'still-ok' }, 2000)).resolves.toEqual({ ok: true, response: 'ran:still-ok' })
    conn.close()
    tunnel.stop()
    hub.dispose()
  })

  it('the hand closing its socket fires the brain-side onClose once and detaches the hand', async () => {
    const pipe = relayPipe()
    const { hub, tunnel, yiStreams } = brain(pipe)
    const conn = await connectYiHandTransport({ hand: newHand(), openRelay: relayOpen(pipe) })
    await until(() => hub.isConnected('home'))
    const closes = vi.fn()
    yiStreams[0]!.stream.onClose(closes)
    conn.close()
    await until(() => !hub.isConnected('home'))
    tunnel.stop()                                       // 之后再停隧道不会再触发一次
    await new Promise(r => setTimeout(r, 5))
    expect(closes).toHaveBeenCalledTimes(1)
    expect(() => yiStreams[0]!.stream.send('x')).toThrow()
    hub.dispose()
  })

  it('brain-side dispose closes the relay stream; the hand sees its link drop', async () => {
    const pipe = relayPipe()
    const { hub, tunnel, disposers } = brain(pipe)
    const conn = await connectYiHandTransport({ hand: newHand(), openRelay: relayOpen(pipe) })
    await until(() => hub.isConnected('home'))
    disposers[0]!()
    await conn.closed
    expect(pipe.daemonSent.map(s => JSON.parse(s))).toContainEqual({ stream: 's1', close: true })
    expect(pipe.openPhones()).toBe(0)
    tunnel.stop()
    hub.dispose()
  })

  it('tunnel.stop() and a relay socket drop both close live yi-hand streams', async () => {
    for (const how of ['stop', 'drop'] as const) {
      const pipe = relayPipe()
      const { hub, tunnel, yiStreams } = brain(pipe, { reconnectMs: 60_000 })
      await connectYiHandTransport({ hand: newHand(), openRelay: relayOpen(pipe) })
      await until(() => hub.isConnected('home'))
      const closes = vi.fn()
      yiStreams[0]!.stream.onClose(closes)
      if (how === 'stop') tunnel.stop()
      else pipe.daemonConnect().close()
      await until(() => closes.mock.calls.length === 1)
      await until(() => !hub.isConnected('home'))
      tunnel.stop()
      hub.dispose()
    }
  })

  it('a hand unpaired mid-stream is cut off on its next frame', async () => {
    const pipe = relayPipe()
    let hands = [{ handId: 'home', token: HAND_TOKEN }]
    const { hub, tunnel } = brain(pipe, { knownHands: () => hands })
    const conn = await connectYiHandTransport({ hand: newHand(), openRelay: relayOpen(pipe) })
    await until(() => hub.isConnected('home'))
    hands = []
    const p = hub.dispatchTask('home', { prompt: 'after-unpair' }, 2000)   // 手回结果的那一帧到了才被认出已撤
    await conn.closed
    await until(() => !hub.isConnected('home'))
    await expect(p).resolves.toMatchObject({ ok: false })
    expect(pipe.phoneReceived.map(r => JSON.parse(r.raw))).toContainEqual({ error: 'auth_failed' })
    tunnel.stop()
    hub.dispose()
  })

  it('an IDLE hand revoked mid-stream never receives the next prompt (checked before sealing, not only on inbound frames)', async () => {
    // 手的保活 ping 由中继边缘直接回、到不了大脑:只在收帧时核对,闲着的手被撤后大脑仍会把新任务封进旧流发过去。
    const pipe = relayPipe()
    let hands = [{ handId: 'home', token: HAND_TOKEN }]
    const { hub, tunnel, logs } = brain(pipe, { knownHands: () => hands })
    const ran: string[] = []
    const conn = await connectYiHandTransport({ hand: newHand(async (t) => { ran.push(t.prompt); return { ok: true, response: 'ran' } }), openRelay: relayOpen(pipe) })
    await until(() => hub.isConnected('home'))
    await expect(hub.dispatchTask('home', { prompt: 'before-revoke' }, 2000)).resolves.toEqual({ ok: true, response: 'ran' })
    await new Promise(r => setTimeout(r, 30))   // let the task/ack for it drain through the pipe
    const sealedToHand = pipe.phoneReceived.length

    hands = []   // owner revokes it (panel / `hand revoke`) while it sits idle
    const p = hub.dispatchTask('home', { prompt: 'SECRET-after-revoke' }, 300)
    await conn.closed
    await expect(p).resolves.toMatchObject({ ok: false })
    expect(ran).toEqual(['before-revoke'])
    // Nothing sealed went to the hand after the revoke — only the plaintext auth_failed.
    expect(pipe.phoneReceived.slice(sealedToHand).map(r => JSON.parse(r.raw))).toEqual([{ error: 'auth_failed' }])
    expect(logs.some(l => l.includes('no longer paired — closing stream'))).toBe(true)
    tunnel.stop()
    hub.dispose()
  })

  it('a hand claiming a different handId inside initialize is refused (stream is bound by its token)', async () => {
    const pipe = relayPipe()
    const { hub, tunnel } = brain(pipe)
    const stream = await relayOpen(pipe)()
    const closed = vi.fn()
    stream.onClose(closed)
    stream.send(buildRequest(1, 'initialize', { handId: 'office', capabilities: [] }))
    await until(() => closed.mock.calls.length === 1)
    expect(hub.isConnected('home')).toBe(false)
    expect(hub.isConnected('office')).toBe(false)
    tunnel.stop()
    hub.dispose()
  })
})

// ── 隧道登录纪元 / 主备控制帧 / epoch_stale 护栏 ─────────────────────────────

function fakeSocket() {
  const sent: string[] = []
  const ev = eventTarget()
  return {
    ws: { send: (s: string) => { sent.push(s) }, close: vi.fn(), addEventListener: (t: string, h: Handler) => ev.on(t, h), readyState: 1 },
    sent,
    emit: (o: unknown) => ev.emit('message', { data: JSON.stringify(o) }),
    emitClose: () => ev.emit('close'),
  }
}

function baseDeps(over: Partial<TunnelClientDeps>): TunnelClientDeps {
  return {
    daemonId: HUB_ID, relayUrl: 'wss://relay.test/v2/daemon', handleRequest: async () => new Response(''),
    knownDeviceTokens: () => [], login: { sign: () => ({ pub: 'p', sig: 's' }) }, log: () => {}, ...over,
  }
}

describe('tunnel-client — hub epoch login fencing', () => {
  let dir: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'tunnel-epoch-')) })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); vi.useRealTimers() })

  it('signs the challenge with the epoch / hubRole from loginOpts (re-read on every login)', () => {
    const identity = loadOrCreateRelayIdentity(dir)
    const s1 = fakeSocket(), s2 = fakeSocket()
    const socks = [s1, s2]
    let epoch = 4
    const client = makeTunnelClient(baseDeps({
      daemonId: identity.id, login: identity, loginOpts: () => ({ epoch, hubRole: 'primary' }),
      connect: () => socks.shift()!.ws as never, reconnectMs: 1,
    }))
    vi.useFakeTimers()
    client.start()
    s1.emit({ challenge: 'c-one' })
    const login1 = JSON.parse(s1.sent[0]!) as { pub: string; sig: string; epoch: number; hubRole: string }
    expect(login1).toMatchObject({ epoch: 4, hubRole: 'primary' })
    expect(verifyRelayLogin(identity.id, 'c-one', login1.pub, login1.sig, { epoch: 4, hubRole: 'primary' })).toBe(true)

    epoch = 5
    s1.emitClose()
    vi.advanceTimersByTime(2_000)
    s2.emit({ challenge: 'c-two' })
    const login2 = JSON.parse(s2.sent[0]!) as { pub: string; sig: string; epoch: number }
    expect(login2.epoch).toBe(5)
    expect(verifyRelayLogin(identity.id, 'c-two', login2.pub, login2.sig, { epoch: 5, hubRole: 'primary' })).toBe(true)
    client.stop()
  })

  it('without loginOpts (or when it returns undefined) the login is the legacy {pub, sig}', () => {
    const identity = loadOrCreateRelayIdentity(dir)
    for (const loginOpts of [undefined, () => undefined]) {
      const s = fakeSocket()
      const sign = vi.fn(identity.sign)
      const client = makeTunnelClient(baseDeps({ daemonId: identity.id, login: { sign }, ...(loginOpts ? { loginOpts } : {}), connect: () => s.ws as never }))
      client.start()
      s.emit({ challenge: 'chal' })
      expect(sign).toHaveBeenCalledWith('chal', undefined)
      const login = JSON.parse(s.sent[0]!) as Record<string, string>
      expect(Object.keys(login).sort()).toEqual(['pub', 'sig'])
      expect(verifyRelayLogin(identity.id, 'chal', login.pub!, login.sig!)).toBe(true)
      client.stop()
    }
  })

  it('forwards primary_status / primary_offline (and still push_result / errors) to onControl', () => {
    const s = fakeSocket()
    const onControl = vi.fn()
    const client = makeTunnelClient(baseDeps({ connect: () => s.ws as never, onControl, loginOpts: () => ({ epoch: 2, hubRole: 'standby' }) }))
    client.start()
    s.emit({ login_ok: true })
    s.emit({ primary_status: { online: true, epoch: 2 } })
    s.emit({ primary_offline: { epoch: 2, at: 123 } })
    s.emit({ push_result: { ok: true } })
    s.emit({ error: 'rate_limited' })
    s.emit({ something_else: 1 })
    expect(onControl.mock.calls.map(c => c[0])).toEqual([
      { primary_status: { online: true, epoch: 2 } },
      { primary_offline: { epoch: 2, at: 123 } },
      { push_result: { ok: true } },
      { error: 'rate_limited' },
    ])
    client.stop()
  })

  it('epoch_stale halts reconnects until start() is called again', () => {
    vi.useFakeTimers()
    const socks = [fakeSocket(), fakeSocket(), fakeSocket()]
    let i = 0
    const connect = vi.fn(() => socks[i++]!.ws as never)
    const onControl = vi.fn()
    const logs: string[] = []
    const client = makeTunnelClient(baseDeps({ connect, onControl, reconnectMs: 15_000, log: (_t, l) => logs.push(l) }))
    client.start()
    socks[0]!.emit({ login_ok: true })
    socks[0]!.emit({ error: 'epoch_stale' })
    expect(onControl).toHaveBeenCalledWith({ error: 'epoch_stale' })
    socks[0]!.emitClose()                       // 中继随后以 4009 关连接
    vi.advanceTimersByTime(10 * 60_000)
    expect(connect).toHaveBeenCalledTimes(1)    // 被顶掉的主机不再重连
    expect(client.connected()).toBe(false)
    expect(logs.some(l => l.includes('epoch_stale'))).toBe(true)

    client.start()                              // 调用方(拿到新纪元之后)显式再开
    expect(connect).toHaveBeenCalledTimes(2)
    socks[1]!.emitClose()
    vi.advanceTimersByTime(2_000)
    expect(connect).toHaveBeenCalledTimes(3)    // 恢复正常的退避重连
    client.stop()
  })

  it('epoch_stale on a reconnected socket halts further reconnects too', () => {
    vi.useFakeTimers()
    const socks = [fakeSocket(), fakeSocket()]
    let i = 0
    const connect = vi.fn(() => socks[i++]!.ws as never)
    const client = makeTunnelClient(baseDeps({ connect, reconnectMs: 15_000 }))
    client.start()
    // 第一条普通断线 ⇒ 照常 2s 后重连;重连上的那条收到 epoch_stale ⇒ 之后不再重连
    socks[0]!.emitClose()
    vi.advanceTimersByTime(2_000)
    expect(connect).toHaveBeenCalledTimes(2)
    socks[1]!.emit({ error: 'epoch_stale' })
    socks[1]!.emitClose()
    vi.advanceTimersByTime(10 * 60_000)
    expect(connect).toHaveBeenCalledTimes(2)
    client.stop()
  })

  it('start() while the socket is still up does not dial a second connection', () => {
    const s = fakeSocket()
    const connect = vi.fn(() => s.ws as never)
    const client = makeTunnelClient(baseDeps({ connect }))
    client.start()
    client.start()
    expect(connect).toHaveBeenCalledTimes(1)
    client.stop()
  })
})
