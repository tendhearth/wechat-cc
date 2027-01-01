/**
 * Lifecycle dep builder — 6 lifecycle deps (companion×2, guard, sessions, ilink, polling) + startup.
 * Pure field mapping, no business logic.
 */
import type { Db } from '../../lib/db'
import type { IlinkAccount } from '../ilink-glue'
import { makePermissionAnswer } from '../permission-answer'
import type { WechatContacts, WechatPermissions, WechatPolling } from '../../ports/wechat'
import type { Bootstrap } from '../bootstrap'
import type { CompanionPushDeps, CompanionIntrospectDeps, CompanionIngestDeps } from '../../features/companion'
import type { SchedulerDeps } from '../guard/scheduler'
import type { SessionsLifecycleDeps } from '../sessions-lifecycle'
import type { IlinkLifecycleDeps } from '../ilink-lifecycle'
import type { PollingDeps } from '../polling-lifecycle'
import type { StartupSweepDeps } from '../startup-sweeps'
import { loadCompanionConfig } from '../../lib/companion-config'
import { loadGuardConfig } from '../../lib/guard-config'
import { findBx } from '../guard/bx'
import { makeNetworkSuspendController } from '../guard/pause-policy'
import { classifyWith } from '../../lib/network-gate'
import { parseUpdates } from '../poll-loop'
import { writeHeartbeat, HEARTBEAT_FILE } from '../single-instance'
import { join } from 'node:path'
import { makeHeartbeatStore } from '../../adapters/store/connection-heartbeat'
import { makeSessionStateStore } from '../../adapters/store/session-state'
import type { TickBodies } from './tick-bodies'

export interface LifecycleDepsOpts {
  handOnly?: boolean
  stateDir: string
  db: Db
  /** 拉消息与关机冲盘(polling / ilink 两个生命周期)、拉消息时给对方起名字。 */
  ilink: WechatPolling & Pick<WechatContacts, 'resolveUserName'> & Pick<WechatPermissions, 'handlePermissionReply'>
  accounts: IlinkAccount[]
  boot: Bootstrap
  dangerously: boolean
  log: (tag: string, line: string, fields?: Record<string, unknown>) => void
  /** 网络守护运行时(2026-10-02):后台 tick 不安全就跳过;probe 来源连续两次不安全时暂停需要保护的工作台执行者。 */
  guardRuntime?: import('../guard/runtime').GuardRuntime
  workbench?: Pick<import('../../features/workbench').WorkbenchService, 'suspendForNetwork' | 'resumeFromNetwork' | 'stopSuspendedForNetwork'>
  /** 多机 Hub 主备(Wave 3.5):备机 / fenced / App 已接管但仍在微信宽限期时开机不自动拉微信。 */
  hubHa?: Pick<import('../hub-ha').HubHaRuntime, 'shouldHoldWechatAtStartup'>
  /**
   * Optional override for both push + introspect scheduler intervals.
   * When set, both schedulers use this value instead of their defaults.
   * Eval harness passes `1_000_000_000` (≈11.5 days; jitter-safe under
   * setTimeout's int32 cap) to suppress auto-fire.
   */
  schedulerIntervalMs?: number
}

export function buildLifecycleDeps(opts: LifecycleDepsOpts, ticks: TickBodies, speech?: import('../speech/policy').SpeechPolicy, notebookTick?: () => Promise<void>): {
  companionPushDeps: CompanionPushDeps
  companionIntrospectDeps: CompanionIntrospectDeps
  companionIngestDeps: CompanionIngestDeps
  guardDeps: SchedulerDeps
  sessionsDeps: SessionsLifecycleDeps
  ilinkDeps: IlinkLifecycleDeps
  pollingDeps: Omit<PollingDeps, 'runPipeline'>
  startupDeps: StartupSweepDeps
} {
  const { stateDir, db, ilink, accounts, boot, dangerously, log } = opts
  // 后台 tick 的网络闸门(2026-10-02):不安全就安静跳过一拍(同一段不安全期只记一行日志),不重试。
  // 已经在跑的任务(主人 2026-10-03,pause-policy.ts):bx 来源从不停 / 不暂停;probe 来源连续两次不安全 ⇒
  // 冻住需要保护的工作台执行者(冻不住的退回停)、关掉需要保护的对话会话;读到安全 ⇒ 放开;到顶 ⇒ 按收工停下。
  const suspender = makeNetworkSuspendController({
    maxSuspendMs: () => loadGuardConfig(stateDir).max_suspend_minutes * 60_000,
    isEnabled: () => loadGuardConfig(stateDir).enabled,
    log,
    suspend: () => {
      const gate = opts.guardRuntime?.gate
      // 评审 #193 P1-1:按这条在跑的会话实际连到的目标判,不按任务记录的模型 / 此刻的配置。
      const r = opts.workbench?.suspendForNetwork((run) => {
        const cls = classifyWith(gate, run.target)
        return cls.protected ? `VPN 探测连续两次失败，这个任务用到 ${cls.label}。` : null
      })
      void r?.then(
        result => log('GUARD', `suspended ${result.suspended} protected workbench run(s); stopped ${result.stopped} that cannot be suspended`),
        error => log('GUARD', `suspendForNetwork failed: ${error instanceof Error ? error.message : String(error)}`),
      )
      // 对话会话:常驻会话的回合计时 / 回复送达 / 会话锁都在协调器里,冻住它不是单轮安全的 ⇒ 仍然关
      // (下一条消息按原生会话续上)。只关需要保护的;和工作台同一个时刻(probe 两次)、同一条规矩(bx 不动)。
      void boot.sessionManager.shutdownProtected().then(
        n => log('GUARD', `closed ${n} protected chat session(s)`),
        err => log('GUARD', `sessionManager.shutdownProtected failed: ${err instanceof Error ? err.stack || err.message : String(err)}`),
      )
    },
    resume: () => {
      const n = opts.workbench?.resumeFromNetwork() ?? 0
      log('GUARD', `resumed ${n} suspended workbench run(s)`)
    },
    stopSuspended: (message) => {
      const n = opts.workbench?.stopSuspendedForNetwork(message) ?? 0
      log('GUARD', `stopped ${n} workbench run(s) after the suspension cap`)
    },
  })
  const gated = (name: string, fn: () => Promise<void>) => opts.guardRuntime ? opts.guardRuntime.skipWhenUnsafe(name, fn) : fn

  // Heartbeat store — single instance shared for the lifetime of the daemon.
  // Backed by the same db handle as all other stores.
  const heartbeatStore = makeHeartbeatStore(db)
  // Same db handle / same session_state table the passive -14 path and the
  // doctor's expiredBots read — used to self-heal (clear) on a successful poll.
  const sessionStateStore = makeSessionStateStore(db)

  // Single combined gate — one config read answers both enabled +
  // not-snoozed, avoiding the prior two-call pattern that loaded
  // config twice and could race state changes between the reads.
  const shouldRun = () => {
    const cfg = loadCompanionConfig(stateDir)
    if (!cfg.enabled) return false
    const s = cfg.snooze_until
    if (s && Date.parse(s) > Date.now()) return false
    return true
  }

  // Ingestion has its own gate: the master companion gate PLUS an independent
  // off-switch (silent maintenance vs proactive push), still honoring snooze.
  const shouldRunIngest = () => {
    const cfg = loadCompanionConfig(stateDir)
    if (!cfg.enabled) return false
    if (cfg.ingest_enabled === false) return false
    const s = cfg.snooze_until
    if (s && Date.parse(s) > Date.now()) return false
    return true
  }

  const pushTick = gated('companion.push', () => ticks.pushTick())
  const onPushTick = async () => {
    await Promise.all([
      pushTick(),
      notebookTick?.().catch(() => {}),
    ])
  }

  return {
    // holdBusy (spec 2026-08-11 §2, Task 6) — same busy-registry instance
    // the self-restart idle check reads (boot.holdBusy / busyRegistry.hold
    // in bootstrap/index.ts), forwarded to all three companion schedulers
    // so a running tick can't be misjudged as idle.
    companionPushDeps: { shouldRun, log, onTick: notebookTick ? onPushTick : pushTick, intervalMs: opts.schedulerIntervalMs, holdBusy: boot.holdBusy },
    companionIntrospectDeps: { shouldRun, log, onTick: gated('companion.introspect', () => ticks.introspectTick()), intervalMs: opts.schedulerIntervalMs, holdBusy: boot.holdBusy,
      lastRunAt: () => { const at = Date.parse(loadCompanionConfig(stateDir).last_introspect_at ?? ''); return Number.isFinite(at) ? at : null } },
    companionIngestDeps: { shouldRun: shouldRunIngest, log, onTick: gated('companion.ingest', () => ticks.ingestTick()), intervalMs: opts.schedulerIntervalMs, holdBusy: boot.holdBusy },
    guardDeps: {
      pollMs: 30_000,
      isEnabled: () => loadGuardConfig(stateDir).enabled,
      probeUrl: () => loadGuardConfig(stateDir).probe_url,
      ipifyUrl: () => loadGuardConfig(stateDir).ipify_url,
      // 装了 bx 就只认 bx(2026-10-02);没装走 ipify+探测。guard.json signal_source='probe'
      // (装着 bx、实际在用别的 VPN)⇒ 装了也走探测。
      findBx: () => (loadGuardConfig(stateDir).signal_source === 'probe' ? null : findBx()),
      log,
      // 已经在跑的任务:见上面 suspender(pause-policy.ts)。网络翻转本身不再关对话会话 ——
      // 那是 bx 来源也会触发的,而 bx 来源从不停在跑的东西(主人 2026-10-03)。
      onReading: (s) => suspender.observe(s),
    },
    sessionsDeps: {
      sessionManager: boot.sessionManager,
      sessionStore: boot.sessionStore,
      conversationStore: boot.conversationStore,
    },
    ilinkDeps: { ilink: { flush: () => ilink.flush() } },
    pollingDeps: {
      handOnly: opts.handOnly,
      stateDir,
      accounts,
      ...(opts.hubHa?.shouldHoldWechatAtStartup() ? { holdAllAtStartup: true } : {}),
      ilink: {
        getUpdates: (id, base, tok, sb) =>
          ilink.getUpdatesForLoop(id, base, tok, sb ?? '') as ReturnType<PollingDeps['ilink']['getUpdates']>,
      },
      parse: parseUpdates,
      resolveUserName: (cid) => ilink.resolveUserName(cid),
      // 主人对拍板卡的「y / n」一到就消费(和命令表里 permission-reply 那一条同一个函数),不排在等拍板的那一轮后面;
      // 没消费(待批已经没了)⇒ 回 false,poll loop 把它当普通消息排队。
      consumePermissionAnswer: makePermissionAnswer({ ilink, log }),
      log,
      // Daemon-health heartbeat: each successful poll round-trip stamps the
      // file the instance lock reads, so a wedged/half-started daemon (poll
      // loop stalled or never started) lets it go stale and becomes
      // stealable instead of holding the lock as a dead placeholder.
      onPollCycle: () => writeHeartbeat(join(stateDir, HEARTBEAT_FILE)),
      recordHeartbeat: heartbeatStore.recordOk.bind(heartbeatStore),
      clearExpired: (id: string) => sessionStateStore.clear(id),
      // Connection-health (Task 7) — routes each poll round-trip's outcome
      // through boot.health's onSuccess/onFailure, which drives the two-state
      // machine, the incident store, and (log-only for now) notifications.
      health: {
        recordSuccess: (dep) => boot.health.onSuccess(dep),
        recordFailure: (dep, err) => boot.health.onFailure(dep, err),
      },
    },
    startupDeps: {
      stateDir, db, log,
      accountCount: accounts.length,
      dangerously,
      runIntrospectOnce: ticks.introspectTick,
      ...(speech ? { speech } : {}),
    },
  }
}
