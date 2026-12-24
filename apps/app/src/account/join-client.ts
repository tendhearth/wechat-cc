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
const backoff = (failures: number) => Math.min(1000 * 2 ** Math.min(failures, 4), 15_000)
type CancelIntent = { account: JoinAccount; requestId?: string }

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
  private cancelIntent?: CancelIntent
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
    return !!this.account && this.ownedBy(value, this.account)
  }
  private ownedBy(value: { accountId: string; origin: string }, owner: Pick<JoinAccount, 'accountId' | 'origin'>) {
    return value.accountId === owner.accountId && value.origin === owner.origin
  }
  private address(computerId: string) { return this.d.relayOrigin + '/v2/phone?id=' + computerId }
  private allowed(value: { computerId: string; relayUrl: string }) { return value.relayUrl === this.address(value.computerId) }

  bind(account: JoinAccount, commit: Commit) {
    this.commit = commit
    if (this.account?.signal === account.signal) return
    this.disconnect()
    this.account = account
    this.cancelIntent = undefined
    this.publish(initial)
    account.signal.addEventListener('abort', () => {
      if (this.account?.signal !== account.signal) return
      this.disconnect()
      this.cancelIntent = undefined
      this.publish(initial)
      void this.clearAttempt(account)
    }, { once: true })
  }

  // Also handles a process that died after the account had already signed out.
  clearAttempt(owner?: Pick<JoinAccount, 'accountId' | 'origin'>) {
    return this.serial(async () => {
      const saved = await this.read()
      const attempt = saved.attempt
      if (attempt && (!owner || this.ownedBy(attempt, owner))) {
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
      const retryId = this.state.phase === 'error' && (this.state.problem === 'offline' || this.state.problem === 'gone')
        ? this.state.computerId : undefined
      const switching = computer && this.state.phase !== 'idle' && this.state.computerId !== computer.computerId
      if (computer && (switching || (!this.flow && this.state.phase !== 'pending'))) {
        this.publish({ phase: 'opening', computerId: computer.computerId, label: computer.name })
      }
      let saved = await this.read()
      if (account.signal.aborted || account !== this.account) return
      let attempt = saved.attempt
      // 只有「继续连接」或选回同一台才恢复。改选时停掉旧重试，保留可能已经激活的凭证。
      if (attempt && (!this.scopeMatches(attempt) || !this.allowed(attempt) || (computer && computer.computerId !== attempt.computerId))) {
        this.disconnect()
        if (this.cancelIntent?.requestId === attempt.requestId) this.cancelIntent = undefined
        saved = { pending: saved.pending }
        await this.save(saved)
        this.clearDeadline()
        attempt = undefined
      }
      if (account.signal.aborted || account !== this.account) return
      if (attempt) {
        this.armDeadline(account, attempt)
        if (this.state.phase !== 'pending') this.publish({ phase: 'opening', computerId: attempt.computerId, label: attempt.label })
        await this.continueAttempt(attempt)
        return
      }
      const pending = saved.pending.find(p => this.scopeMatches(p) && this.allowed(p) && (!computer || p.computerId === computer.computerId))
      if (pending) {
        this.publish({ phase: 'saving', computerId: pending.computerId, label: pending.label })
        // 激活前电脑重启，明文 auth_failed 和断网一样无法判定。用户明确重试时再验一次，
        // 仍无结论才重新申请。保留旧凭证，直到电脑在新请求的加密通道里发来新凭证。
        const retry = !pending.paired && pending.computerId === retryId
        if (!this.foreground || await this.confirm(pending, 'gone', retry) !== 'retry') return
        if (account.signal.aborted || account !== this.account || !this.foreground) return
        // 从「继续连接」进来没选电脑，提示回目录重选，不能替用户决定向谁重新申请。
        if (!computer) { this.problem(pending, 'gone'); return }
        this.publish({ phase: 'opening', computerId: pending.computerId, label: pending.label })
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
        ...(pending && { replacing: true }),
      }
      this.armDeadline(account, attempt)
      await this.save({ ...saved, attempt })
      if (account.signal.aborted || account !== this.account) return
      this.failures = 0
      if (this.foreground && !this.cancelling(attempt)) this.open(attempt, 'begin')
    })
  }

  setForeground(foreground: boolean) {
    this.foreground = foreground
    if (!foreground) { this.disconnect(); return }
    const account = this.account
    return this.serial(async () => {
      if (!account || account.signal.aborted || this.account !== account || !this.foreground) return
      await this.checkDeadline(account)
      if (account.signal.aborted || this.account !== account || !this.foreground) return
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
    if (!account || account.signal.aborted) return Promise.resolve()
    if (this.cancelIntent?.account === account) return Promise.resolve()
    const intent = { account, requestId: this.journal?.attempt?.requestId }
    this.cancelIntent = intent
    return this.recordCancellation(intent)
  }

  private cancelling(attempt: JoinAttempt) {
    const intent = this.cancelIntent
    return attempt.cancelled || (intent && intent.account === this.account &&
      (!intent.requestId || intent.requestId === attempt.requestId))
  }

  private recordCancellation(intent: CancelIntent, failures = 0) {
    return this.serial(async () => {
      const { account } = intent
      const current = () => this.cancelIntent === intent && this.account === account && !account.signal.aborted
      if (!current()) return
      let attempt: JoinAttempt
      try {
        const saved = await this.read()
        if (!current()) return
        if (!saved.attempt || !this.scopeMatches(saved.attempt) ||
            (intent.requestId && saved.attempt.requestId !== intent.requestId)) {
          this.cancelIntent = undefined
          return
        }
        attempt = { ...saved.attempt, cancelled: true }
        intent.requestId = attempt.requestId
        if (!saved.attempt.cancelled) await this.save({ ...saved, attempt })
      } catch (error) {
        if (current()) setTimeout(() => void this.recordCancellation(intent, failures + 1), backoff(failures))
        throw error
      }
      if (!current()) return
      this.cancelIntent = undefined
      const flow = this.flow
      if (flow?.attached) this.sendBound(flow, attempt, 'cancel')
      else if (flow?.channel && flow.command === 'begin' && !flow.sent) {
        flow.command = 'resume'
        this.sendBound(flow, attempt, 'resume')
      } else if (!flow) await this.continueAttempt(attempt)
    })
  }

  private clearDeadline() {
    clearTimeout(this.deadline)
    this.deadline = undefined
  }
  // Called on account restoration even when the join screen has never been opened.
  recover(account: JoinAccount) {
    return this.serial(() => this.checkDeadline(account))
  }

  private armDeadline(account: JoinAccount, attempt: JoinAttempt) {
    this.scheduleDeadline(account, attempt.requestId, Math.max(0, attempt.expiresAt * 1000 - this.now()))
  }

  private scheduleDeadline(account: JoinAccount, requestId: string | undefined, delay: number, failures = 0) {
    this.clearDeadline()
    this.deadline = setTimeout(() => void this.serial(() => this.checkDeadline(account, requestId, failures)), delay)
  }

  private async checkDeadline(account: JoinAccount, requestId?: string, failures = 0) {
    if (account.signal.aborted) return
    let attempt: JoinAttempt | undefined
    let pending: PendingJoinDevice | undefined
    try {
      const saved = await this.d.storage.load()
      if (account.signal.aborted) return
      this.journal = saved
      attempt = saved.attempt
      if (!attempt || (requestId && attempt.requestId !== requestId) || !this.ownedBy(attempt, account) || !this.allowed(attempt)) return
      if (attempt.expiresAt * 1000 > this.now()) {
        this.armDeadline(account, attempt)
        return
      }
      if (this.account?.signal === account.signal) this.disconnect()
      pending = this.pendingFor(saved, attempt)
      await this.save({ pending: saved.pending })
    } catch {
      if (!account.signal.aborted) this.scheduleDeadline(account, requestId, backoff(failures), failures + 1)
      return
    }
    if (account.signal.aborted || this.account?.signal !== account.signal || this.state.phase === 'idle') return
    if (pending && this.foreground) await this.confirm(pending, 'expired')
    else this.problem(attempt, 'expired')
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
    if (attempt.expiresAt * 1000 <= this.now()) return this.checkDeadline(this.account!, attempt.requestId)
    if (this.foreground && !this.flow && !this.retry) this.open(attempt, 'resume')
  }

  private open(attempt: JoinAttempt, command: Flow['command']) {
    const { computerId } = attempt
    const phonePub = b64uEncode(x25519KeyPair(decodeJoinBytes(attempt.privateKey, 32)).pub)
    const url = this.d.relayOrigin + '/v2/join?id=' + computerId
    let socket: ProtocolSocket
    try { socket = this.d.open(url) } catch {
      if (this.cancelling(attempt)) { this.problem(attempt, 'offline'); this.scheduleRetry(attempt) }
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
    // Leave the journal queue free while a token refresh is in flight, so cancel can persist first.
    const result = await Promise.resolve().then(() => account.accessToken())
      .then(accessToken => ({ accessToken }), error => ({ error }))
    await this.serial(async () => {
      const current = this.journal?.attempt
      if (!this.active(flow) || flow.closed || flow.command !== 'begin' || current?.requestId !== attempt.requestId ||
          this.cancelling(current) || current.expiresAt * 1000 <= this.now()) return
      if ('accessToken' in result) {
        flow.sent = true
        this.send(flow, { type: 'begin', requestId: current.requestId, phoneName: current.phoneName, accessToken: result.accessToken })
      } else if (result.error instanceof AccountError && result.error.status === 429) {
        this.dropFlow()
        this.problem(current, 'limited')
      } else {
        await this.finish(current, 'relogin')
      }
    })
  }

  private async message(flow: Flow, text: string) {
    const account = this.account!
    const attempt = this.journal?.attempt
    if (!attempt) return
    if (attempt.expiresAt * 1000 <= this.now()) return this.checkDeadline(account, attempt.requestId)
    let wire: unknown
    try {
      if (text.length > JOIN_MAX_FRAME_BYTES) throw new Error('join_frame_size')
      wire = JSON.parse(text)
    } catch { this.dropFlow(); this.problem(attempt, 'identity'); return }
    const transport = (wire as { error?: string } | null)?.error
    if (transport) {
      this.dropFlow()
      if (this.cancelling(attempt)) {
        this.problem(attempt, 'offline')
        this.scheduleRetry(attempt)
        return
      }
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
      if (flow.command === 'begin' && !this.cancelling(attempt)) void this.begin(flow, attempt)
      else {
        flow.command = 'resume'
        this.sendBound(flow, attempt, 'resume')
      }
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
      if (this.cancelling(attempt) || attempt.accepted) return this.finish(attempt, 'gone')
      flow.command = 'begin'
      void this.begin(flow, attempt)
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
      if (reply.type === 'offer' && !this.cancelling(attempt)) {
        this.publish({ phase: 'saving', computerId: attempt.computerId, label: attempt.label })
        const { accountId, origin, computerId, relayUrl, label } = current
        const { deviceId, deviceToken } = reply
        const pending = { accountId, origin, computerId, relayUrl, label, deviceId, deviceToken }
        const previous = saved.pending.find(p => p.computerId === computerId && this.scopeMatches(p))
        if (previous && !current.replacing && previous.deviceToken !== deviceToken) { await this.finish(attempt, 'identity'); return }
        // 同一请求重发 offer 时仍须核对令牌，只能在首次落盘时替换一次。
        await this.save({ attempt: { ...current, replacing: false }, pending: [...saved.pending.filter(p => p !== previous), pending] })
      } else if (!attempt.accepted) {
        await this.save({ ...saved, attempt: current })
      }
      if (this.account !== account || account.signal.aborted) return
      this.armDeadline(account, current)
      if (!this.active(flow)) return
      if (current.expiresAt * 1000 <= this.now()) return this.checkDeadline(account, current.requestId)
      this.keepAlive(flow)
      if (attempt.cancelled) this.sendBound(flow, attempt, 'cancel')
      else if (this.cancelling(attempt)) return // The queued cancellation persists intent before sending.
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
    if (this.cancelling(attempt)) this.problem(attempt, 'offline')
    if (this.cancelling(attempt) || attempt.accepted || flow.sent) this.scheduleRetry(attempt)
    else this.problem(attempt, 'offline')
  }

  private scheduleRetry(attempt: JoinAttempt) {
    this.retry = setTimeout(() => {
      this.retry = undefined
      void this.serial(async () => {
        if (this.foreground && !this.account?.signal.aborted && this.journal?.attempt?.requestId === attempt.requestId) {
          await this.continueAttempt(this.journal.attempt)
        }
      })
    }, backoff(this.failures++))
  }

  private pendingFor(saved: JoinJournal, attempt: JoinAttempt) {
    if (attempt.replacing) return
    return saved.pending.find(p => p.computerId === attempt.computerId && this.ownedBy(p, attempt) && this.allowed(p))
  }

  private async finish(attempt: JoinAttempt, reason: JoinProblem, paired = false) {
    const account = this.account!
    this.dropFlow()
    clearTimeout(this.retry)
    this.retry = undefined
    const pending = this.journal!.pending
    const device = this.pendingFor({ pending }, attempt)
    // 电脑已经确认激活，普通隧道暂时不通也只重试认证，避免给同一台手机再发一枚令牌。
    if (device && paired) device.paired = true
    await this.save({ pending })
    this.clearDeadline()
    if (this.account !== account || account.signal.aborted) return
    if (device && this.foreground) await this.confirm(device, reason)
    else if (device && paired) this.publish({ phase: 'saving', computerId: device.computerId, label: device.label })
    else this.problem(attempt, reason)
  }

  private async confirm(pending: PendingJoinDevice, reason: JoinProblem, retry = false) {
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
      if (result === 'unknown') {
        if (retry) return 'retry'
        this.problem(pending, 'offline')
        return
      }
      if (result === 'accepted') await this.commit(record, current)
      if (!current()) return
      await this.save({ pending: this.journal!.pending.filter(p => p !== pending) })
      // 已经清掉恢复记录。此时切到微信也要保留结果，否则回前台会一直停在确认中。
      if (this.account !== account || account.signal.aborted) return
      if (result === 'accepted') this.publish({ phase: 'connected', computerId: pending.computerId, label: pending.label })
      else this.problem(pending, reason)
    } finally {
      this.probe = undefined
    }
  }
}
