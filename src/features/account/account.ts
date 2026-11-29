import { rmSync } from 'node:fs'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import z from 'zod'
import type { AccountStatus } from '@wechat-cc/protocol/desktop-api'
import { readJsonFile } from '../../lib/read-json-file'
import { writeJsonAtomic } from '../../lib/json-file'
import { accountClient, AccountServiceError, accountEmail } from './client'

const REFRESH_LEAD_MS = 60_000
const PROFILE_RETRY_MS = 60_000
const sessionSchema = z.object({
  accountId: z.string().min(1),
  email: accountEmail.optional(),
  refreshToken: z.string().min(1),
  accessToken: z.string().min(1),
  expiresAt: z.number().int().positive(),
  joined: z.boolean(),
})
type Session = z.infer<typeof sessionSchema>
type Pending = Extract<AccountStatus, { state: 'pending' }>
type Flow = { abort: AbortController; pending?: Pending }
type AccountError = 'account_unavailable' | 'account_storage_failed' | 'account_login_expired' | 'account_login_denied' | 'account_join_failed'

function serviceCode(error: unknown) {
  return error instanceof AccountServiceError ? error.code : undefined
}

export function makeAccount(d: {
  stateDir: string
  origin?: string
  allowTestHttp?: boolean
  computerName?: string
  fetch?: typeof fetch
  now?: () => number
  wait?: (ms: number, signal: AbortSignal) => Promise<void>
}) {
  const now = d.now ?? Date.now
  const wait = d.wait ?? ((ms, signal) => sleep(ms, undefined, { signal }))
  const computerName = Array.from((d.computerName ?? hostname()).trim() || 'CC').slice(0, 60).join('').trimEnd()
  const file = join(d.stateDir, 'account-session.json')
  const shutdown = new AbortController()
  const client = accountClient({ ...d, fetch: d.fetch ?? globalThis.fetch, computerName, now, shutdown: shutdown.signal })
  let session: Session | undefined
  let rotating = false
  let nextProfileAt = 0
  let reauth = false
  let error: AccountError | undefined
  let flow: Flow | undefined
  let operations: Promise<unknown> = Promise.resolve()
  try {
    session = sessionSchema.parse(readJsonFile(file))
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

  function save(next: Session) {
    writeJsonAtomic(file, next, { mode: 0o600 })
    session = next
  }

  function snapshot(): AccountStatus {
    if (flow?.pending) return flow.pending
    const failure = error ? { error } : {}
    if (session) return { state: 'signed_in', email: session.email, joined: session.joined, ...failure }
    return { state: reauth ? 'reauth_required' : 'signed_out', ...failure }
  }

  function cancelFlow() {
    flow?.abort.abort()
    flow = undefined
  }

  async function refresh() {
    const previous = session
    if (shutdown.signal.aborted || !previous || previous.expiresAt > now() + REFRESH_LEAD_MS) return
    // Retire the old credential on disk before sending it, including across daemon restarts.
    try { rmSync(file, { force: true }) }
    catch { error = 'account_storage_failed'; return }
    session = undefined
    rotating = true
    try {
      const next = await client.refresh(previous.refreshToken)
      if (next.accountId !== previous.accountId || next.refreshToken === previous.refreshToken || next.expiresAt <= now()) {
        throw new Error('account_refresh_invalid')
      }
      save({ ...previous, ...next })
    } catch {
      // Any uncertain rotation outcome is terminal. The old credential is already gone.
      reauth = true
      error = undefined
    } finally { rotating = false }
  }

  function refreshDue() {
    const current = session
    if (shutdown.signal.aborted || !current) return operations
    const time = now()
    if (current.expiresAt > time + REFRESH_LEAD_MS && (current.email || nextProfileAt > time)) return operations
    return serialize(async () => {
      await refresh()
      await loadEmail()
    })
  }

  async function joinComputer(current: Session) {
    try {
      await client.join(current.accessToken, current.accountId)
    } catch {
      error = 'account_join_failed'
      return
    }
    try {
      save({ ...current, joined: true })
      error = undefined
    } catch {
      error = 'account_storage_failed'
    }
  }

  async function loadEmail() {
    const current = session
    if (shutdown.signal.aborted || !current || current.email || now() < nextProfileAt) return
    nextProfileAt = now() + PROFILE_RETRY_MS
    try {
      const email = await client.email(current.accessToken, current.accountId)
      save({ ...current, email })
    } catch { /* The login and join results are independent of the profile lookup. */ }
  }

  async function poll(active: Flow, code: string, interval: number, expiresAt: number) {
    let failure: AccountError = 'account_unavailable'
    try {
      for (;;) {
        await wait(Math.max(0, Math.min(interval, expiresAt - now())), active.abort.signal)
        if (flow !== active) return
        if (now() >= expiresAt) {
          failure = 'account_login_expired'
          return
        }

        let issued
        try { issued = await client.poll(code, active.abort.signal) }
        catch (err) {
          switch (serviceCode(err)) {
            case 'slow_down': interval += 5000; continue
            case 'authorization_pending': continue
            case 'expired_token': failure = 'account_login_expired'; return
            case 'access_denied': failure = 'account_login_denied'; return
            default: return
          }
        }
        await serialize(async () => {
          if (flow !== active) return
          const initial = { ...issued, joined: false }
          try { save(initial) }
          catch { failure = 'account_storage_failed'; return }
          reauth = false
          nextProfileAt = 0
          await joinComputer(initial)
          await loadEmail()
        })
        return
      }
    } catch { /* Cancellation or a local failure. */ }
    finally {
      if (flow === active) {
        flow = undefined
        if (!session) error = failure
      }
    }
  }

  return {
    async status() {
      // Pending remains visible until the first join attempt settles.
      if (!flow) await refreshDue()
      return snapshot()
    },
    async login(): Promise<AccountStatus> {
      if (session || rotating) await refreshDue()
      if (session || shutdown.signal.aborted) return snapshot()
      cancelFlow()
      error = undefined
      const active: Flow = { abort: new AbortController() }
      flow = active
      try {
        const code = await client.code(active.abort.signal)
        if (flow !== active) return snapshot()
        const { userCode, verificationUri, expiresAt } = code
        active.pending = { state: 'pending', userCode, verificationUri, expiresAt }
        void poll(active, code.deviceCode, code.interval, expiresAt)
      } catch {
        if (flow === active) {
          flow = undefined
          error = 'account_unavailable'
        }
      }
      return snapshot()
    },
    cancel(): AccountStatus {
      cancelFlow()
      return snapshot()
    },
    join() {
      return serialize(async () => {
        await refresh()
        if (session && !session.joined) await joinComputer(session)
        await loadEmail()
        return snapshot()
      })
    },
    logout() {
      cancelFlow()
      return serialize(async () => {
        const previous = session
        try { rmSync(file, { force: true }) }
        catch { error = 'account_storage_failed'; return snapshot() }
        session = undefined
        reauth = false
        error = undefined
        if (previous) {
          try { await client.logout(previous.accessToken) } catch { /* Best effort. */ }
        }
        return snapshot()
      })
    },
    refreshDue,
    async stop() {
      cancelFlow()
      shutdown.abort()
      await operations
    },
  }
}

export type Account = ReturnType<typeof makeAccount>
