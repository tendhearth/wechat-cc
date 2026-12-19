import {
  b64uEncode, JOIN_LIFETIME_SECONDS, makePhoneJoinChannel, normalizePhoneJoinName,
  phoneJoinRequestHash, PhoneJoinRequest, workbenchErrorHttp, x25519KeyPair, type JoinHello, type PhoneJoinReply,
  type PendingPhoneJoin, type PhoneJoinStatus, type PhoneJoinToDaemon,
} from '@wechat-cc/protocol'
import type { Db } from '../../lib/db'
import type { PhoneJoinApprovals, PhoneJoinDecision } from '../../lib/phone-join-approval'
import type { JoinedAccount, JoinedBinding } from '../../ports/joined-account'
import type { DeviceCredentials } from './device-store'
import type { RelayIdentity } from './relay-identity'
import { makePhoneJoinTokenVerifier, PhoneJoinTokenError, type PhoneJoinFetch } from './phone-join-jwks'

export type { PendingPhoneJoin } from '@wechat-cc/protocol'
export type { PhoneJoinApprovals, PhoneJoinDecision } from '../../lib/phone-join-approval'

const CHECK_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'

function randomCheckCode(): string {
  let code = 'P'
  for (const byte of crypto.getRandomValues(new Uint8Array(5))) code += CHECK_CODE_ALPHABET[byte & 31]
  return code
}

const KEEP_SECONDS = 1200
const FLOW_SECONDS = 660
const MAX_QUEUE = 8
const MAX_WRONG_CODES = 5
const unauthorizedCode = workbenchErrorHttp('phone_join_unauthorized', 'phoneJoin').error
const expiredCode = workbenchErrorHttp('phone_join_expired', 'phoneJoin').error

type RequestState = PendingPhoneJoin & {
  binding: JoinedBinding
  phonePub: string
  requestHash: string
  wrongCodes: number
  state: PhoneJoinStatus
  error?: string
  flow?: Flow
  offer?: { id: string; token: string }
  pairedDeviceId?: string
}

type Flow = {
  id: string
  hello: JoinHello
  channel: ReturnType<typeof makePhoneJoinChannel>
  connection: RelayConnection
  chain: Promise<void>
  queued: number
  deadline: number
  openedAt: number
  request?: RequestState
}
type RelayConnection = { send(message: object): void }

export function makePhoneJoin(d: {
  db: Db
  identity: Pick<RelayIdentity, 'id' | 'signPhoneJoinHello'>
  account: JoinedAccount
  devices: Pick<DeviceCredentials, 'reserveJoin' | 'activateJoin' | 'clearPendingJoin'>
  onChange?: (addedRequestId?: string) => void
  now?: () => number
  fetch?: PhoneJoinFetch
  log?: (tag: string, line: string) => void
}) {
  const clock = d.now ?? (() => Date.now())
  const now = () => Math.floor(clock() / 1000)
  const abort = new AbortController()
  const verify = makePhoneJoinTokenVerifier({ now: clock, fetch: d.fetch, signal: abort.signal })
  const requests = new Map<string, RequestState>()
  const flows = new Map<string, Flow>()
  const cleanup = new Set<string>()
  let connection: RelayConnection | undefined
  let lastPrune = 0
  const prune = d.db.query('DELETE FROM phone_join_seen WHERE expires_at <= ?')
  const seen = d.db.query<{ request_hash: string }, [string, string]>('SELECT request_hash FROM phone_join_seen WHERE account_id = ? AND request_id = ?')
  const collision = d.db.query('SELECT 1 FROM phone_join_seen WHERE check_code = ?')
  const count = d.db.query<{ n: number }, [string, number]>('SELECT count(*) AS n FROM phone_join_seen WHERE account_id = ? AND used_at > ?')
  const insert = d.db.query(`INSERT INTO phone_join_seen(account_id, request_id, request_hash, check_code, used_at, expires_at)
    VALUES (?, ?, ?, ?, ?, ?)`)
  const admit = d.db.transaction((binding: JoinedBinding, requestId: string, hash: string, at: number) => {
    prune.run(at)
    const previous = seen.get(binding.accountId, requestId)
    if (previous) return { error: previous.request_hash === hash ? 'request_gone' : 'request_conflict' }
    if (count.get(binding.accountId, at - JOIN_LIFETIME_SECONDS)!.n >= 3) return { error: 'rate_limited' }
    let code: string
    do { code = randomCheckCode() } while (collision.get(code))
    insert.run(binding.accountId, requestId, hash, code, at, at + KEEP_SECONDS)
    return { code }
  })

  function current(request: RequestState, binding: JoinedBinding | null) {
    return request.binding.generation === binding?.generation && request.binding.accountId === binding.accountId &&
      request.binding.accountOrigin === binding.accountOrigin
  }

  function drop(flow: Flow, notify = false) {
    if (flows.get(flow.id) !== flow) return
    flows.delete(flow.id)
    if (flow.request?.flow === flow) flow.request.flow = undefined
    if (notify) flow.connection.send({ join_close: { flow: flow.id } })
  }

  function send(flow: Flow, reply: PhoneJoinReply) {
    if (flows.get(flow.id) !== flow) return
    try { flow.connection.send({ join_out: { flow: flow.id, frame: flow.channel.seal(reply) } }) }
    catch { drop(flow, true) }
  }

  function report(request: RequestState) {
    const flow = request.flow
    if (!flow) return
    const { requestId, requestHash, state, expiresAt, code, error, offer } = request
    if (state === 'approved' && offer) {
      send(flow, { type: 'offer', requestId, requestHash, deviceId: offer.id, deviceToken: offer.token, expiresAt })
    } else {
      send(flow, { type: 'status', requestId, state,
        ...(state === 'pending' ? { expiresAt, checkCode: code } : {}), ...(error ? { error } : {}) })
    }
  }

  function discard(requestId: string) {
    try {
      d.devices.clearPendingJoin(requestId)
      cleanup.delete(requestId)
    } catch {
      if (!cleanup.has(requestId)) d.log?.('PHONE_JOIN', 'device_storage_failed')
      cleanup.add(requestId)
    }
  }

  function pendingView({ requestId, computerId, phoneName, code, createdAt, expiresAt }: PendingPhoneJoin): PendingPhoneJoin {
    return { requestId, computerId, phoneName, code, createdAt, expiresAt }
  }

  function changed(addedRequestId?: string) {
    try { d.onChange?.(addedRequestId) } catch { d.log?.('PHONE_JOIN', 'approval_notification_failed') }
  }

  function finish(request: RequestState, state: PhoneJoinStatus, error?: string) {
    const wasPending = request.state === 'pending'
    if (request.offer && state !== 'paired') discard(request.requestId)
    request.offer = undefined
    request.state = state
    request.error = error
    report(request)
    if (wasPending) changed()
  }

  function sweep(binding: JoinedBinding | null) {
    const at = now()
    for (const [id, request] of requests) {
      const live = request.state === 'pending' || request.state === 'approved'
      const invalidBinding = !current(request, binding)
      if (live && (invalidBinding || request.expiresAt <= at)) {
        finish(request, invalidBinding ? 'cancelled' : 'expired', invalidBinding ? 'join_unavailable' : expiredCode)
        if (request.flow) drop(request.flow, true)
      }
      if (request.createdAt + KEEP_SECONDS <= at) requests.delete(id)
    }
    for (const flow of flows.values()) if (flow.deadline <= at) drop(flow, true)
  }

  function maintain() {
    sweep(requests.size ? d.account.joinedBinding() : null)
    for (const id of [...cleanup]) discard(id)
    const at = now()
    if (at >= lastPrune + 60) {
      prune.run(at)
      lastPrune = at
    }
  }

  function attach(flow: Flow, request: RequestState) {
    if (request.flow && request.flow !== flow) drop(request.flow, true)
    flow.deadline = flow.openedAt + FLOW_SECONDS
    flow.request = request
    request.flow = flow
  }

  function reject(flow: Flow, requestId: string, error: string) {
    send(flow, { type: 'status', requestId, state: 'failed', error })
    drop(flow, true)
  }

  async function begin(flow: Flow, message: Extract<PhoneJoinRequest, { type: 'begin' }>) {
    const { requestId, accessToken } = message
    const binding = d.account.joinedBinding()
    if (!binding) { reject(flow, requestId, 'join_unavailable'); return }
    let phoneName: string
    try { phoneName = normalizePhoneJoinName(message.phoneName) }
    catch { reject(flow, requestId, 'invalid_join_frame'); return }

    let validUntil: number | null = null
    let error = unauthorizedCode
    try { validUntil = await verify(binding.accountOrigin, binding.accountId, accessToken) }
    catch (err) { if (err instanceof PhoneJoinTokenError) error = err.code }

    await d.account.withJoinedBinding(active => {
      if (flows.get(flow.id) !== flow) return
      sweep(active)
      if (flows.get(flow.id) !== flow) return
      if (!active || active.generation !== binding.generation) { reject(flow, requestId, 'join_unavailable'); return }
      if (validUntil === null || validUntil < now()) { reject(flow, requestId, error); return }
      const { computerId, phonePub } = flow.hello
      const requestHash = phoneJoinRequestHash({ accountId: active.accountId, computerId, requestId, phonePub, phoneName })
      const previous = requests.get(requestId)
      if (previous && current(previous, active)) {
        if (previous.requestHash !== requestHash) { reject(flow, requestId, 'request_conflict'); return }
        attach(flow, previous)
        report(previous)
        return
      }
      const createdAt = now()
      let admission: ReturnType<typeof admit.immediate>
      try { admission = admit.immediate(active, requestId, requestHash, createdAt) }
      catch {
        d.log?.('PHONE_JOIN', 'replay_storage_failed')
        reject(flow, requestId, 'join_unavailable')
        return
      }
      if (admission.error !== undefined) { reject(flow, requestId, admission.error); return }
      const request: RequestState = { binding: active, requestId, requestHash, computerId, phonePub, phoneName, code: admission.code, createdAt,
        expiresAt: createdAt + JOIN_LIFETIME_SECONDS, state: 'pending', wrongCodes: 0 }
      requests.set(requestId, request)
      attach(flow, request)
      report(request)
      changed(requestId)
    })
  }

  async function process(flow: Flow, frame: unknown) {
    if (flows.get(flow.id) !== flow) return
    if (flow.deadline <= now()) { drop(flow, true); return }
    const message = PhoneJoinRequest.parse(flow.channel.open(frame))
    if (message.type === 'begin') {
      if (!flow.request || flow.request.requestId === message.requestId) await begin(flow, message)
      else drop(flow, true)
      return
    }
    if (message.type === 'ping') {
      if (flow.request) send(flow, { type: 'pong' })
      else drop(flow, true)
      return
    }
    await d.account.withJoinedBinding(binding => {
      if (flows.get(flow.id) !== flow) return
      sweep(binding)
      if (flows.get(flow.id) !== flow) return
      const { requestId, requestHash } = message
      if (!binding) { reject(flow, requestId, 'join_unavailable'); return }
      const request = requests.get(requestId)
      if (flow.request && flow.request !== request) { drop(flow, true); return }
      if (!request || !current(request, binding)) {
        const replay = seen.get(binding.accountId, requestId)
        if (message.type === 'resume' && !replay) {
          send(flow, { type: 'status', requestId, state: 'failed', error: 'not_found' })
        } else reject(flow, requestId, 'request_gone')
        return
      }
      if (request.requestHash !== requestHash || request.phonePub !== flow.hello.phonePub) {
        reject(flow, requestId, 'request_conflict')
        return
      }
      if (message.type === 'resume') {
        attach(flow, request)
        report(request)
        return
      }
      if (request.flow !== flow) { drop(flow, true); return }
      if (message.type === 'cancel' && (request.state === 'pending' || request.state === 'approved')) {
        finish(request, 'cancelled')
      } else if (message.type === 'received' && (request.state === 'approved' || request.state === 'paired')) {
        if (message.deviceId !== (request.pairedDeviceId ?? request.offer?.id)) { drop(flow, true); return }
        if (request.state === 'paired') { report(request); return }
        const at = now()
        if (request.expiresAt <= at) { finish(request, 'expired', expiredCode); return }
        try {
          const result = d.devices.activateJoin(requestId, message.deviceId, at)
          if (!result) { finish(request, 'failed', 'device_storage_failed'); return }
        } catch { finish(request, 'failed', 'device_storage_failed'); return }
        request.pairedDeviceId = message.deviceId
        finish(request, 'paired')
      } else report(request)
    })
  }

  function decide(request: RequestState | undefined, decision: 'allow' | 'deny', binding: JoinedBinding | null): PhoneJoinDecision {
    if (!binding) return { ok: false, error: 'join_unavailable' }
    if (!request || !current(request, binding)) return { ok: false, error: 'not_found' }
    if (request.state === 'expired') return { ok: false, error: 'expired' }
    if (request.state !== 'pending') return { ok: false, error: 'already_resolved', state: request.state }
    if (request.expiresAt <= now()) {
      finish(request, 'expired', expiredCode)
      return { ok: false, error: 'expired' }
    }
    if (decision === 'deny') {
      finish(request, 'denied')
      return { ok: true, state: 'denied', phoneName: request.phoneName }
    }
    request.state = 'approved'
    let error: 'device_limit' | 'device_storage_failed' = 'device_limit'
    try {
      if (cleanup.has(request.requestId)) throw new Error('device_storage_failed')
      request.offer = d.devices.reserveJoin({ requestId: request.requestId, expiresAt: request.expiresAt }, request.phoneName) ?? undefined
    } catch { error = 'device_storage_failed' }
    if (!request.offer) {
      finish(request, 'failed', error)
      changed()
      return { ok: false, error }
    }
    report(request)
    changed()
    return { ok: true, state: 'approved', phoneName: request.phoneName }
  }

  prune.run(now())
  lastPrune = now()
  const unsubscribe = d.account.onJoinedBindingChange(sweep)

  const approvals: PhoneJoinApprovals = {
    pending() {
      sweep(d.account.joinedBinding())
      const items = [...requests.values()].filter(request => request.state === 'pending')
        .map(pendingView)
      return { items }
    },
    resolve: (id, decision, authorized) => d.account.withJoinedBinding(binding => {
      if (authorized && !authorized()) return { ok: false, error: 'phone_join_device_only' }
      sweep(binding)
      return decide(requests.get(id), decision, binding)
    }),
  }

  return {
    approvals,
    maintain() {
      try { maintain() } catch { d.log?.('PHONE_JOIN', 'join_maintenance_failed') }
    },
    allowCode: (code: string, authorized: () => boolean) => d.account.withJoinedBinding(binding => {
      if (!authorized()) return { ok: false, error: 'join_unavailable' } satisfies PhoneJoinDecision
      sweep(binding)
      const match = [...requests.values()].find(request => request.code === code)
      if (!binding || match) return decide(match?.state === 'pending' ? match : undefined, 'allow', binding)
      // 微信只带码，猜一次就试到了当时所有待批请求。各自累计，正确码和重复回复都不牵连别的请求。
      let invalidated = false
      for (const request of requests.values()) {
        if (request.state !== 'pending' || ++request.wrongCodes < MAX_WRONG_CODES) continue
        finish(request, 'failed', 'too_many_attempts')
        invalidated = true
      }
      return { ok: false, error: invalidated ? 'too_many_attempts' : 'not_found' } as const
    }),
    connect(sendControl: RelayConnection['send']) {
      const local: RelayConnection = { send: sendControl }
      for (const flow of flows.values()) drop(flow)
      connection = local
      local.send({ join_cap: { v: 1 } })
      return {
        receive(message: PhoneJoinToDaemon) {
          if (connection !== local || abort.signal.aborted) return
          if ('join_close' in message) {
            const flow = flows.get(message.join_close.flow)
            if (flow) drop(flow)
            return
          }
          const { flow: id, frame } = message.join_in
          const flow = flows.get(id)
          if (frame.type === 'hello') {
            if (flow || frame.computerId !== d.identity.id || flows.size >= 4) {
              if (flow) drop(flow, true)
              else local.send({ join_close: { flow: id } })
              return
            }
            try {
              const eph = x25519KeyPair()
              const reply = d.identity.signPhoneJoinHello(frame, b64uEncode(eph.pub), now())
              const channel = makePhoneJoinChannel('daemon', eph.priv, frame, reply)
              const openedAt = now()
              flows.set(id, { id, hello: frame, channel, connection: local, chain: Promise.resolve(), queued: 0, openedAt, deadline: openedAt + 15 })
              local.send({ join_out: { flow: id, frame: reply } })
            } catch { local.send({ join_close: { flow: id } }) }
            return
          }
          if (!flow) { local.send({ join_close: { flow: id } }); return }
          if (flow.queued >= MAX_QUEUE) { drop(flow, true); return }
          flow.queued++
          flow.chain = flow.chain.then(() => process(flow, frame)).catch(() => drop(flow, true))
            .finally(() => { flow.queued-- })
        },
        close() {
          if (connection !== local) return
          connection = undefined
          for (const flow of flows.values()) drop(flow)
        },
      }
    },
    stop() {
      abort.abort()
      unsubscribe()
      sweep(null)
      for (const flow of flows.values()) drop(flow)
      connection = undefined
    },
  }
}

export type PhoneJoin = ReturnType<typeof makePhoneJoin>
