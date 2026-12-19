import { phoneJoinDeviceId, phoneJoinRequestHash, relayIdFromPub, relayKeyPair, type JoinHello, type PhoneJoinReply, type PhoneJoinRequest } from '@wechat-cc/protocol'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { memSecureStore } from '../push/mem-secure-store'
import type { JoinAuthentication } from './join-auth'
import { PhoneJoinClient } from './join-client'
import { JOIN_FIXTURE_COMPUTER, joinFixtureSocket } from './join-fixture'
import { JOIN_KEY, makeJoinStorage } from './join-storage'

const NOW = 1_800_000_000_000
const expiresAt = NOW / 1000 + 600
const computer = { computerId: JOIN_FIXTURE_COMPUTER, name: 'Home Mac', phoneName: 'iPhone' }
const deviceToken = 'd' + 'c'.repeat(48)
const deviceId = phoneJoinDeviceId(deviceToken)
const origin = 'https://account.example.test'
const relayOrigin = 'wss://relay.example.test'
const accountId = 'u_test'
const granted = 'some.access.token'

type Peer = ReturnType<typeof joinFixtureSocket>
type Message = { request: PhoneJoinRequest; reply(message: PhoneJoinReply): void; hello: JoinHello }
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms)
const deferred = <T>() => {
  let finish!: (value: T) => void
  const promise = new Promise<T>(resolve => { finish = resolve })
  return { promise, finish }
}

function pending(message: Message) {
  if (!('requestId' in message.request)) throw new Error('fixture_expected_request')
  message.reply({ type: 'status', state: 'pending', requestId: message.request.requestId, checkCode: 'PAB2CD', expiresAt })
}
function offer(message: Message) {
  if (message.request.type !== 'begin') throw new Error('fixture_expected_begin')
  const { requestId, phoneName } = message.request
  return { type: 'offer' as const, requestId, expiresAt, deviceToken, deviceId,
    requestHash: phoneJoinRequestHash({ ...message.hello, accountId, requestId, phoneName }) }
}

function fixture(options?: { helloReply?: Parameters<typeof joinFixtureSocket>[0]['helloReply']; seed?: Uint8Array }) {
  const { ss, m } = memSecureStore()
  const storage = makeJoinStorage(ss, { keychainAccessible: 'private' })
  const authenticate = vi.fn(async (): Promise<JoinAuthentication> => 'accepted')
  const commit = vi.fn(async () => {})
  const accessToken = vi.fn(async () => granted)
  const controller = new AbortController()
  const account = { accountId, origin, signal: controller.signal, accessToken }
  const peers: Peer[] = []
  const messages: Message[] = []
  const open = vi.fn((url: string) => {
    expect(url).toBe(relayOrigin + '/v2/join?id=' + computer.computerId)
    const peer = joinFixtureSocket({ ...options, onRequest: (request, reply, hello) => { messages.push({ request, reply, hello }) } })
    peers.push(peer)
    return peer.socket
  })
  const make = () => {
    const client = new PhoneJoinClient({ relayOrigin, open, storage, authenticate })
    client.bind(account, commit)
    return client
  }
  const client = make()
  const start = async () => {
    await client.setForeground(true)
    await client.enter(computer)
    await tick()
    return messages[0]!
  }
  return { client, make, start, authenticate, accessToken, commit, controller, account, ss, m, storage, peers, messages }
}

beforeEach(() => vi.useFakeTimers({ now: NOW }))
afterEach(() => vi.useRealTimers())

describe('App phone join', () => {
  it.each([
    ['signature', { helloReply: reply => ({ ...reply, sig: reply.sig.replace(/^./, reply.sig[0] === 'B' ? 'A' : 'B') }) }],
    ['nonce', { helloReply: reply => ({ ...reply, nonce: 'A'.repeat(22) }) }],
    ['timestamp', { helloReply: reply => ({ ...reply, ts: reply.ts - 61 }) }],
    ['computer', { seed: new Uint8Array(32).fill(8) }],
  ] satisfies [string, Parameters<typeof fixture>[0]][])('never obtains or sends the bearer before verifying the %s', async (_, options) => {
    const f = fixture(options)
    await f.start()
    expect(f.accessToken).not.toHaveBeenCalled()
    expect(f.messages).toEqual([])
    expect(f.client.getSnapshot()).toMatchObject({ phase: 'error', problem: 'identity' })
  })

  it('writes the private resume record before begin and shows only the authenticated pending code', async () => {
    const f = fixture()
    const write = deferred<void>()
    f.ss.setItemAsync.mockImplementationOnce(async (key, raw) => { await write.promise; f.m.set('app/' + key, raw) })
    const start = f.start()
    await tick()
    expect(f.peers).toHaveLength(0)
    write.finish()
    const begin = await start
    expect(begin.request).toEqual({ type: 'begin', requestId: expect.any(String), phoneName: 'iPhone', accessToken: granted })
    expect(f.ss.setItemAsync.mock.calls[0]?.[2]).toEqual({ keychainAccessible: 'private' })
    expect(await f.storage.load()).toMatchObject({ attempt: {
      requestId: (begin.request as { requestId: string }).requestId, privateKey: expect.any(String),
      requestHash: expect.any(String), expiresAt, relayUrl: relayOrigin + '/v2/phone?id=' + computer.computerId,
    } })
    expect(f.client.getSnapshot()).toMatchObject({ phase: 'opening' })
    pending(begin)
    await tick()
    expect(f.client.getSnapshot()).toMatchObject({ phase: 'pending', code: 'PAB2CD', expiresAt })
  })

  it('withholds received until the offer is durably written and never acknowledges a failed write', async () => {
    const f = fixture()
    const begin = await f.start()
    const write = deferred<void>()
    f.ss.setItemAsync.mockImplementationOnce(async () => { await write.promise; throw new Error('storage unavailable') })
    begin.reply(offer(begin))
    await tick()
    expect(f.client.getSnapshot()).toMatchObject({ phase: 'saving' })
    expect(f.messages.map(m => m.request.type)).toEqual(['begin'])
    write.finish()
    await tick()
    expect(f.messages.map(m => m.request.type)).toEqual(['begin'])
    expect(f.client.getSnapshot()).toMatchObject({ phase: 'error', problem: 'storage' })
    expect(f.commit).not.toHaveBeenCalled()
  })

  it('withholds received when the offer write succeeds but readback differs', async () => {
    const f = fixture()
    const begin = await f.start()
    const before = f.m.get('app/' + JOIN_KEY)!
    f.ss.getItemAsync.mockResolvedValueOnce(before)
    begin.reply(offer(begin))
    await tick()
    expect((await f.storage.load()).pending).toHaveLength(1)
    expect(f.messages.map(m => m.request.type)).toEqual(['begin'])
    expect(f.client.getSnapshot()).toMatchObject({ phase: 'error', problem: 'storage' })
  })

  it('retries deadline cleanup from disk after offer readback and the first cleanup read fail', async () => {
    const f = fixture()
    const begin = await f.start()
    f.ss.getItemAsync.mockRejectedValueOnce(new Error('offer readback unavailable'))
    begin.reply(offer(begin))
    await tick()
    expect((await f.storage.load()).attempt).toBeDefined()
    f.client.setForeground(false)
    f.ss.getItemAsync.mockRejectedValueOnce(new Error('locked at expiry'))
    await tick(600_000)
    expect((await f.storage.load()).attempt).toBeDefined()
    f.ss.setItemAsync.mockRejectedValueOnce(new Error('locked on cleanup write'))
    await tick(1000)
    expect((await f.storage.load()).attempt).toBeDefined()
    await tick(2000)
    const saved = await f.storage.load()
    expect(saved.attempt === undefined).toBe(true)
    expect(saved.pending.map(p => p.deviceId)).toEqual([deviceId])
  })

  it('removes an expired key on account restoration without opening the join screen', async () => {
    const f = fixture()
    const begin = await f.start()
    begin.reply(offer(begin))
    await tick()
    f.client.setForeground(false)
    // Move wall time without running the old process's deadline timer.
    vi.setSystemTime(NOW + 600_000)
    const reopened = f.make()
    await reopened.recover(f.account)
    const saved = await f.storage.load()
    expect(saved.attempt === undefined).toBe(true)
    expect(saved.pending.map(p => p.deviceId)).toEqual([deviceId])
    expect(f.peers).toHaveLength(1)
    expect(f.authenticate).not.toHaveBeenCalled()
  })

  it('requires ordinary authentication before adding the device to the formal list', async () => {
    const f = fixture()
    const begin = await f.start()
    const expected = offer(begin)
    begin.reply(expected)
    await tick()
    expect(f.messages[1]?.request).toMatchObject({ type: 'received', deviceId })
    expect(await f.storage.load()).toMatchObject({ pending: [{ deviceId, deviceToken }] })
    expect(f.authenticate).not.toHaveBeenCalled()
    const result = deferred<JoinAuthentication>()
    f.authenticate.mockReturnValueOnce(result.promise)
    begin.reply({ type: 'status', requestId: expected.requestId, state: 'paired' })
    await tick()
    expect(f.authenticate).toHaveBeenCalledOnce()
    expect(f.commit).not.toHaveBeenCalled()
    expect(f.client.getSnapshot().phase).toBe('saving')
    result.finish('accepted')
    await tick()
    expect(f.commit).toHaveBeenCalledOnce()
    expect(f.client.getSnapshot().phase).toBe('connected')
    expect(await f.storage.load()).toEqual({ pending: [] })
  })

  it('保存后切后台不丢批准', async () => {
    const f = fixture()
    const begin = await f.start()
    const issued = offer(begin)
    begin.reply(issued)
    await tick()
    const cleanup = deferred<void>()
    f.ss.deleteItemAsync.mockImplementationOnce(async key => {
      await cleanup.promise
      f.m.delete('app/' + key)
    })
    begin.reply({ type: 'status', requestId: issued.requestId, state: 'paired' })
    await tick()
    expect(f.commit).toHaveBeenCalledOnce()
    expect(f.ss.deleteItemAsync).toHaveBeenCalledOnce()
    f.client.setForeground(false)
    cleanup.finish()
    await tick()
    await f.client.setForeground(true)
    expect(await f.storage.load()).toEqual({ pending: [] })
    expect(f.client.getSnapshot()).toMatchObject({ phase: 'connected', computerId: computer.computerId })
    expect(f.commit).toHaveBeenCalledOnce()
  })

  it('A 离线改选 B 只向 B 申请', async () => {
    const f = fixture()
    const seed = new Uint8Array(32).fill(8)
    const a = { ...computer, computerId: relayIdFromPub(relayKeyPair(seed).pub), name: 'A' }
    const b = { ...computer, name: 'B' }
    let offline = true
    const recipients: string[] = []
    const client = new PhoneJoinClient({
      relayOrigin, storage: f.storage, authenticate: f.authenticate,
      open(url) {
        const isA = url === relayOrigin + '/v2/join?id=' + a.computerId
        return joinFixtureSocket({
          seed: isA ? seed : undefined,
          helloReply: reply => isA && offline ? { error: 'daemon_offline' } : reply,
          onRequest(request, reply) {
            if (request.type === 'resume') reply({ type: 'status', requestId: request.requestId, state: 'failed', error: 'not_found' })
            if (request.type === 'begin') recipients.push(isA ? 'A' : 'B')
          },
        }).socket
      },
    })
    client.bind(f.account, f.commit)
    await client.enter(a, true)
    await tick()
    expect(client.getSnapshot()).toMatchObject({ phase: 'error', problem: 'offline' })
    client.setForeground(false)
    offline = false
    await client.enter(b, true)
    await tick()
    expect(recipients).toEqual(['B'])
    expect((await f.storage.load()).attempt?.computerId).toBe(b.computerId)
    expect(client.getSnapshot()).toMatchObject({ computerId: b.computerId, label: 'B' })
  })

  it('resumes after loss before the first status and reuses begin only after authenticated not_found', async () => {
    const f = fixture()
    const begin = await f.start()
    f.peers[0]!.disconnect()
    await tick(1000)
    const resume = f.messages[1]!
    expect(resume.request).toMatchObject({ type: 'resume', requestId: offer(begin).requestId, requestHash: offer(begin).requestHash })
    expect(resume.hello.phonePub).toBe(begin.hello.phonePub)
    expect(resume.hello.nonce).not.toBe(begin.hello.nonce)
    resume.reply({ type: 'status', requestId: offer(begin).requestId, state: 'failed', error: 'not_found' })
    await tick()
    expect(f.messages[2]?.request).toEqual(begin.request)
  })

  it('keeps the original deadline across foreground resume, sends encrypted ping, and expires at that deadline', async () => {
    const f = fixture()
    const begin = await f.start()
    pending(begin)
    await tick(20_000)
    expect(f.messages[1]?.request).toEqual({ type: 'ping' })
    begin.reply({ type: 'pong' })
    f.client.setForeground(false)
    await tick(10_000)
    await f.client.setForeground(true)
    await tick()
    const resumed = f.messages[2]!
    pending(resumed)
    await tick()
    expect(f.client.getSnapshot()).toMatchObject({ phase: 'pending', expiresAt })
    resumed.reply({ type: 'status', state: 'pending', requestId: offer(begin).requestId, checkCode: 'PAB2CD', expiresAt: expiresAt + 30 })
    await tick()
    expect(f.client.getSnapshot()).toMatchObject({ phase: 'error', problem: 'identity' })
    expect((await f.storage.load()).attempt?.expiresAt).toBe(expiresAt)
    await tick(570_000)
    expect(f.client.getSnapshot()).toMatchObject({ phase: 'error', problem: 'expired' })
    expect((await f.storage.load()).attempt).toBeUndefined()
  })

  it('restores after process restart, including when activation won and the paired status was lost', async () => {
    const f = fixture()
    const begin = await f.start()
    const issued = offer(begin)
    begin.reply(issued)
    await tick()
    f.client.setForeground(false)
    const reopened = f.make()
    await reopened.setForeground(true)
    await reopened.enter()
    await tick()
    const resume = f.messages[2]!
    expect(resume.request).toEqual({ type: 'resume', requestId: issued.requestId, requestHash: issued.requestHash })
    resume.reply({ type: 'status', state: 'paired', requestId: issued.requestId })
    await tick()
    expect(reopened.getSnapshot().phase).toBe('connected')
    expect(f.commit).toHaveBeenCalledOnce()
  })

  it('ignores old socket and account-generation replies, clears the private key on logout and retains the pending device', async () => {
    const f = fixture()
    const begin = await f.start()
    const issued = offer(begin)
    pending(begin)
    await tick()
    f.client.setForeground(false)
    await f.client.setForeground(true)
    await tick()
    begin.reply(issued)
    await tick()
    expect(f.messages.map(m => m.request.type)).toEqual(['begin', 'resume'])
    f.messages[1]!.reply(issued)
    await tick()
    const result = deferred<JoinAuthentication>()
    f.authenticate.mockReturnValueOnce(result.promise)
    f.messages[1]!.reply({ type: 'status', state: 'paired', requestId: issued.requestId })
    await tick()
    f.controller.abort()
    result.finish('accepted')
    await tick()
    expect(f.commit).not.toHaveBeenCalled()
    expect(f.client.getSnapshot().phase).toBe('idle')
    expect(await f.storage.load()).toMatchObject({ pending: [{ deviceId }] })
    expect((await f.storage.load()).attempt).toBeUndefined()
  })

  it('keeps an unknown activation through expiry and forgets it only after explicit ordinary rejection', async () => {
    const f = fixture()
    const begin = await f.start()
    begin.reply(offer(begin))
    await tick()
    f.client.setForeground(false)
    await tick(600_000)
    expect(await f.storage.load()).toMatchObject({ pending: [{ deviceId }] })
    expect((await f.storage.load()).attempt).toBeUndefined()
    f.authenticate.mockResolvedValueOnce('unknown').mockResolvedValueOnce('rejected')
    await f.client.setForeground(true)
    await f.client.enter(computer)
    expect(f.client.getSnapshot()).toMatchObject({ phase: 'error', problem: 'offline' })
    expect((await f.storage.load()).pending).toHaveLength(1)
    await f.client.enter(computer)
    expect((await f.storage.load()).pending).toEqual([])
    expect(f.commit).not.toHaveBeenCalled()
  })

  it('电脑激活前重启后可重新申请', async () => {
    const f = fixture()
    const begin = await f.start()
    const issued = offer(begin)
    begin.reply(issued)
    await tick()
    expect(f.messages.at(-1)?.request.type).toBe('received')
    f.peers[0]!.disconnect()
    await tick(1000)
    const resume = f.messages.at(-1)!
    expect(resume.request.type).toBe('resume')
    // 重启后只剩重放记录。普通隧道的明文 auth_failed 不能证明旧令牌未激活。
    f.authenticate.mockResolvedValue('unknown')
    resume.reply({ type: 'status', state: 'failed', error: 'request_gone', requestId: issued.requestId })
    await tick()
    expect(f.commit).not.toHaveBeenCalled()
    expect((await f.storage.load()).pending).toMatchObject([{ deviceToken }])

    await f.client.enter(computer)
    await tick()
    const fresh = f.messages.at(-1)!
    expect(fresh.request.type).toBe('begin')
    const nextToken = 'd' + 'e'.repeat(48)
    const next = { ...offer(fresh), deviceToken: nextToken, deviceId: phoneJoinDeviceId(nextToken) }
    expect(next.requestId).not.toBe(issued.requestId)
    expect((await f.storage.load()).pending).toMatchObject([{ deviceToken }])
    pending(fresh)
    await tick()
    fresh.reply(next)
    await tick()
    expect(f.messages.at(-1)?.request).toMatchObject({ type: 'received', deviceId: next.deviceId })
    expect((await f.storage.load()).pending).toMatchObject([{ deviceToken: nextToken }])
    f.authenticate.mockResolvedValue('accepted')
    fresh.reply({ type: 'status', state: 'paired', requestId: next.requestId })
    await tick()
    expect(f.commit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ deviceToken: nextToken }), expect.any(Function))
    expect(await f.storage.load()).toEqual({ pending: [] })
  })

  it('无参重试提示重选', async () => {
    const f = fixture()
    const begin = await f.start()
    begin.reply(offer(begin))
    await tick()
    f.client.setForeground(false)
    await tick(600_000)
    f.authenticate.mockResolvedValue('unknown')
    const resumed = f.make()
    await resumed.enter(undefined, true)
    await resumed.enter()
    expect(resumed.getSnapshot()).toMatchObject({ phase: 'error', problem: 'gone' })
    expect(f.peers).toHaveLength(1)
    await resumed.enter(computer)
    await tick()
    expect(f.messages.at(-1)?.request.type).toBe('begin')
  })

  it('激活后只重试认证', async () => {
    const f = fixture()
    const begin = await f.start()
    const issued = offer(begin)
    begin.reply(issued)
    await tick()
    f.authenticate.mockResolvedValue('unknown')
    begin.reply({ type: 'status', state: 'paired', requestId: issued.requestId })
    await tick()
    const resumed = f.make()
    await resumed.enter(computer, true)
    await resumed.enter(computer)
    await tick()
    expect(f.peers).toHaveLength(1)
    f.authenticate.mockResolvedValue('accepted')
    await resumed.enter(computer)
    expect(resumed.getSnapshot().phase).toBe('connected')
  })

  it('checks ordinary authentication when cancel loses to activation', async () => {
    const f = fixture()
    const begin = await f.start()
    const issued = offer(begin)
    begin.reply(issued)
    await tick()
    await f.client.cancel()
    expect(f.messages.at(-1)?.request.type).toBe('cancel')
    begin.reply({ type: 'status', state: 'paired', requestId: issued.requestId })
    await tick()
    expect(f.commit).toHaveBeenCalledOnce()
    expect(f.client.getSnapshot().phase).toBe('connected')
  })

  it('blocks received when cancel races the credential write and resumes after the cancel stream drops', async () => {
    const f = fixture()
    const begin = await f.start()
    const issued = offer(begin)
    const write = deferred<void>()
    const setItem = f.ss.setItemAsync.getMockImplementation()!
    f.ss.setItemAsync.mockImplementationOnce(async (...args) => { await write.promise; await setItem(...args) })
    begin.reply(issued)
    await tick()
    const cancelling = f.client.cancel()
    write.finish()
    await cancelling
    expect(f.messages.map(m => m.request.type)).toEqual(['begin', 'cancel'])
    f.peers[0]!.disconnect()
    await tick()
    expect(f.client.getSnapshot()).toMatchObject({ phase: 'error', problem: 'offline' })
    expect((await f.storage.load()).attempt?.cancelled).toBe(true)
    await tick(1000)
    const resume = f.messages[2]!
    expect(resume.request).toEqual({ type: 'resume', requestId: issued.requestId, requestHash: issued.requestHash })
    resume.reply(issued)
    await tick()
    expect(f.messages.at(-1)?.request.type).toBe('cancel')
    resume.reply({ type: 'status', requestId: issued.requestId, state: 'cancelled' })
    f.authenticate.mockResolvedValueOnce('unknown')
    await tick()
    expect((await f.storage.load()).attempt).toBeUndefined()
    expect((await f.storage.load()).pending.map(p => p.deviceId)).toEqual([deviceId])
  })

  it('blocks begin when cancel arrives during bearer refresh', async () => {
    const f = fixture()
    const token = deferred<string>()
    f.accessToken.mockReturnValueOnce(token.promise)
    await f.start()
    expect(f.accessToken).toHaveBeenCalledOnce()
    await f.client.cancel()
    expect((await f.storage.load()).attempt?.cancelled).toBe(true)
    token.finish(granted)
    await tick()
    expect(f.messages.map(m => m.request.type)).toEqual(['resume'])
    f.peers[0]!.disconnect()
    await tick()
    f.client.setForeground(false)
    await tick(600_000)
    expect(f.client.getSnapshot()).toMatchObject({ phase: 'error', problem: 'expired' })
    expect((await f.storage.load()).attempt).toBeUndefined()
  })

  it('treats request_gone as terminal and clears the key instead of resending begin', async () => {
    const f = fixture()
    const begin = await f.start()
    f.peers[0]!.disconnect()
    await tick(1000)
    f.messages[1]!.reply({ type: 'status', state: 'failed', error: 'request_gone', requestId: offer(begin).requestId })
    await tick()
    expect(f.messages.map(m => m.request.type)).toEqual(['begin', 'resume'])
    expect(f.client.getSnapshot()).toMatchObject({ phase: 'error', problem: 'gone' })
    expect(f.m.has('app/' + JOIN_KEY)).toBe(false)
  })
})

describe('join rejection edges', () => {
  it('ignores a refresh that resolves after its join stream has closed', async () => {
    const f = fixture()
    const token = deferred<string>()
    f.accessToken.mockReturnValueOnce(token.promise)
    await f.start()
    expect(f.accessToken).toHaveBeenCalledOnce()
    f.peers[0]!.disconnect()
    token.finish(granted)
    await tick()
    expect(f.messages).toEqual([])
  })

  it('rejects a signed-channel offer whose device id does not match the token', async () => {
    const f = fixture()
    const begin = await f.start()
    begin.reply({ ...offer(begin), deviceId: '00000000' })
    await tick()
    expect(f.client.getSnapshot()).toMatchObject({ phase: 'error', problem: 'identity' })
    expect(f.messages.map(m => m.request.type)).toEqual(['begin'])
    expect((await f.storage.load()).pending).toHaveLength(0)
  })
})
