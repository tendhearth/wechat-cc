import z from 'zod'
import type { SecureStoreLike } from '../net/credentials'
import { AccountError, accountId, refreshToken, type AccountClient, type Computer } from './client'

export const SESSION_KEY = 'tendhearth.account.session.v1'
const record = z.object({ v: z.literal(1), origin: z.string(), accountId, refreshToken })
const JOIN_ACCESS_MINIMUM_MS = 660_000
const signedOutMarker = { v: 1, signedOut: true } as const
const signedOutRecord = z.strictObject({ v: z.literal(signedOutMarker.v), signedOut: z.literal(signedOutMarker.signedOut) })
type StoredSession = z.infer<typeof record>
type Access = Awaited<ReturnType<AccountClient['refresh']>>
type DeviceCode = Awaited<ReturnType<AccountClient['deviceCode']>>
type Notice = 'loginFailed' | 'expired' | 'appleExpired' | 'denied' | 'relogin' | 'logoutUnconfirmed' | 'storageFailed' | 'directoryFailed' | 'tryLater'
type Phase = 'loading' | 'signedOut' | 'starting' | 'apple' | 'device' | 'signedIn' | 'signingOut' | 'logoutFailed'
export type AccountState = {
  phase: Phase
  notice?: Notice
  userCode?: string
  browserOpened?: boolean
  /** 设备短码到期时刻(毫秒);等待页据此显示倒计时 */
  codeExpiresAt?: number
  email?: string
  computers?: readonly Computer[]
  loadingDirectory?: boolean
  logoutUnconfirmed?: boolean
}
/** 设备短码剩余时间 m:ss(向上取整到秒,不为负)。 */
export function formatCodeRemaining(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000))
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`
}

type DeviceAttempt = DeviceCode & { nextAt: number; opened: boolean; failures: number; inFlight: boolean }

export class AccountSession {
  private state: AccountState = { phase: 'loading' }
  private listeners = new Set<() => void>()
  private scope = new AbortController()
  private disk = Promise.resolve()
  private initialized?: Promise<void>
  private stored?: StoredSession
  private access?: Access
  private rotation?: Promise<Access>
  private directory?: Promise<void>
  private retryAt = 0
  private foreground = false
  private device?: DeviceAttempt
  private pollTimer?: ReturnType<typeof setTimeout>
  private openingBrowser = false

  constructor(
    private readonly api: AccountClient,
    private readonly storage: SecureStoreLike,
    private readonly options: Record<string, unknown>,
    private readonly now = Date.now,
  ) {}

  getSnapshot = () => this.state

  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private publish(state: AccountState) {
    this.state = state
    for (const listener of this.listeners) listener()
  }

  private write(work: () => Promise<void>) {
    const next = this.disk.then(work)
    this.disk = next.catch(() => {})
    return next
  }

  private clear() {
    return this.write(() => this.storage.deleteItemAsync(SESSION_KEY, this.options))
  }

  private invalidate() {
    this.scope.abort()
    this.scope = new AbortController()
    this.clearTimer()
    this.device = undefined
    this.openingBrowser = false
    this.access = undefined
    this.stored = undefined
    this.rotation = undefined
    this.directory = undefined
    this.retryAt = 0
  }

  /** Dropping a client invalidates results without clearing the next client's storage. */
  dispose() { this.foreground = false; this.invalidate() }

  initialize() {
    return this.initialized ??= this.restore(this.scope.signal)
  }

  private async restore(signal: AbortSignal) {
    try {
      const raw = await this.storage.getItemAsync(SESSION_KEY, this.options)
      if (signal.aborted) return
      if (raw === null) return this.publish({ phase: 'signedOut' })
      // A persisted marker has no usable refresh credential, even if a previous process got a reply.
      let value: unknown
      try { value = JSON.parse(raw) } catch { /* A corrupt record requires a new sign-in. */ }
      if (signedOutRecord.safeParse(value).success) return this.publish({ phase: 'signedOut' })
      const parsed = record.safeParse(value)
      if (!parsed.success || parsed.data.origin !== this.api.origin) {
        await this.clear()
        if (!signal.aborted) this.publish({ phase: 'signedOut', notice: 'relogin' })
        return
      }
      this.stored = parsed.data
      this.publish({ phase: 'signedIn' })
      if (this.foreground) void this.reload()
    } catch {
      if (!signal.aborted) this.publish({ phase: 'loading', notice: 'storageFailed' })
    }
  }

  retryStorage() {
    if (this.state.phase !== 'loading' || !this.state.notice) return
    this.initialized = undefined
    this.publish({ phase: 'loading' })
    void this.initialize()
  }

  setForeground(active: boolean) {
    if (active === this.foreground) return
    this.foreground = active
    this.schedulePoll()
    if (active && this.state.phase === 'signedIn') void this.reload()
  }

  async signInWithApple(signIn: (nonce: string) => Promise<string | null>) {
    if (this.state.phase !== 'signedOut') return
    this.invalidate()
    const signal = this.scope.signal
    this.publish({ phase: 'apple' })
    try {
      await this.accept(await this.api.apple(signIn, signal), signal)
    } catch (error) {
      if (signal.aborted) return
      const cancelled = typeof error === 'object' && error !== null && 'code' in error && error.code === 'ERR_REQUEST_CANCELED'
      const expired = error instanceof AccountError &&
        (error.code === 'expired_token' || (error.code === 'invalid_nonce' && error.status === 401))
      const notice = expired ? 'appleExpired' : 'loginFailed'
      this.endLogin(cancelled ? undefined : notice)
    }
  }

  async startDeviceLogin() {
    if (this.state.phase !== 'signedOut') return
    this.invalidate()
    const signal = this.scope.signal
    this.publish({ phase: 'starting' })
    try {
      const code = await this.api.deviceCode(signal)
      if (signal.aborted) return
      this.device = { ...code, nextAt: this.now() + code.interval, opened: false, failures: 0, inFlight: false }
      this.publish({ phase: 'device', userCode: code.userCode, codeExpiresAt: this.device.expiresAt })
      this.schedulePoll()
    } catch {
      if (!signal.aborted) this.endLogin('loginFailed')
    }
  }

  async openBrowser(open: (url: string) => Promise<unknown>) {
    const attempt = this.device
    if (!attempt || this.openingBrowser) return
    if (this.now() >= attempt.expiresAt) return this.endLogin('expired')
    const signal = this.scope.signal
    this.openingBrowser = true
    this.clearTimer()
    try {
      await open(attempt.url)
      if (signal.aborted || attempt !== this.device) return
      if (!attempt.opened) attempt.nextAt = this.now() + attempt.interval
      attempt.opened = true
      this.publish({ phase: 'device', userCode: attempt.userCode, browserOpened: true, codeExpiresAt: attempt.expiresAt })
    } catch {
      if (!signal.aborted && attempt === this.device) this.endLogin('loginFailed')
    } finally {
      if (!signal.aborted) {
        this.openingBrowser = false
        this.schedulePoll()
      }
    }
  }

  cancelLogin() {
    if (!['apple', 'starting', 'device'].includes(this.state.phase)) return
    this.endLogin()
    // If login was cancelled during a store write, delete queued credentials before the next login can write.
    const signal = this.scope.signal
    void this.clear().catch(() => {
      if (!signal.aborted && this.state.phase === 'signedOut') this.publish({ phase: 'signedOut', notice: 'storageFailed' })
    })
  }

  private endLogin(notice?: Notice) {
    this.invalidate()
    this.publish({ phase: 'signedOut', notice })
  }

  private clearTimer() {
    clearTimeout(this.pollTimer)
    this.pollTimer = undefined
  }

  private schedulePoll() {
    this.clearTimer()
    const attempt = this.device
    if (!attempt || !this.foreground || this.openingBrowser || attempt.inFlight) return
    const now = this.now()
    if (now >= attempt.expiresAt) return this.endLogin('expired')
    const nextAt = attempt.opened ? Math.min(attempt.expiresAt, attempt.nextAt) : attempt.expiresAt
    this.pollTimer = setTimeout(() => void this.pollDevice(attempt), Math.max(0, nextAt - now))
  }

  private async pollDevice(attempt: DeviceAttempt) {
    if (!this.foreground || attempt !== this.device) return
    if (this.now() >= attempt.expiresAt) return this.endLogin('expired')
    if (!attempt.opened || this.now() < attempt.nextAt) return this.schedulePoll()
    const signal = this.scope.signal
    attempt.inFlight = true
    // Once redeemed, a failed profile or storage read ends this attempt. Never redeem twice.
    let issued = false
    try {
      const access = await this.api.poll(attempt.deviceCode, signal)
      issued = true
      await this.accept(access, signal, attempt.expiresAt)
    } catch (error) {
      if (signal.aborted) return
      const service = error instanceof AccountError ? error : undefined
      if (service?.code === 'expired_token') return this.endLogin('expired')
      if (issued) return this.endLogin('loginFailed')
      if (service?.code === 'access_denied') return this.endLogin('denied')
      if (service?.code === 'slow_down') attempt.interval += 5000
      const pending = service?.code === 'authorization_pending' || service?.code === 'slow_down'
      if (!pending && service && service.status !== 429 && service.status < 500) return this.endLogin('loginFailed')
      attempt.failures = pending ? 0 : attempt.failures + 1
      const backoff = Math.min(60_000, attempt.interval * 2 ** attempt.failures)
      attempt.nextAt = this.now() + Math.max(attempt.interval, backoff, service?.retryAfterMs ?? 0)
    } finally {
      attempt.inFlight = false
      if (!signal.aborted) this.schedulePoll()
    }
  }

  private async save(access: Access, signal: AbortSignal, deadline = Infinity) {
    const entry = { v: 1 as const, origin: this.api.origin, accountId: access.accountId, refreshToken: access.refreshToken }
    await this.write(async () => {
      if (signal.aborted) return
      if (this.now() >= deadline) throw new AccountError('expired_token')
      await this.storage.setItemAsync(SESSION_KEY, JSON.stringify(entry), this.options)
    })
    if (signal.aborted) return
    this.stored = entry
    this.access = access
  }

  private async accept(access: Access, signal: AbortSignal, deadline = Infinity) {
    if (signal.aborted) return
    if (this.now() >= deadline) throw new AccountError('expired_token')
    const me = await this.api.me(access.accessToken, signal)
    if (signal.aborted) return
    if (me.id !== access.accountId) throw new Error('account_profile_mismatch')
    try {
      await this.save(access, signal, deadline)
    } catch (error) {
      if (error instanceof AccountError && error.code === 'expired_token') throw error
      if (!signal.aborted) await this.requireLogin('storageFailed')
      return
    }
    if (signal.aborted) return
    this.device = undefined
    this.clearTimer()
    this.publish({ phase: 'signedIn', email: me.email })
    if (this.foreground) void this.reload()
  }

  joinScope() {
    if (this.state.phase !== 'signedIn' || !this.stored) return undefined
    const signal = this.scope.signal
    return {
      accountId: this.stored.accountId, origin: this.api.origin, signal,
      accessToken: async () => {
        const access = await this.sessionAccess(signal, remaining => remaining >= JOIN_ACCESS_MINIMUM_MS)
        if (signal.aborted || access.expiresAt - this.now() < JOIN_ACCESS_MINIMUM_MS) throw new AccountError('account_join_relogin', 401)
        return access.accessToken
      },
      requireLogin: () => { if (!signal.aborted) return this.requireLogin() },
    }
  }

  private sessionAccess(signal: AbortSignal, fresh = (remaining: number) => remaining > 15_000): Promise<Access> {
    if (signal.aborted) return Promise.reject(new Error('account_changed'))
    if (this.access && fresh(this.access.expiresAt - this.now())) return Promise.resolve(this.access)
    if (this.retryAt > this.now()) return Promise.reject(new AccountError('rate_limited', 429))
    if (this.rotation) return this.rotation
    const previous = this.stored
    if (!previous || signal.aborted) return Promise.reject(new Error('account_session_missing'))
    this.rotation = this.rotate(previous, signal).finally(() => {
      if (!signal.aborted) this.rotation = undefined
    })
    return this.rotation
  }

  private async rotate(previous: StoredSession, signal: AbortSignal) {
    let restored = false
    try {
      await this.write(async () => {
        if (signal.aborted) return
        const { v, origin, accountId } = previous
        await this.storage.setItemAsync(SESSION_KEY, JSON.stringify({ v, origin, accountId, rotating: true }), this.options)
      })
      let next: Access
      try {
        next = await this.api.refresh(previous.refreshToken, signal)
      } catch (error) {
        if (signal.aborted || !(error instanceof AccountError && error.status === 429 && error.code === 'rate_limited')) throw error
        await this.write(async () => {
          if (!signal.aborted) await this.storage.setItemAsync(SESSION_KEY, JSON.stringify(previous), this.options)
        })
        restored = true
        if (!signal.aborted) this.retryAt = this.now() + (error.retryAfterMs ?? 60_000)
        throw error
      }
      if (signal.aborted) throw new Error('account_changed')
      if (next.accountId !== previous.accountId || next.refreshToken === previous.refreshToken) throw new Error('account_refresh_mismatch')
      await this.save(next, signal)
      return next
    } catch (error) {
      if (!signal.aborted && !restored) await this.requireLogin()
      throw error
    }
  }

  reload() {
    if (this.state.phase !== 'signedIn') return Promise.resolve()
    if (this.directory) return this.directory
    const signal = this.scope.signal
    this.directory = Promise.resolve().then(() => this.loadDirectory(signal)).finally(() => {
      if (!signal.aborted) this.directory = undefined
    })
    return this.directory
  }

  private async loadDirectory(signal: AbortSignal) {
    if (signal.aborted) return
    this.publish({ ...this.state, loadingDirectory: true, notice: undefined })
    try {
      let access = await this.sessionAccess(signal)
      if (signal.aborted) return
      const read = async () => {
        const email = this.state.email ?? await this.api.me(access.accessToken, signal).then(me => {
          if (me.id !== access.accountId) throw new AccountError('account_profile_mismatch', 401)
          return me.email
        })
        return { email, computers: await this.api.computers(access.accessToken, signal) }
      }
      let directory: Awaited<ReturnType<typeof read>>
      try {
        directory = await read()
      } catch (error) {
        if (signal.aborted || !(error instanceof AccountError && error.status === 401)) throw error
        this.access = undefined
        access = await this.sessionAccess(signal)
        if (signal.aborted) return
        directory = await read()
      }
      if (!signal.aborted) this.publish({ phase: 'signedIn', ...directory })
    } catch (error) {
      if (signal.aborted) return
      if (error instanceof AccountError && error.status === 401) return this.requireLogin()
      const notice = error instanceof AccountError && error.status === 429 ? 'tryLater' : 'directoryFailed'
      this.publish({ ...this.state, loadingDirectory: false, notice })
    }
  }

  private async requireLogin(notice: 'relogin' | 'storageFailed' = 'relogin') {
    this.invalidate()
    const signal = this.scope.signal
    this.publish({ phase: 'signingOut' })
    const cleared = await this.clear().then(() => true, () => false)
    if (!signal.aborted) this.publish({ phase: 'signedOut', notice: cleared ? notice : 'storageFailed' })
  }

  async logout() {
    if (this.state.phase !== 'signedIn' && this.state.phase !== 'logoutFailed') return
    const previous = this.stored
    this.invalidate()
    const signal = this.scope.signal
    this.publish({ phase: 'signingOut' })
    let cleared = false
    await this.write(async () => {
      // Replace the credential in one SecureStore write before attempting to remove the item.
      const marked = await this.storage.setItemAsync(SESSION_KEY, JSON.stringify(signedOutMarker), this.options)
        .then(() => true, () => false)
      const deleted = await this.storage.deleteItemAsync(SESSION_KEY, this.options).then(() => true, () => false)
      // SecureStore can report a successful deletion while the item is still present.
      // On Android a failed disk commit can still change the in-memory value.
      cleared = marked || (deleted && await this.storage.getItemAsync(SESSION_KEY, this.options).then(raw => raw === null, () => false))
    })
    const revoked = previous ? await this.api.logout(previous.refreshToken, signal).then(() => true, () => false) : true
    if (signal.aborted) return
    if (!cleared) {
      if (!revoked) this.stored = previous
      this.publish({ phase: 'logoutFailed', notice: 'storageFailed', logoutUnconfirmed: !revoked })
      return
    }
    this.publish({ phase: 'signedOut', notice: revoked ? undefined : 'logoutUnconfirmed' })
  }
}
