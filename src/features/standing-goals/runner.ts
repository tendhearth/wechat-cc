import { performance } from 'node:perf_hooks'
import { log } from '../../lib/log'
import { ROUND_MS, type GoalRound, type GoalRow, type makeGoalStore, type Settlement } from './store'

/** A driver must only return a result once its writer has exited. Recovery is by the same durable request ID. */
export interface StandingGoalDriver {
  readonly provider: 'claude' | 'codex'
  admit(goal: GoalRow): boolean
  run(goal: GoalRow, round: GoalRound, signal: AbortSignal, expires: number): Promise<Settlement>
  recover(round: GoalRound): Promise<Settlement | 'unaccepted' | 'unknown'>
}

export function makeGoalRunner(o: {
  store: ReturnType<typeof makeGoalStore>
  enabled(): boolean
  owner(): string | null
  idle(manual?: boolean): Promise<boolean>
  checkReady?(goal: GoalRow): boolean
  driver(goal: GoalRow): StandingGoalDriver | undefined
  now(): number
  notify?(goal: GoalRow, round: GoalRound): void
}) {
  let stopped = false
  let ticking: Promise<void> | undefined
  let running: {round: GoalRound; abort: AbortController; done: Promise<void>} | undefined
  const current = (round: GoalRound) => {
    const g = o.store.row(round.goal_id)
    return g && g.version === round.version && g.state === 'running' && g.owner === o.owner() ? g : null
  }

  function finish(round: GoalRound, result: Settlement) {
    if (!o.store.settle(round, result)) return
    const goal = o.store.row(round.goal_id)
    if (o.enabled() && goal?.version === round.version && goal.reason && ['decision','review','achieved','paused'].includes(goal.state)) o.notify?.(goal, round)
  }

  function interrupt() {
    if (running && (!current(running.round) || !o.enabled())) running.abort.abort()
  }

  function refreshCheckGates() {
    o.store.expireChecks(goal => o.enabled() && !!o.checkReady?.(goal))
    interrupt()
  }

  async function stopWhenDisabled() {
    if (o.enabled()) return
    o.store.expireDecisions(null, true)
    refreshCheckGates()
    if (running) {
      running.abort.abort()
      await running.done
    }
  }

  async function settleRecovered(round: GoalRound, driver?: StandingGoalDriver) {
    const goal = o.store.row(round.goal_id)
    const found = goal && o.store.definition(goal).checkCommand
      ? 'unknown' : await driver?.recover(round).catch(() => 'unknown')
    if (!o.enabled() || stopped) return false
    if (round.reconcile_required || !found || found === 'unknown' || (typeof found === 'object' && found.outcome === 'uncertain')) {
      o.store.recordUncertain(round, typeof found === 'object' ? found : undefined)
      return false
    }
    if (typeof found === 'object') {
      finish(round, found)
      return true
    }
    if (found === 'unaccepted' && !current(round)) {
      o.store.settle(round, {outcome: 'stopped'})
      return true
    }
    return found === 'unaccepted'
  }

  function dispatch(g: GoalRow, round: GoalRound, driver: StandingGoalDriver) {
    const abort = new AbortController()
    const remaining = Math.max(0, round.started_at + ROUND_MS - o.now())
    const expires = performance.now() + remaining
    const manual = o.store.checkSettings(g).checkRequested !== undefined
    const checkReady = () => !manual || o.checkReady?.(g)
    const timeLimit = Symbol('standing goal round timeout')
    const timer = setTimeout(() => abort.abort(timeLimit), remaining)
    const done = Promise.resolve().then(async () => {
      const canSend = o.enabled() && current(round) && driver.admit(g) && checkReady() && await o.idle(manual)
        && (o.store.definition(g).deadline ?? Infinity) > o.now()
      if (!canSend || abort.signal.aborted || !o.enabled() || !current(round) || !driver.admit(g) || !checkReady()) {
        o.store.settle(round, {outcome: 'stopped', reason: '开工前条件变了。这一轮已停。'})
        return
      }
      let result = await driver.run(g, round, abort.signal, expires)
      if (abort.signal.aborted && result.outcome !== 'uncertain' && !(result.checkTimedOut && abort.signal.reason === timeLimit)) {
        result = {...result, outcome: 'stopped', reason: '这一轮已停，改动留在工作区。'}
      }
      if ((result.checked || result.checkProposal) && (!o.enabled() || !current(round) || !o.checkReady?.(g))) {
        result = {outcome:'stopped', localStamp:result.localStamp, reason:'指定检查的运行条件变了。这一轮已停。'}
      }
      if (result.outcome === 'uncertain') {
        o.store.recordUncertain(round, result)
        const fresh = o.store.row(g.id)
        if (fresh?.version === round.version) o.store.reason(fresh, 'paused', '还没确认执行者已退出。工作区留待核对。')
      } else {
        finish(round, result)
      }
    }).catch(() => {
      o.store.recordUncertain(round)
      const fresh = o.store.row(g.id)
      if (fresh?.version === round.version) o.store.reason(fresh, 'paused', '没拿到这一轮的回执。工作区留待核对。')
    }).finally(() => {
      clearTimeout(timer)
      running = undefined
    })
    running = {round, abort, done}
  }

  async function tickOnce() {
    if (stopped || !o.enabled()) return
    o.store.expireDecisions(o.owner())
    refreshCheckGates()
    if (running) {
      const goal = current(running.round)
      const manual = !!goal && o.store.checkSettings(goal).checkRequested !== undefined
      if (!goal || !o.driver(goal)?.admit(goal) || (manual && !o.checkReady?.(goal)) || !await o.idle(manual) || (o.store.definition(goal).deadline ?? Infinity) <= o.now()) running?.abort.abort()
      return
    }
    const pending = o.store.active()
    if (pending) {
      const goal = o.store.row(pending.goal_id)
      if (!goal || goal.owner !== o.owner()) return
      const driver = o.driver(goal)
      if (!await settleRecovered(pending, driver)) {
        const fresh = current(pending)
        if (fresh && o.enabled() && !stopped) o.store.reason(fresh, 'paused', '重启后没找到可确认的回执。工作区留待核对。')
        return
      }
      if (!o.store.active()) return
      if (o.now() >= pending.started_at + ROUND_MS) {
        o.store.settle(pending, {outcome: 'stopped', reason: '重启时这一轮已过时限。'})
        return
      }
      if (driver && current(pending) && o.enabled() && driver.admit(goal) && await o.idle(o.store.checkSettings(goal).checkRequested !== undefined) && !stopped && current(pending) && o.enabled()) {
        dispatch(goal, pending, driver)
      }
      return
    }
    const owner = o.owner()
    if (!owner || !o.enabled()) return
    const candidates = o.store.candidates(owner, o.now()).filter(goal => {
      if ((o.store.definition(goal).deadline ?? Infinity) > o.now()) return true
      o.store.reason(goal, 'ended', '到截止时间了。现有改动和记录都留着。')
      return false
    })
    if (!candidates.length) return
    // An explicit check can run while the owner is present, within the same machine slot and budget.
    const manual = candidates.filter(goal => o.store.checkSettings(goal).checkRequested !== undefined)
    const manualIds = new Set(manual.map(goal => goal.id))
    for (const goal of [...manual, ...candidates.filter(goal => !manualIds.has(goal.id))]) {
      const requested = manualIds.has(goal.id)
      if (requested && !o.checkReady?.(goal)) {
        o.store.reason(goal, 'paused', '指定检查尚未准入。请核对现有证据。')
        continue
      }
      if (!await o.idle(requested) || stopped || !o.enabled() || owner !== o.owner()) continue
      const driver = o.driver(goal)
      if (!driver || (goal.executor && goal.executor !== driver.provider)) continue
      if (!driver.admit(goal)) continue
      const round = o.store.claim(goal, driver.provider)
      if (round) { dispatch(goal, round, driver); return }
    }
  }
  return {
    interrupt, refreshCheckGates, stopWhenDisabled,
    writerActive: (round: GoalRound) => running?.round.request_id === round.request_id,
    tick() {
      if (!o.enabled()) return stopWhenDisabled()
      if (!ticking) ticking = tickOnce().catch(() => log('GOALS', '目标暂未能核对，下次再看。')).finally(() => { ticking = undefined })
      return ticking
    },
    async stop() {
      stopped = true
      running?.abort.abort()
      await ticking
      await running?.done
    },
    drain: async () => { await running?.done },
  }
}
