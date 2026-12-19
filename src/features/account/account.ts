import { randomUUID } from 'node:crypto'
import { rmSync } from 'node:fs'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import z from 'zod'
import type { AccountAction, AccountStatus } from '@wechat-cc/protocol/desktop-api'
import type { JoinedAccount, JoinedBinding } from '../../ports/joined-account'
import { isPhoneRemoteEnabled, loadAgentConfig } from '../../lib/agent-config'
import { readJsonFile } from '../../lib/read-json-file'
import { writeJsonAtomic } from '../../lib/json-file'
import { accountClient, AccountServiceError, accountEmail, resolveAccountOrigin } from './client'

const REFRESH_LEAD_MS = 60_000
const MIN_REFRESH_BACKOFF_MS = 60_000
const sessionSchema = z.object({
  origin: z.string(),
  accountId: z.string().min(1),
  email: accountEmail.optional(),
  refreshToken: z.string().min(1),
  accessToken: z.string().min(1),
  expiresAt: z.number().int().positive(),
  joined: z.boolean(),
})
type Session = z.infer<typeof sessionSchema>
type Pending = Extract<AccountStatus, { state: 'pending' }>
type Flow = { id: string; abort: AbortController; pending?: Pending }
type AccountError = 'account_unavailable' | 'account_storage_failed' | 'account_login_expired' | 'account_login_denied' |
  'account_join_failed' | 'account_login_cancelled' | 'account_reauth_required' | 'account_logout_unconfirmed'

function action(status: AccountStatus, error?: AccountError): AccountAction {
  return error ? { ok: false, status, error } : { ok: true, status }
}

export function makeAccount(d: {
  stateDir: string
  enabled?: boolean
  origin?: string
  allowTestHttp?: boolean
  computerName?: string
  fetch?: typeof fetch
  now?: () => number
  wait?: (ms: number, signal: AbortSignal) => Promise<void>
}) {
  if (d.enabled !== true) {
    const joined: JoinedAccount = {
      joinedBinding: () => null,
      onJoinedBindingChange: () => () => {},
      withJoinedBinding: async commit => commit(null),
    }
    const status = (): AccountStatus => ({ state: 'disabled' })
    const unavailable = (): AccountAction => ({ ok: false, status: status(), error: 'account_disabled' })
    const unavailableAsync = async () => unavailable()
    return { ...joined, status, login: unavailableAsync, cancel: unavailable, join: unavailableAsync, logout: unavailableAsync, async stop() {} }
  }

  const now = d.now ?? Date.now
  const wait = d.wait ?? ((ms, signal) => sleep(ms, undefined, { signal }))
  const computerName = Array.from((d.computerName ?? hostname()).trim() || 'CC').slice(0, 60).join('').trimEnd()
  const file = join(d.stateDir, 'account-session.json')
  const shutdown = new AbortController()
  const client = accountClient({ ...d, fetch: d.fetch ?? globalThis.fetch, computerName, now, shutdown: shutdown.signal })
  let origin: string | undefined
  try { origin = resolveAccountOrigin(d.origin, d.allowTestHttp) } catch { /* Account calls will report unavailable. */ }
  let session: Session | undefined
  let joining = false
  let nextRefreshAt = 0
  let reauth = false
  let error: AccountError | undefined
  let flow: Flow | undefined
  const loginResults = new Map<string, AccountStatus>()
  let operations: Promise<unknown> = Promise.resolve()
  try {
    const stored = readJsonFile<{ origin?: unknown; rotating?: unknown } | null>(file)
    if (!origin || stored?.origin !== origin) {
      try { rmSync(file, { force: true }) }
      catch { error = 'account_storage_failed' }
    } else if (stored.rotating === true) reauth = true
    else session = sessionSchema.parse(stored)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      reauth = true
      error = 'account_storage_failed'
    }
  }

  function serialize<T>(fn: () => Promise<T>): Promise<T> {
    const result = operations.then(fn)
    operations = result.catch(() => {})
    return result
  }

  let binding: JoinedBinding | null = null
  let generation = 0
  let rotating = false
  const bindingListeners = new Set<(binding: JoinedBinding | null) => void>()

  function joinedBinding(): JoinedBinding | null {
    let valid = false
    if (session?.joined && origin && !reauth && !shutdown.signal.aborted) {
      try {
        const stored = readJsonFile<{ rotating?: boolean; origin?: string }>(file)
        if (rotating && stored.rotating === true && stored.origin === origin) valid = true
        else {
          const disk = sessionSchema.parse(stored)
          valid = disk.joined && disk.origin === origin && disk.accountId === session.accountId
        }
      } catch { /* Fail closed on an unreadable session. */ }
    }
    const id = valid ? session?.accountId : undefined
    if (id !== binding?.accountId) {
      generation++
      binding = id && origin ? { accountId: id, accountOrigin: origin, generation } : null
      for (const listener of bindingListeners) listener(binding && { ...binding })
    }
    return binding && { ...binding }
  }

  function save(next: Session) {
    writeJsonAtomic(file, next, { mode: 0o600 })
    session = next
    joinedBinding()
  }

  function snapshot(): AccountStatus {
    if (flow?.pending) return flow.pending
    const failure = error ? { error } : {}
    if (session) return { state: 'signed_in', email: session.email, joined: session.joined,
      ...(session.joined ? { remoteEnabled: isPhoneRemoteEnabled(loadAgentConfig(d.stateDir)) } : {}),
      ...(joining ? { joining: true } as const : {}), ...failure }
    return { state: reauth ? 'reauth_required' : 'signed_out', ...failure }
  }

  function finishLogin(active: Flow, result: AccountStatus) {
    flow = undefined
    loginResults.set(active.id, result)
    // A CLI waiting for this login can still read its result after a later login or logout.
    if (loginResults.size > 32) loginResults.delete(loginResults.keys().next().value!)
  }

  function cancelFlow() {
    if (!flow) return
    flow.abort.abort()
    finishLogin(flow, { state: 'signed_out', error: 'account_login_cancelled' })
  }

  async function refresh(): Promise<AccountError | undefined> {
    const previous = session
    if (shutdown.signal.aborted) return 'account_unavailable'
    if (!previous || previous.expiresAt > now() + REFRESH_LEAD_MS) return
    if (now() < nextRefreshAt) return 'account_unavailable'
    // Across restarts the marker prevents reuse even if the request or its response was interrupted.
    try { writeJsonAtomic(file, { origin: previous.origin, rotating: true }, { mode: 0o600 }) }
    catch { return 'account_storage_failed' }
    rotating = true
    try {
      const next = await client.refresh(previous.refreshToken)
      if (next.accountId !== previous.accountId || next.refreshToken === previous.refreshToken || next.expiresAt <= now()) {
        throw new Error('account_refresh_invalid')
      }
      save({ ...previous, ...next })
      nextRefreshAt = 0
    } catch (err) {
      if (err instanceof AccountServiceError && err.status === 429 && err.code === 'rate_limited') {
        try {
          save(previous)
          nextRefreshAt = now() + Math.max(MIN_REFRESH_BACKOFF_MS, err.retryAfterMs)
          return 'account_unavailable'
        } catch { /* The on-disk marker still prevents a credential from being loaded. */ }
      }
      session = undefined
      reauth = true
      return 'account_reauth_required'
    } finally {
      rotating = false
      joinedBinding()
    }
  }

  async function joinComputer(current: Session): Promise<AccountError | undefined> {
    try { await client.join(current.accessToken, current.accountId) }
    catch { return 'account_join_failed' }
    try { save({ ...current, joined: true }) }
    catch { return 'account_storage_failed' }
  }

  async function loadEmail(current: Session): Promise<AccountError | undefined> {
    if (current.email) return
    let email: string
    try { email = await client.email(current.accessToken, current.accountId) }
    catch { return 'account_unavailable' }
    try { save({ ...current, email }) }
    catch { return 'account_storage_failed' }
  }

  async function joinAndLoadEmail(): Promise<AccountError | undefined> {
    if (!session) return 'account_reauth_required'
    if (session.joined && session.email) return
    const refreshError = await refresh()
    if (refreshError) return refreshError
    const current = session
    if (!current) return 'account_reauth_required'
    if (current.joined) return loadEmail(current)
    const joinError = await joinComputer(current)
    // The profile is optional when this operation is joining the computer.
    await loadEmail(session ?? current)
    return joinError
  }

  async function poll(active: Flow, code: string, interval: number, expiresAt: number) {
    let failure: AccountError = 'account_unavailable'
    let backoff = 0
    try {
      while (flow === active) {
        await wait(Math.max(0, Math.min(Math.max(interval, backoff), expiresAt - now())), active.abort.signal)
        if (flow !== active) return
        if (now() >= expiresAt) {
          failure = 'account_login_expired'
          return
        }

        let issued
        try { issued = await client.poll(code, active.abort.signal) }
        catch (err) {
          const remote = err instanceof AccountServiceError ? err : undefined
          if (remote && remote.status !== 429 && remote.status < 500) {
            backoff = 0
            switch (remote.code) {
              case 'slow_down': interval += 5000; continue
              case 'authorization_pending': continue
              case 'expired_token': failure = 'account_login_expired'; return
              case 'access_denied': failure = 'account_login_denied'; return
            }
          }
          backoff = Math.max(Math.min(60_000, 2 * Math.max(interval, backoff)), remote?.retryAfterMs ?? 0)
          continue
        }
        await serialize(async () => {
          if (flow !== active || !origin) return
          if (now() >= expiresAt) {
            failure = 'account_login_expired'
            return
          }
          try { save({ ...issued, origin, joined: false }) }
          catch { failure = 'account_storage_failed'; return }
          reauth = false
          error = undefined
          nextRefreshAt = 0
          joining = true
          finishLogin(active, { state: 'signed_in', joined: false, joining: true })
          try { error = await joinAndLoadEmail() }
          finally {
            joining = false
            if (loginResults.has(active.id)) loginResults.set(active.id, snapshot())
          }
        })
        return
      }
    } catch { /* The wait was interrupted. */ }
    finally {
      if (flow === active) {
        error = failure
        finishLogin(active, { state: reauth ? 'reauth_required' : 'signed_out', error: failure })
      }
    }
  }

  const joined: JoinedAccount = {
    joinedBinding,
    onJoinedBindingChange(listener) {
      bindingListeners.add(listener)
      return () => { bindingListeners.delete(listener) }
    },
    withJoinedBinding: commit => serialize(async () => commit(joinedBinding())),
  }

  return {
    ...joined,
    status(attemptId?: string): AccountStatus {
      if (!attemptId) return snapshot()
      if (flow?.id === attemptId && flow.pending) return flow.pending
      return loginResults.get(attemptId) ?? { state: 'signed_out', error: 'account_login_cancelled' }
    },
    async login(): Promise<AccountAction> {
      if (session) return action(snapshot())
      if (shutdown.signal.aborted) return action(snapshot(), 'account_unavailable')
      cancelFlow()
      error = undefined
      const active: Flow = { id: randomUUID(), abort: new AbortController() }
      flow = active
      try {
        const code = await client.code(active.abort.signal)
        if (flow !== active) return action(snapshot(), 'account_login_cancelled')
        const { userCode, verificationUri, expiresAt } = code
        const pending: Pending = { state: 'pending', attemptId: active.id, userCode, verificationUri, expiresAt }
        active.pending = pending
        void poll(active, code.deviceCode, code.interval, expiresAt)
        return action(pending)
      } catch {
        if (flow !== active) return action(snapshot(), 'account_login_cancelled')
        flow = undefined
        error = 'account_unavailable'
        return action(snapshot(), error)
      }
    },
    cancel(attemptId?: string): AccountAction {
      if (!flow || (attemptId && flow.id !== attemptId)) return action(snapshot(), 'account_login_cancelled')
      cancelFlow()
      return action(snapshot())
    },
    join() {
      return serialize(async () => {
        if (!session) return action(snapshot(), 'account_reauth_required')
        joining = !session.joined
        let failure: AccountError | undefined
        try { failure = await joinAndLoadEmail() }
        finally { joining = false }
        // Keep a rate-limited session's view intact while reporting this operation's failure.
        if (failure !== 'account_unavailable') error = failure === 'account_reauth_required' ? undefined : failure
        return action(snapshot(), failure)
      })
    },
    logout() {
      cancelFlow()
      return serialize(async () => {
        const previous = session
        const revocationUnknown = reauth
        try { rmSync(file, { force: true }) }
        catch { return action(snapshot(), 'account_storage_failed') }
        session = undefined
        reauth = false
        joinedBinding()
        error = undefined
        const signedOut = { state: 'signed_out' } as const
        if (!previous && revocationUnknown) return action(signedOut, 'account_logout_unconfirmed')
        if (previous) {
          try { await client.logout(previous.refreshToken) }
          catch { return action(signedOut, 'account_logout_unconfirmed') }
        }
        return action(signedOut)
      })
    },
    async stop() {
      cancelFlow()
      shutdown.abort()
      joinedBinding()
      await operations
    },
  }
}

export type Account = ReturnType<typeof makeAccount>
