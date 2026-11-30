import {
  b64uEncode, decodeJoinBytes, JOIN_LIFETIME_SECONDS, JOIN_MAX_FRAME_BYTES, makePhoneJoinChannel, normalizePhoneJoinName,
  phoneJoinDeviceId, phoneJoinRequestHash, PhoneJoinReply, RELAY_ID_RE, verifyPhoneJoinHello, x25519KeyPair,
  type JoinHello, type PhoneJoinRequest, type ProtocolSocket,
} from '@wechat-cc/protocol'
import type { ComputerPairing } from '../net/computer-pairings'
import { AccountError } from './client'
import type { JoinAuthentication } from './join-auth'
import type { JoinAttempt, JoinJournal, PendingJoinDevice, makeJoinStorage } from './join-storage'

export type JoinProblem = 'relogin' | 'offline' | 'unsupported' | 'limited' | 'denied' | 'expired' | 'cancelled' |
  'storage' | 'gone' | 'deviceLimit' | 'identity'
export type JoinState =
  | { phase: 'idle' }
  | { phase: 'opening' | 'saving' | 'connected'; computerId: string; label: string }
  | { phase: 'pending'; computerId: string; label: string; code: string; expiresAt: number }
  | { phase: 'error'; computerId: string; label: string; problem: JoinProblem }
export type JoinAccount = {
  accountId: string; origin: string; signal: AbortSignal
  accessToken(): Promise<string>
}
type Commit = (record: ComputerPairing, isCurrent: () => boolean) => Promise<void>
type Dependencies = {
  relayOrigin: string
  open(url: string): ProtocolSocket
  storage: ReturnType<typeof makeJoinStorage>
  authenticate(record: ComputerPairing, signal: AbortSignal): Promise<JoinAuthentication>
  now?: () => number
}

type Flow = {
  socket: ProtocolSocket
  hello: JoinHello
  channel?: ReturnType<typeof makePhoneJoinChannel>
  command: 'begin' | 'resume'
  attached?: boolean
  sent?: boolean
  closed?: boolean
  timeout?: ReturnType<typeof setTimeout>
  pong?: ReturnType<typeof setTimeout>
  ping?: ReturnType<typeof setInterval>
}
const seconds = (now: number) => Math.floor(now / 1000)
const randomId = () => b64uEncode(crypto.getRandomValues(new Uint8Array(16)))
const initial: JoinState = { phase: 'idle' }

export class PhoneJoinClient {
  private state: JoinState = initial
  private listeners = new Set<() => void>()
  private tail: Promise<unknown> = Promise.resolve()
  private journal?: JoinJournal
  private account?: JoinAccount
  private commit?: Commit
  private flow?: Flow
  private probe?: AbortController
  private deadline?: ReturnType<typeof setTimeout>
  private retry?: ReturnType<typeof setTimeout>
  private foreground = false
  private failures = 0
  private readonly now: () => number

  constructor(private readonly d: Dependencies) { this.now = d.now ?? Date.now }
  getSnapshot = () => this.state
  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private publish(state: JoinState) {
    this.state = state
    for (const listener of this.listeners) listener()
  }
  private serial(task: () => Promise<void>) {
    const account = this.account
    const next = this.tail.then(task).catch(() => {
      if (this.account !== account || account?.signal.aborted) return
      this.disconnect()
      if (account && this.state.phase !== 'idle') this.problem(this.state, 'storage')
    })
    this.tail = next
    return next
  }
  private async read() { return this.journal ??= await this.d.storage.load() }
  private async save(next: JoinJournal) {
    try { await this.d.storage.save(next) }
    catch (error) { this.journal = undefined; throw error }
    this.journal = next
  }
  private scopeMatches(value: { accountId: string; origin: string }) {
    return value.accountId === this.account?.accountId && value.origin === this.account.origin
  }
  private address(computerId: string) { return this.d.relayOrigin + '/v2/phone?id=' + computerId }
  private allowed(value: { computerId: string; relayUrl: string }) { return value.relayUrl === this.address(value.computerId) }

  bind(account: JoinAccount, commit: Commit) {
    this.commit = commit
    if (this.account?.signal === account.signal) return
    this.disconnect()
    this.account = account
    this.publish(initial)
    account.signal.addEventListener('abort', () => {
      if (this.account?.signal !== account.signal) return
      this.disconnect()
      this.clearDeadline()
      this.publish(initial)
      void this.clearAttempt(account)
    }, { once: true })
  }

  // Also handles a process that died after the account had already signed out.
  clearAttempt(owner?: Pick<JoinAccount, 'accountId' | 'origin'>) {
    return this.serial(async () => {
      const saved = await this.read()
      const attempt = saved.attempt
      if (attempt && (!owner || (owner.accountId === attempt.accountId && owner.origin === attempt.origin))) {
        await this.save({ pending: saved.pending })
      }
    })
  }

  async hasRecovery(account: JoinAccount) {
    let available = false
    await this.serial(async () => {
      const saved = await this.read().catch(() => undefined)
      if (!saved) return
      const matches = (value: { accountId: string; origin: string; computerId: string; relayUrl: string }) =>
        value.accountId === account.accountId && value.origin === account.origin && this.allowed(value)
      available = !account.signal.aborted && (
        (!!saved.attempt && matches(saved.attempt)) || saved.pending.some(matches))
    })
    return available
  }

  enter(computer?: { computerId: string; name: string; phoneName: string }, foreground = this.foreground) {
    this.foreground = foreground
    if (!foreground) this.disconnect()
    const account = this.account
    return this.serial(async () => {
      if (!account || account.signal.aborted || account !== this.account) return
      if (computer && !RELAY_ID_RE.test(computer.computerId)) return
      if (computer && !this.flow && this.state.phase !== 'pending') this.publish({ phase: 'opening', computerId: computer.computerId, label: computer.name })
      let saved = await this.read()
      if (account.signal.aborted || account !== this.account) return
      let attempt = saved.attempt
      if (attempt && (!this.scopeMatches(attempt) || !this.allowed(attempt))) {
        saved = { pending: saved.pending }
        await this.save(saved)
        attempt = undefined
      }
      if (account.signal.aborted || account !== this.account) return
      if (attempt) {
        this.armDeadline(attempt)
        if (this.state.phase !== 'pending') this.publish({ phase: 'opening', computerId: attempt.computerId, label: attempt.label })
        if (this.foreground) await this.continueAttempt(attempt)
        return
      }
      const pending = saved.pending.find(p => this.scopeMatches(p) && this.allowed(p) && (!computer || p.computerId === computer.computerId))
      if (pending) {
        this.publish({ phase: 'saving', computerId: pending.computerId, label: pending.label })
        if (this.foreground) await this.confirm(pending, 'gone')
        return
      }
      if (!computer) { this.publish(initial); return }
      const { computerId, name } = computer
      const phoneName = normalizePhoneJoinName(computer.phoneName)
      const key = x25519KeyPair()
      const requestId = randomId()
      attempt = {
        accountId: account.accountId, origin: account.origin, computerId, relayUrl: this.address(computerId), label: name.slice(0, 128),
        requestId, privateKey: b64uEncode(key.priv), phoneName,
        requestHash: phoneJoinRequestHash({ accountId: account.accountId, computerId, requestId, phonePub: b64uEncode(key.pub), phoneName }),
        expiresAt: seconds(this.now()) + JOIN_LIFETIME_SECONDS, accepted: false,
      }
      await this.save({ ...saved, attempt })
      if (account.signal.aborted || account !== this.account) return
      this.failures = 0
      this.armDeadline(attempt)
      if (this.foreground) this.open(attempt, 'begin')
    })
  }

  setForeground(foreground: boolean) {
    this.foreground = foreground
    if (!foreground) { this.disconnect(); return }
    const account = this.account
    return this.serial(async () => {
      if (!account || account.signal.aborted || this.account !== account || !this.foreground) return
      const saved = await this.read()
      if (account.signal.aborted || this.account !== account || !this.foreground) return
      if (saved.attempt && this.scopeMatches(saved.attempt) && this.allowed(saved.attempt)) await this.continueAttempt(saved.attempt)
      else if (this.state.phase === 'saving') {
        const id = this.state.computerId
        const pending = saved.pending.find(p => p.computerId === id && this.scopeMatches(p) && this.allowed(p))
        if (pending) await this.confirm(pending, 'gone')
      }
    })
  }

  cancel() {
    const account = this.account
    return this.serial(async () => {
      const saved = await this.read()
      const attempt = saved.attempt
      if (this.account !== account || account?.signal.aborted) return
      if (!attempt) {
        if (this.state.phase === 'error') this.problem(this.state, 'cancelled')
        return
      }
      if (!this.scopeMatches(attempt)) return
      await this.save({ ...saved, attempt: { ...attempt, cancelled: true } })
      if (this.account !== account || account?.signal.aborted) return
      if (this.flow?.attached) this.sendBound(this.flow, attempt, 'cancel')
      else if (!this.flow) await this.continueAttempt({ ...attempt, cancelled: true })
    })
  }

  private clearDeadline() {
    clearTimeout(this.deadline)
    this.deadline = undefined
  }
  private armDeadline(attempt: JoinAttempt) {
    this.clearDeadline()
    this.deadline = setTimeout(() => void this.serial(async () => {
      const saved = this.journal?.attempt
      if (saved?.requestId === attempt.requestId && this.scopeMatches(saved) && !this.account?.signal.aborted) {
        await this.finish(saved, saved.cancelled ? 'cancelled' : 'expired')
      }
    }), Math.max(0, attempt.expiresAt * 1000 - this.now()))
  }

  private disconnect() {
    clearTimeout(this.retry)
    this.retry = undefined
    this.probe?.abort()
    this.dropFlow()
  }
  private dropFlow() {
    const flow = this.flow
    this.flow = undefined
    if (!flow) return
    clearTimeout(flow.timeout)
    clearTimeout(flow.pong)
    clearInterval(flow.ping)
    flow.socket.close()
  }
  private active(flow: Flow) {
    return this.flow === flow && this.foreground && this.account && !this.account.signal.aborted
  }
  private problem(attempt: { computerId: string; label: string }, problem: JoinProblem) {
    this.publish({ phase: 'error', computerId: attempt.computerId, label: attempt.label, problem })
  }

  private async continueAttempt(attempt: JoinAttempt) {
    if (attempt.expiresAt * 1000 <= this.now()) return this.finish(attempt, attempt.cancelled ? 'cancelled' : 'expired')
    if (this.foreground && !this.flow && !this.retry) this.open(attempt, 'resume')
  }

  private open(attempt: JoinAttempt, command: Flow['command']) {
    const { computerId } = attempt
    const phonePub = b64uEncode(x25519KeyPair(decodeJoinBytes(attempt.privateKey, 32)).pub)
    const url = this.d.relayOrigin + '/v2/join?id=' + computerId
    let socket: ProtocolSocket
    try { socket = this.d.open(url) } catch {
      if (attempt.cancelled) void this.serial(() => this.finish(attempt, 'cancelled'))
      else this.problem(attempt, 'offline')
      return
    }
    const hello: JoinHello = { v: 1, type: 'hello', computerId, nonce: randomId(), phonePub }
    const flow: Flow = { socket, hello, command }
    this.flow = flow
    flow.timeout = setTimeout(() => void this.serial(() => this.lost(flow)), 12_000)
    socket.onOpen(() => {
      if (this.active(flow)) this.sendRaw(flow, hello)
    })
    socket.onMessage(text => void this.serial(async () => {
      if (this.active(flow)) await this.message(flow, text)
    }))
    socket.onClose(() => { flow.closed = true; void this.serial(() => this.lost(flow)) })
  }

  private sendRaw(flow: Flow, message: unknown) {
    if (!this.active(flow) || flow.closed) return
    try { flow.socket.send(JSON.stringify(message)) }
    catch { void this.serial(() => this.lost(flow)) }
  }
  private send(flow: Flow, message: PhoneJoinRequest) {
    if (this.active(flow) && !flow.closed) this.sendRaw(flow, flow.channel!.seal(message))
  }
  private sendBound(flow: Flow, { requestId, requestHash }: JoinAttempt, type: 'resume' | 'cancel') {
    this.send(flow, { type, requestId, requestHash })
  }
  private async begin(flow: Flow, attempt: JoinAttempt) {
    const account = this.account!
    try {
      const accessToken = await account.accessToken()
      if (this.active(flow) && !flow.closed && attempt.expiresAt * 1000 > this.now()) {
        flow.sent = true
        this.send(flow, { type: 'begin', requestId: attempt.requestId, phoneName: attempt.phoneName, accessToken })
      }
    } catch (error) {
      if (!this.active(flow)) return
      if (error instanceof AccountError && error.status === 429) {
        this.dropFlow()
        this.problem(attempt, 'limited')
        return
      }
      await this.finish(attempt, 'relogin')
    }
  }

  private async message(flow: Flow, text: string) {
    const account = this.account!
    const attempt = this.journal?.attempt
    if (!attempt) return
    if (attempt.expiresAt * 1000 <= this.now()) return this.finish(attempt, attempt.cancelled ? 'cancelled' : 'expired')
    let wire: unknown
    try {
      if (text.length > JOIN_MAX_FRAME_BYTES) throw new Error('join_frame_size')
      wire = JSON.parse(text)
    } catch { this.dropFlow(); this.problem(attempt, 'identity'); return }
    const transport = (wire as { error?: string } | null)?.error
    if (transport) {
      this.dropFlow()
      if (attempt.cancelled) return this.finish(attempt, 'cancelled')
      const problem = transport === 'join_unsupported' ? 'unsupported' :
        transport === 'rate_limited' || transport === 'too_many_streams' ? 'limited' : 'offline'
      if (problem === 'offline' && (attempt.accepted || flow.sent)) this.scheduleRetry(attempt)
      else this.problem(attempt, problem)
      return
    }
    if (!flow.channel) {
      try {
        if (!verifyPhoneJoinHello(flow.hello, wire, seconds(this.now()))) throw new Error('join_identity')
        flow.channel = makePhoneJoinChannel('phone', decodeJoinBytes(attempt.privateKey, 32), flow.hello, wire)
      } catch {
        this.dropFlow()
        this.problem(attempt, 'identity')
        return
      }
      if (flow.command === 'begin' && !attempt.cancelled) await this.begin(flow, attempt)
      else this.sendBound(flow, attempt, 'resume')
      return
    }

    let reply: PhoneJoinReply
    try { reply = PhoneJoinReply.parse(flow.channel.open(wire)) }
    catch { this.dropFlow(); this.problem(attempt, 'identity'); return }
    if (reply.type === 'pong') { clearTimeout(flow.pong); flow.pong = undefined; return }
    if (reply.requestId !== attempt.requestId || (reply.type === 'offer' &&
      (reply.requestHash !== attempt.requestHash || phoneJoinDeviceId(reply.deviceToken) !== reply.deviceId))) {
      this.dropFlow()
      this.problem(attempt, 'identity')
      return
    }
    if (reply.type === 'status' && reply.error === 'not_found' && flow.command === 'resume' && !flow.attached) {
      if (attempt.cancelled || attempt.accepted) return this.finish(attempt, attempt.cancelled ? 'cancelled' : 'gone')
      flow.command = 'begin'
      await this.begin(flow, attempt)
      return
    }
    if (reply.type === 'offer' || reply.state === 'pending') {
      const expiresAt = reply.expiresAt!
      if (expiresAt * 1000 <= this.now()) return this.finish(attempt, 'expired')
      if (expiresAt > seconds(this.now()) + JOIN_LIFETIME_SECONDS + 60 ||
          (attempt.accepted && expiresAt !== attempt.expiresAt)) {
        this.dropFlow()
        this.problem(attempt, 'identity')
        return
      }
      const current = attempt.accepted ? attempt : { ...attempt, expiresAt, accepted: true }
      const saved = this.journal!
      if (reply.type === 'offer' && !attempt.cancelled) {
        this.publish({ phase: 'saving', computerId: attempt.computerId, label: attempt.label })
        const { accountId, origin, computerId, relayUrl, label } = current
        const { deviceId, deviceToken } = reply
        const pending = { accountId, origin, computerId, relayUrl, label, deviceId, deviceToken }
        const previous = saved.pending.find(p => p.computerId === computerId && this.scopeMatches(p))
        if (previous && previous.deviceToken !== deviceToken) { await this.finish(attempt, 'identity'); return }
        await this.save({ attempt: current, pending: previous ? saved.pending : [...saved.pending, pending] })
      } else if (!attempt.accepted) {
        await this.save({ ...saved, attempt: current })
      }
      if (this.account !== account || account.signal.aborted) return
      this.armDeadline(current)
      if (!this.active(flow)) return
      if (current.expiresAt * 1000 <= this.now()) return this.finish(current, 'expired')
      this.keepAlive(flow)
      if (attempt.cancelled) this.sendBound(flow, attempt, 'cancel')
      else if (reply.type === 'offer') this.send(flow, { type: 'received', requestId: attempt.requestId, requestHash: attempt.requestHash, deviceId: reply.deviceId })
      else this.publish({ phase: 'pending', computerId: attempt.computerId, label: attempt.label, code: reply.checkCode!, expiresAt })
      return
    }
    const problems: Record<string, JoinProblem> = {
      unauthorized: 'relogin', rate_limited: 'limited', device_storage_failed: 'storage', device_limit: 'deviceLimit',
      request_gone: 'gone', request_conflict: 'gone', join_unavailable: 'unsupported', jwks_unavailable: 'offline',
    }
    const problem = problems[reply.error ?? ''] ??
      (reply.state === 'denied' || reply.state === 'expired' || reply.state === 'cancelled' ? reply.state : 'gone')
    await this.finish(attempt, problem, reply.state === 'paired')
  }

  private keepAlive(flow: Flow) {
    clearTimeout(flow.timeout)
    flow.attached = true
    this.failures = 0
    if (flow.ping) return
    flow.ping = setInterval(() => {
      if (!this.active(flow) || flow.pong) return
      this.send(flow, { type: 'ping' })
      flow.pong = setTimeout(() => void this.serial(() => this.lost(flow)), 10_000)
    }, 20_000)
  }

  private async lost(flow: Flow) {
    if (!this.active(flow)) return
    this.dropFlow()
    const attempt = this.journal?.attempt
    if (!attempt) return
    if (attempt.cancelled) return this.finish(attempt, 'cancelled')
    if (attempt.accepted || flow.sent) this.scheduleRetry(attempt)
    else this.problem(attempt, 'offline')
  }

  private scheduleRetry(attempt: JoinAttempt) {
    this.retry = setTimeout(() => {
      this.retry = undefined
      void this.serial(async () => {
        if (this.foreground && !this.account?.signal.aborted && this.journal?.attempt?.requestId === attempt.requestId) {
          await this.continueAttempt(attempt)
        }
      })
    }, Math.min(1000 * 2 ** this.failures++, 15_000))
  }

  private async finish(attempt: JoinAttempt, reason: JoinProblem, paired = false) {
    const account = this.account!
    this.dropFlow()
    this.clearDeadline()
    clearTimeout(this.retry)
    this.retry = undefined
    const pending = this.journal!.pending
    await this.save({ pending })
    if (this.account !== account || account.signal.aborted) return
    const device = pending.find(p => p.computerId === attempt.computerId && this.scopeMatches(p) && this.allowed(p))
    if (device && this.foreground) await this.confirm(device, reason)
    else if (device && paired) this.publish({ phase: 'saving', computerId: device.computerId, label: device.label })
    else this.problem(attempt, reason)
  }

  private async confirm(pending: PendingJoinDevice, reason: JoinProblem) {
    if (this.probe || !this.foreground || !this.commit) return
    const account = this.account!
    const probe = new AbortController()
    this.probe = probe
    const current = () => this.account === account && !account.signal.aborted && !probe.signal.aborted
    this.publish({ phase: 'saving', computerId: pending.computerId, label: pending.label })
    try {
      const record: ComputerPairing = {
        v: 1, daemonId: pending.computerId, relayUrl: pending.relayUrl, relayHost: this.d.relayOrigin.split('://')[1]!,
        deviceId: pending.deviceId, deviceToken: pending.deviceToken, label: pending.label, pairedAt: this.now(),
      }
      const result = await this.d.authenticate(record, probe.signal).catch(() => 'unknown')
      if (!current()) return
      if (result === 'unknown') { this.problem(pending, 'offline'); return }
      if (result === 'accepted') await this.commit(record, current)
      if (!current()) return
      await this.save({ pending: this.journal!.pending.filter(p => p !== pending) })
      if (!current()) return
      if (result === 'accepted') this.publish({ phase: 'connected', computerId: pending.computerId, label: pending.label })
      else this.problem(pending, reason)
    } finally {
      this.probe = undefined
    }
  }
}
