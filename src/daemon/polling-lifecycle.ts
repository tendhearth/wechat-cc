import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import type { Lifecycle } from '../lib/lifecycle'
import { startLongPollLoops, parseUpdates, type RawUpdate } from './poll-loop'
import type { InboundMsg } from '../domain/prompt-format'
import { loadAllAccounts, type IlinkAccount } from './ilink-glue'
import type { PipelineRun } from './inbound/types'
import { writeFileAtomic } from '../lib/json-file'

export interface PollingDeps {
  /** 只当手时，即使又绑了账号或收到接管信号，也不拉微信。 */
  handOnly?: boolean
  stateDir: string
  accounts: IlinkAccount[]
  ilink: {
    getUpdates(accountId: string, baseUrl: string, token: string, syncBuf?: string): Promise<{
      updates?: RawUpdate[]
      sync_buf?: string
      expired?: boolean
    }>
  }
  parse: typeof parseUpdates
  resolveUserName(chatId: string): string | undefined
  log: (tag: string, line: string) => void
  runPipeline: PipelineRun
  /** Fired after each successful poll round-trip — main.ts stamps the
   *  daemon-health heartbeat the instance lock reads. See poll-loop.ts. */
  onPollCycle?: () => void
  /** Optional — record a heartbeat on each successful poll. */
  recordHeartbeat?: (accountId: string, iso: string) => void
  /** Optional — clear a stale expired marker on each successful poll. */
  clearExpired?: (accountId: string) => void
  /**
   * Connection-health reporting (Task 7) — forwarded straight through to
   * startLongPollLoops' own `health` dep. Optional: omitting it disables
   * health tracking for wechat polling (e.g. tests that don't care).
   */
  health?: {
    recordSuccess(dep: 'wechat'): void
    recordFailure(dep: 'wechat', err: unknown): void
  }
  /**
   * 试着把这条入站当成对一张待批拍板卡的回答当场消费(daemon/permission-answer.ts),消费了回 true。给了 ⇒ poll loop
   * 不再整轮内联,回答一到就放开在等它的那一轮;没消费的照普通消息排队(poll-loop.ts 的 fastLane)。
   */
  consumePermissionAnswer?: (msg: InboundMsg) => boolean | Promise<boolean>
  /**
   * 多机 hub 主备(hub-ha)说这台开机时不该拉微信:备机 / fenced(微信在别的机器上),或接管来的主机还在微信接管窗口里
   * (旧主机可能还活着,ilink 会把会话交给最新那个拉消息的,抢早了就把它挤下线)。true ⇒ 一个账号都不起;
   * 之后经 `reconcile()`(接管微信面 / 主人 takeover)再起。缺省 ⇒ 照旧。
   */
  holdAllAtStartup?: boolean
}

export interface PollingLifecycle extends Lifecycle {
  reconcile(): Promise<void>
  /** Used by admin commands (`/health` cleanup of expired bot sessions). */
  stopAccount(accountId: string): Promise<void>
  /**
   * Stop AND await full unwind for one account — caller can be sure
   * the loop's resources (sockets, file handles) are released before
   * proceeding with destructive followups (e.g. rmSync of account dir).
   */
  stopAccountAndWait(accountId: string): Promise<void>
  /** Returns currently-running account ids. */
  running(): string[]
  /** Add a freshly-bound account to the polling loop without restart. */
  addAccount(account: IlinkAccount): void
  /**
   * 开机时该拉消息的账号数(多设备账号待命不算)和实际起了循环的数。`self deploy` 的健康门比这两个数:
   * 起的少于该起的 ⇒ 这一版没把拉消息接上。之后账号过期自己停的循环不影响 started(那不是部署的错)。
   */
  bootSummary(): { eligible: number; started: number }
}

export function registerPolling(deps: PollingDeps): PollingLifecycle {
  let stopped = false
  const inboxDir = join(deps.stateDir, 'inbox')
  mkdirSync(inboxDir, { recursive: true })

  // Multi-device accounts (shared via `account export/import`, marked by a
  // `.multidevice` file — see account-transfer.ts) start in STANDBY, not
  // polling. Otherwise a reboot of an idle machine would silently steal the
  // live session from the machine you're actually using (startup polls
  // unconditionally → ilink hands the newest poller the session). They
  // activate explicitly via `account takeover` (SIGUSR1 → reconcile), matching
  // the "switch to the machine you're at" model. Single-device accounts
  // (never shared) auto-poll as before.
  let startupAccounts: IlinkAccount[]
  if (deps.handOnly) {
    startupAccounts = []
  } else if (deps.holdAllAtStartup === true) {
    startupAccounts = []
    if (deps.accounts.length > 0) {
      deps.log('POLL', `holding ${deps.accounts.length} account(s) at startup (hub-ha standby/fenced/awaiting WeChat takeover)`)
    }
  } else {
    startupAccounts = deps.accounts.filter(
      a => !existsSync(join(deps.stateDir, 'accounts', a.id, '.multidevice')),
    )
    const heldBack = deps.accounts.length - startupAccounts.length
    if (heldBack > 0) {
      deps.log('POLL', `${heldBack} multi-device account(s) in standby at startup — run \`account takeover\` to drive a bot from this machine`)
    }
  }

  const handle = startLongPollLoops({
    accounts: startupAccounts,
    ilink: deps.ilink,
    parse: deps.parse,
    resolveUserName: deps.resolveUserName,
    log: deps.log,
    ...(deps.onPollCycle ? { onPollCycle: deps.onPollCycle } : {}),
    ...(deps.consumePermissionAnswer ? { fastLane: deps.consumePermissionAnswer } : {}),
    // Persist the advanced ilink poll cursor so a daemon restart resumes from
    // where it left off instead of replaying ilink's unacked backlog (each
    // replay re-runs the agent + re-sends a fallback that ilink rejects with
    // errcode=-2). The poll loop only fires this on an actual cursor change.
    // Atomic write (tmp + rename) so a crash can't leave a truncated cursor.
    onSyncBuf: (accountId, syncBuf) => {
      try {
        const acctDir = join(deps.stateDir, 'accounts', accountId)
        if (!existsSync(acctDir)) return
        const dest = join(acctDir, 'sync_buf')
        writeFileAtomic(dest, syncBuf, { mode: 0o600 })
      } catch (err) {
        deps.log('POLL', `sync_buf persist failed for ${accountId}: ${err instanceof Error ? err.message : err}`)
      }
    },
    recordHeartbeat: deps.recordHeartbeat,
    clearExpired: deps.clearExpired,
    ...(deps.health ? { health: deps.health } : {}),
    onInbound: async (msg) => {
      // CSPRNG-backed 8-char hex; Math.random().toString(16).slice(2,10) can
      // return shorter strings for round-binary outputs (0.5 → "0.8" → "8").
      const requestId = randomBytes(4).toString('hex')
      await deps.runPipeline({
        msg,
        receivedAtMs: Date.now(),
        requestId,
      })
    },
  })

  const boot = { eligible: startupAccounts.length, started: handle.running().length }
  return {
    name: 'polling',
    stop: async () => {
      if (stopped) return
      stopped = true
      await handle.stop()
    },
    reconcile: async () => {
      // Mirror stop()'s guard — a reconcile racing/after shutdown (SIGUSR1
      // takeover, a queued reconcile) would otherwise addAccount() on the
      // already-stopped handle, spinning a poll loop nothing will ever stop
      // (leaked sockets + multi-device session theft past shutdown).
      if (stopped || deps.handOnly) return
      const latest = await loadAllAccounts(deps.stateDir)
      const known = new Set(handle.running())
      const fresh = latest.filter(a => !known.has(a.id))
      if (fresh.length === 0) {
        deps.log('RECONCILE', 'no new accounts')
        return
      }
      for (const a of fresh) handle.addAccount(a)
      deps.log('RECONCILE', `picked up ${fresh.length} new account(s): ${fresh.map(a => a.id).join(', ')}`)
    },
    stopAccount: (id) => { handle.stopAccount(id); return Promise.resolve() },
    stopAccountAndWait: (id) => handle.stopAccountAndWait(id),
    running: () => handle.running(),
    addAccount: (a) => { if (!deps.handOnly) handle.addAccount(a) },
    bootSummary: () => ({ ...boot }),
  }
}
