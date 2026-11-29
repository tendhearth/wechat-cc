import { env, runDurableObjectAlarm, runInDurableObject, SELF } from 'cloudflare:test'
import { describe, expect, it } from 'vitest'
import { b64uEncode, signPhoneJoinHello, x25519KeyPair, type JoinHello } from '@wechat-cc/protocol'
import type { Att, Room } from '../src/room'
import { connectDaemon, connectPhone, newIdentity, type Sock } from './helpers'

const send = (s: Sock, frame: unknown) => s.ws.send(JSON.stringify(frame))
const sealed = { v: 1, type: 'sealed', seq: 1, ct: b64uEncode(new Uint8Array(22)) }
const stubFor = (id: string) => env.ROOM.get(env.ROOM.idFromName(id))

async function capable(d: Sock) {
  send(d, { join_cap: { v: 1 } })
  send(d, { ping: 2 })
  expect(await d.next()).toEqual({ pong: 2 })
}

const join = (id: string) => connectPhone(id, 'join')

async function hello(d: Awaited<ReturnType<typeof connectDaemon>>, p: Sock) {
  const input: JoinHello = { v: 1, type: 'hello', computerId: d.ident.id,
    nonce: b64uEncode(new Uint8Array(16)), phonePub: b64uEncode(x25519KeyPair().pub) }
  send(p, input)
  const { join_in } = await d.next()
  expect(join_in).toEqual({ flow: expect.stringMatching(/^[\w-]{22}$/), frame: input })
  const output = signPhoneJoinHello(d.ident.seed, input, b64uEncode(x25519KeyPair().pub), 1800000000)
  send(d, { join_out: { flow: join_in.flow, frame: output } })
  expect(await p.next()).toEqual(output)
  return join_in.flow as string
}

describe('account join relay', () => {
  it('validates the upgrade endpoint, offline room and unsupported daemon', async () => {
    const id = newIdentity().id
    expect((await SELF.fetch('https://relay.test/v2/join?id=wrong', { headers: { upgrade: 'websocket' } })).status).toBe(400)
    expect((await SELF.fetch('https://relay.test/v2/join?id=' + id)).status).toBe(426)
    const offline = await join(id)
    expect(await offline.next()).toEqual({ error: 'daemon_offline' })
    await offline.closed
    expect(await runInDurableObject(stubFor(id), async (_room, state) => (await state.storage.list({ prefix: 'join:' })).size)).toBe(0)
    const d = await connectDaemon()
    const disabled = await join(d.ident.id)
    expect(await disabled.next()).toEqual({ error: 'join_unsupported' })
    await disabled.closed
    expect(await runInDurableObject(stubFor(d.ident.id), async (_room, state) => (await state.storage.list({ prefix: 'join:' })).size)).toBe(0)
  })

  it('routes opaque join frames after hibernation, isolates normal streams and drops old generations', async () => {
    const d = await connectDaemon()
    await capable(d)
    const p = await join(d.ident.id)
    const flow = await hello(d, p)
    const stub = stubFor(d.ident.id)
    await runInDurableObject<Room, void>(stub, room => room.forgetMemory())
    send(p, sealed)
    expect(await d.next()).toEqual({ join_in: { flow, frame: sealed } })
    const ordinary = await connectPhone(d.ident.id)
    send(ordinary, { hs: 'existing' })
    const normal = await d.next()
    send(d, { stream: flow, frame: { bad: true } })
    send(d, { join_out: { flow, frame: sealed } })
    send(d, { stream: normal.stream, frame: { hs: 'reply' } })
    expect(await p.next()).toEqual(sealed)
    expect(await ordinary.next()).toEqual({ hs: 'reply' })
    const persisted = await runInDurableObject<Room, string>(stub, async (_room, state) => JSON.stringify({
      attachments: state.getWebSockets('join').map(ws => ws.deserializeAttachment()),
      storage: [...(await state.storage.list()).entries()],
    }))
    expect(persisted.includes(sealed.ct)).toBe(false)
    expect(persisted.includes('phonePub')).toBe(false)

    const replacement = await connectDaemon(d.ident)
    expect(await p.next()).toEqual({ error: 'daemon_offline' })
    await p.closed
    const unsupported = await join(d.ident.id)
    expect(await unsupported.next()).toEqual({ error: 'join_unsupported' })
    await capable(replacement)
    const resumed = await join(d.ident.id)
    const newFlow = await hello(replacement, resumed)
    expect(newFlow).not.toBe(flow)
    send(replacement, { join_close: { flow } })
    send(resumed, sealed)
    expect(await replacement.next()).toEqual({ join_in: { flow: newFlow, frame: sealed } })
    resumed.ws.close(1000)
    expect(await replacement.next()).toEqual({ join_close: { flow: newFlow } })
  })

  it('keeps the legacy heartbeat outside the join leg', async () => {
    const d = await connectDaemon()
    await capable(d)
    const p = await join(d.ident.id)
    d.ws.send('{"ping":1}')
    expect(await d.next()).toEqual({ pong: 1 })
    p.ws.send('{"ping":1}')
    expect(await p.closed).toBe(1000)
    expect(p.msgs).toEqual([])
    expect(await d.next()).toHaveProperty('join_close')
  })

  it('has an independent stream, frame, and burst budget', async () => {
    const d = await connectDaemon()
    await capable(d)
    const phones = await Promise.all(Array.from({ length: 4 }, () => join(d.ident.id)))
    const extra = await join(d.ident.id)
    expect(await extra.next()).toEqual({ error: 'too_many_streams' })
    expect(await runInDurableObject(stubFor(d.ident.id), async (_room, state) =>
      (await state.storage.get<unknown[]>('join:opens'))?.length)).toBe(4)
    const [oversized, fast] = phones
    oversized!.ws.send(' '.repeat(8193))
    expect(await oversized!.next()).toEqual({ error: 'frame_too_large' })
    expect(await d.next()).toHaveProperty('join_close')
    const flow = await hello(d, fast!)
    for (let i = 0; i < 16; i++) send(fast!, { ...sealed, seq: i + 1 })
    expect(await fast!.next()).toEqual({ error: 'rate_limited' })
    expect((await fast!.closed)).toBe(1008)
    // The hello and hello_ok have already used two of the shared eight frames.
    expect(d.msgs.filter((value: any) => value.join_in?.flow === flow)).toHaveLength(6)
  })

  it('enforces a rolling 30-opens room budget even if memory disappears', async () => {
    const d = await connectDaemon()
    await capable(d)
    const first = await join(d.ident.id)
    const flow = await hello(d, first)
    first.ws.close(1000)
    expect(await d.next()).toEqual({ join_close: { flow } })
    await runInDurableObject<Room, void>(stubFor(d.ident.id), async (room, state) => {
      room.forgetMemory()
      const opens = (await state.storage.get<unknown[]>('join:opens'))!
      expect(opens).toHaveLength(1)
      await state.storage.put('join:opens', Array.from({ length: 30 }, () => opens[0]!))
    })
    const limited = await join(d.ident.id)
    expect(await limited.next()).toEqual({ error: 'rate_limited' })
  })

  it('caps one source at six opens and still lets a different source open a stream', async () => {
    const d = await connectDaemon()
    await capable(d)
    const stub = stubFor(d.ident.id)
    const ip = '192.0.2.1'
    // Use the room directly for the six accepted opens: the generic Worker
    // limiter in this fixture is three per ten seconds.
    for (let i = 0; i < 6; i++) {
      const opened = await stub.fetch('https://room/join', { headers: {
        upgrade: 'websocket', 'x-relay-role': 'join', 'cf-connecting-ip': ip,
      } })
      expect(opened.status).toBe(101)
      opened.webSocket!.accept()
      opened.webSocket!.close(1000)
      expect(await d.next()).toHaveProperty('join_close')
    }
    const limited = await connectPhone(d.ident.id, 'join', ip)
    expect(await runInDurableObject(stub, (_room, state) => state.getWebSockets('join').length)).toBe(0)
    expect(await limited.next()).toEqual({ error: 'rate_limited' })
    const other = await connectPhone(d.ident.id, 'join', '192.0.2.2')
    await hello(d, other)
  })

  it('deletes expired open records on the scheduled alarm without another join', async () => {
    const d = await connectDaemon()
    await capable(d)
    const p = await join(d.ident.id)
    p.ws.close(1000)
    expect(await d.next()).toHaveProperty('join_close')
    const stub = stubFor(d.ident.id)
    expect(await runDurableObjectAlarm(stub)).toBe(true)
    await runInDurableObject<Room, void>(stub, async (_room, state) => {
      const opens = (await state.storage.get<Array<number | { at: number; source: string }>>('join:opens'))!
      expect(opens).toHaveLength(1)
      const open = opens[0]!
      const openedAt = typeof open === 'number' ? open : open.at
      expect(await state.storage.getAlarm()).toBe(openedAt + 60_000)
      const expired = Date.now() - 60_000
      await state.storage.put('join:opens', [typeof open === 'number' ? expired : { ...open, at: expired }])
    })
    expect(await runDurableObjectAlarm(stub)).toBe(true)
    expect(await runInDurableObject(stub, async (_room, state) => (await state.storage.list({ prefix: 'join:' })).size)).toBe(0)
  })

  it('closes expired openings, handshakes, idle and maximum-lifetime streams via the room alarm', async () => {
    const d = await connectDaemon()
    await capable(d)
    const stub = stubFor(d.ident.id)
    const first = await join(d.ident.id)
    const handshake = await join(d.ident.id)
    await hello(d, handshake)
    const idle = await join(d.ident.id)
    await hello(d, idle)
    send(idle, sealed)
    await d.next()
    const old = await join(d.ident.id)
    await hello(d, old)
    send(old, sealed)
    await d.next()
    await runInDurableObject<Room, void>(stub, async (room, state) => {
      const sockets = state.getWebSockets('join')
      const at = Date.now()
      expect(sockets).toHaveLength(4)
      for (const [i, socket] of sockets.entries()) {
        const a = socket.deserializeAttachment() as Extract<Att, { role: 'join' }>
        expect(a.phaseAt - a.openedAt).toBeGreaterThanOrEqual([5000, 15000, 660000, 660000][i]!)
        if (i < 2) a.phaseAt = at
        if (i === 2) a.idleAt = at - 45000
        if (i === 3) a.openedAt = at - 660000
        socket.serializeAttachment(a)
      }
      await room.alarm()
    })
    for (const socket of [first, handshake, idle, old]) expect(await socket.closed).toBe(1000)
  })
})
