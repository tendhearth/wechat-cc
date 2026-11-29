import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import {
  b64uEncode, makePhoneJoinChannel, phoneJoinCheckCode, phoneJoinRequestHash, PhoneJoinReply, verifyPhoneJoinHello,
  x25519KeyPair, type JoinHello, type PhoneJoinRequest,
} from '@wechat-cc/protocol'
import { makeTokenRegistry } from '../../daemon/internal-api/token-registry'
import { openDb } from '../../lib/db'
import { FAKE_ACCOUNT_ID, FAKE_ACCOUNT_JWK, fakeAccountAccessToken } from '../../test-support/fake-account-service'
import type { JoinedAccount, JoinedBinding } from '../../ports/joined-account'
import { makeDeviceCredentials, makeDeviceStore } from './device-store'
import type { PhoneJoinFetch } from './phone-join-jwks'
import { makePhoneJoin } from './phone-join'
import { loadOrCreateRelayIdentity } from './relay-identity'

const randomId = () => b64uEncode(crypto.getRandomValues(new Uint8Array(16)))

function setup(fetch: PhoneJoinFetch = async () => Response.json({ keys: [FAKE_ACCOUNT_JWK] })) {
  const dir = mkdtempSync(join(tmpdir(), 'phone-join-'))
  const db = openDb({ path: join(dir, 'join.db') })
  const identity = loadOrCreateRelayIdentity(dir)
  const tokens = makeTokenRegistry()
  let clock = 1800000000000
  const now = () => clock
  const store = makeDeviceStore(dir, now)
  const devices = makeDeviceCredentials({ store, tokens, routeAllow: new Set() })
  const original = { accountId: FAKE_ACCOUNT_ID, accountOrigin: 'https://account.test', generation: 1 }
  let binding: JoinedBinding | null = original
  const listeners = new Set<(binding: JoinedBinding | null) => void>()
  const account: JoinedAccount = {
    joinedBinding: () => binding,
    async withJoinedBinding(commit) { return commit(binding) },
    onJoinedBindingChange(cb) { listeners.add(cb); return () => { listeners.delete(cb) } },
  }
  const create = () => makePhoneJoin({ db, identity, account, devices, fetch, now })
  let service = create()
  const outgoing: Array<{ join_out?: { flow: string; frame: unknown }; join_close?: { flow: string } }> = []
  let relay = service.connect(frame => outgoing.push(frame))
  function connect(key = x25519KeyPair(), name = '新手机', requestId = randomId()) {
    const flow = randomId()
    const hello: JoinHello = { v: 1, type: 'hello', computerId: identity.id, nonce: randomId(), phonePub: b64uEncode(key.pub) }
    relay.receive({ join_in: { flow, frame: hello } })
    const reply = outgoing.pop()?.join_out?.frame
    if (!verifyPhoneJoinHello(hello, reply, now() / 1000)) throw new Error('join handshake failed')
    const ch = makePhoneJoinChannel('phone', key.priv, hello, reply)
    const requestHash = phoneJoinRequestHash({ ...hello, requestId, phoneName: name, accountId: FAKE_ACCOUNT_ID })
    const send = (message: PhoneJoinRequest) => relay.receive({ join_in: { flow, frame: ch.seal(message) } })
    const next = async () => {
      const index = await vi.waitFor(() => {
        const index = outgoing.findIndex(frame => frame.join_out?.flow === flow)
        expect(index).toBeGreaterThanOrEqual(0)
        return index
      })
      return PhoneJoinReply.parse(ch.open(outgoing.splice(index, 1)[0]!.join_out!.frame))
    }
    return {
      key, name, requestId, requestHash, send, next,
      begin: (token = fakeAccountAccessToken(now())) => send({ type: 'begin', requestId, phoneName: name, accessToken: token }),
      resume: () => send({ type: 'resume', requestId, requestHash }),
    }
  }
  return {
    db, devices, store, tokens, connect, original, now,
    get approvals() { return service.approvals },
    allowCode: (code: string, authorized: () => boolean) => service.allowCode(code, authorized),
    advance: (seconds: number) => { clock += seconds * 1000 },
    bind(next: JoinedBinding | null) { binding = next; for (const cb of listeners) cb(binding) },
    restart() {
      service.stop()
      devices.bootRegister()
      service = create()
      relay = service.connect(frame => outgoing.push(frame))
    },
    stop() { service.stop(); db.close(); rmSync(dir, { recursive: true, force: true }) },
  }
}

it('serializes the first decision, proves possession on resume, and activates only on the matching receipt', async () => {
  const s = setup()
  try {
    const p = s.connect()
    p.begin()
    expect(await p.next()).toMatchObject({ state: 'pending', checkCode: phoneJoinCheckCode(p.requestHash) })
    expect(s.approvals.pending()).toEqual({ items: [expect.objectContaining({
      requestId: p.requestId, phoneName: p.name, code: phoneJoinCheckCode(p.requestHash),
    })] })
    expect(await s.allowCode(phoneJoinCheckCode(p.requestHash), () => false)).toMatchObject({ ok: false })
    expect(await Promise.all([s.approvals.resolve(p.requestId, 'allow'), s.approvals.resolve(p.requestId, 'deny')]))
      .toEqual([{ ok: true, state: 'approved', phoneName: p.name }, { ok: false, error: 'already_resolved', state: 'approved' }])
    expect(s.approvals.pending().items).toEqual([])
    const offer = await p.next()
    if (offer.type !== 'offer') throw new Error('offer missing')
    expect(s.devices.tokens()).toEqual([])
    expect(s.tokens.resolve(offer.deviceToken)).toBeNull()

    const forged = s.connect(undefined, p.name, p.requestId)
    forged.send({ type: 'resume', requestId: p.requestId, requestHash: p.requestHash })
    expect(await forged.next()).toMatchObject({ error: 'request_conflict' })
    const resumed = s.connect(p.key, p.name, p.requestId)
    resumed.resume()
    expect(await resumed.next()).toEqual(offer)
    for (let i = 0; i < 2; i++) {
      resumed.send({ type: 'received', requestId: p.requestId, requestHash: p.requestHash, deviceId: offer.deviceId })
      expect(await resumed.next()).toMatchObject({ state: 'paired' })
    }
    expect(s.devices.tokens()).toEqual([offer.deviceToken])
    expect(s.tokens.resolve(offer.deviceToken)).toMatchObject({ origin: 'device' })
  } finally { s.stop() }
})

it('invalidates an outstanding verifier result on a new binding, then clears approved reservations on logout', async () => {
  let release!: (value: Response) => void
  const fetch = vi.fn<PhoneJoinFetch>(async () => new Promise(resolve => { release = resolve }))
  const s = setup(fetch)
  try {
    const delayed = s.connect()
    delayed.begin()
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1))
    s.bind({ ...s.original, generation: 2 })
    release(Response.json({ keys: [FAKE_ACCOUNT_JWK] }, { headers: { 'cache-control': 'max-age=300' } }))
    expect(await delayed.next()).toMatchObject({ error: 'join_unavailable' })
    expect(s.approvals.pending().items).toEqual([])

    const next = s.connect()
    next.begin()
    expect(await next.next()).toMatchObject({ state: 'pending' })
    expect(await s.approvals.resolve(next.requestId, 'allow')).toMatchObject({ ok: true })
    const offer = await next.next()
    if (offer.type !== 'offer') throw new Error('offer missing')
    s.bind(null)
    expect(await next.next()).toMatchObject({ state: 'cancelled', error: 'join_unavailable' })
    expect(s.store.activateJoin(next.requestId, offer.deviceId, s.now() / 1000)).toBeNull()
    expect(s.devices.tokens()).toEqual([])
  } finally { s.stop() }
})

it('keeps the replay ledger and code uniqueness across restart, and clears orphaned reservations', async () => {
  const s = setup()
  try {
    const original = s.connect()
    original.begin()
    expect(await original.next()).toMatchObject({ state: 'pending' })

    const collision = s.connect()
    s.db.query('UPDATE phone_join_seen SET check_code = ? WHERE request_id = ?')
      .run(phoneJoinCheckCode(collision.requestHash), original.requestId)
    collision.begin()
    expect(await collision.next()).toMatchObject({ error: 'request_conflict' })
    const orphan = s.store.reserveJoin({ requestId: randomId(), expiresAt: s.now() / 1000 + 600 }, 'orphan')
    if (!orphan) throw new Error('reserve failed')
    expect(s.store.tokens()).toEqual([])
    s.restart()
    expect(s.store.revoke(orphan.id)).toBeNull()
    const replay = s.connect(original.key, original.name, original.requestId)
    replay.resume()
    expect(await replay.next()).toMatchObject({ error: 'request_gone' })
    const beginReplay = s.connect(original.key, original.name, original.requestId)
    beginReplay.begin()
    expect(await beginReplay.next()).toMatchObject({ error: 'request_gone' })
    s.advance(1200)
    const reusable = s.connect(original.key, original.name, original.requestId)
    reusable.begin()
    expect(await reusable.next()).toMatchObject({ state: 'pending' })
  } finally { s.stop() }
})

it('shares quota with QR pairing and settles an allocation failure once', async () => {
  const s = setup()
  try {
    for (let i = 0; i < 20; i++) expect(s.devices.pair()).not.toBeNull()
    const p = s.connect()
    p.begin()
    expect(await p.next()).toMatchObject({ state: 'pending' })
    expect(await s.approvals.resolve(p.requestId, 'allow')).toEqual({ ok: false, error: 'device_limit' })
    expect(await p.next()).toMatchObject({ state: 'failed', error: 'device_limit' })
    expect(await s.approvals.resolve(p.requestId, 'allow')).toEqual({ ok: false, error: 'already_resolved', state: 'failed' })
  } finally { s.stop() }
})
