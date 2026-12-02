import type { GoalDraft, StandingGoal, StandingGoalAction, StandingGoalDefinition } from '@wechat-cc/protocol'
import type { MatterStore } from '../../ports/matters'
import type { Db } from '../../lib/db'
import { GOAL_LIMIT, GOAL_EXECUTOR_UNAVAILABLE, goalDefinition, GoalError, makeGoalStore, type GoalRow, type GoalRound } from './store'
import { makeGoalRunner, type StandingGoalDriver } from './runner'

export interface GoalServiceOptions {
  db: Db
  matters: MatterStore
  owner(): string | null
  pairedDevice?(id: string, owner: string): boolean
  executorReady?(): boolean
  projects(): {id: string; name: string; path: string; current?: boolean}[]
  resolveProject(id: string): string
  enabled(): boolean
  idle(manual?: boolean): Promise<boolean>
  checkReady?(goal: GoalRow): boolean
  driver(goal: GoalRow, store: ReturnType<typeof makeGoalStore>): StandingGoalDriver | undefined
  notify?(goal: GoalRow, round: GoalRound): void
  now?: () => number
  timeZone?: string
}

export function makeGoalService(o: GoalServiceOptions) {
  const now = o.now ?? Date.now
  const timeZone = o.timeZone ?? new Intl.DateTimeFormat().resolvedOptions().timeZone
  const store = makeGoalStore(o.db, o.matters, now, timeZone)
  const runner = makeGoalRunner({...o, store, now, driver: goal => o.driver(goal, store)})
  function present(goal: StandingGoal): StandingGoal {
    if (!o.enabled()) {
      const pending = store.active()
      if (pending?.goal_id === goal.id && !runner.writerActive(pending)) {
        return {...goal, reason:'目标已关。这一轮的回执要核对。',reconcileRequestId:pending.request_id}
      }
      if (goal.state === 'queued') return {...goal, reason:'目标已关，记录还在。'}
    }
    const row = store.row(goal.id)
    return goal.state === 'queued' && row && !o.driver(row, store) ? {...goal, reason: GOAL_EXECUTOR_UNAVAILABLE} : goal
  }
  function list(owner: string, filter?: Parameters<typeof store.list>[1]) {
    const page = store.list(owner, filter)
    return {...page, goals:page.goals.map(present)}
  }
  function draft(original: unknown, projectId?: unknown): GoalDraft {
    if (!o.enabled()) throw new GoalError('standing_goals_off')
    if (typeof original !== 'string' || !original.trim() || original.length > 4000) throw new GoalError('invalid_goal')
    const text = original.trim()
    const named = /^\[([^\[\]]+)\](.*)$/s.exec(text)
    const projects = o.projects()
    const matches = named ? projects.filter(p => p.name === named[1]) : []
    const selected = text.startsWith('[') ? (matches.length === 1 ? matches[0] : undefined)
      : projectId !== undefined ? projects.find(p => p.id === projectId)
      : projects.find(p => p.current) ?? (projects.length === 1 ? projects[0] : undefined)
    if (!selected) throw new GoalError('goal_project_required')
    const understanding = named ? named[2]!.trim() : text
    if (!understanding) throw new GoalError('invalid_goal')
    return {
      original: text, projectId: selected.id, project: selected.name,
      definition: { title: understanding.slice(0, 40), understanding, conditions: [], deadline: null, roundsPerDay: GOAL_LIMIT, scope: '.' },
      executorReady: o.executorReady?.() === true, timeZone,
    }
  }
  function create(owner: string, source: StandingGoal['source'], input: Record<string, unknown>) {
    if (typeof input.projectId !== 'string' || typeof input.requestId !== 'string' || typeof input.original !== 'string') throw new GoalError('invalid_goal')
    return present(store.create({owner, source, requestId: input.requestId, original: input.original, projectId: input.projectId,
      definition: goalDefinition(input.definition)}, o.resolveProject, o.enabled))
  }
  function mutate(owner: string, input: Record<string, unknown>, change: {action: StandingGoalAction; roundRequestId?: string; fingerprint?: string} | {patch: Partial<StandingGoalDefinition>}) {
    if (typeof input.id !== 'number' || typeof input.expectedVersion !== 'number' || typeof input.requestId !== 'string') throw new GoalError('invalid_goal')
    const goal = store.mutate(owner, input.id, input.expectedVersion, input.requestId, change, o.enabled, runner.writerActive)
    runner.interrupt()
    return present(goal)
  }
  return {
    owner: o.owner, pairedDevice: o.pairedDevice, draft, projects: o.projects, enabled: o.enabled, now, store, runner, create, present, list,
    decide(owner: string, input: Record<string, unknown>) {
      if (typeof input.id !== 'number' || typeof input.expectedVersion !== 'number' || typeof input.requestId !== 'string'
        || typeof input.roundRequestId !== 'string' || typeof input.fingerprint !== 'string'
        || (input.decision !== 'allow' && input.decision !== 'deny')) throw new GoalError('invalid_goal')
      return present(store.decide(owner, input.id, input.expectedVersion, input.requestId, {
        roundRequestId: input.roundRequestId, fingerprint: input.fingerprint, decision: input.decision,
      }, o.enabled))
    },
    update(owner: string, input: Record<string, unknown>) {
      const {patch} = input
      const keys = ['title', 'understanding', 'conditions', 'deadline', 'roundsPerDay', 'scope', 'checkCommand']
      if (!patch || typeof patch !== 'object' || Array.isArray(patch) || !Object.keys(patch).length || Object.keys(patch).some(k => !keys.includes(k))) throw new GoalError('invalid_goal')
      const fields = patch as Record<string, unknown>
      return mutate(owner, input, {patch: Object.fromEntries(keys.filter(k => Object.hasOwn(fields, k)).map(k => [k, fields[k]]))})
    },
    control(owner: string, input: Record<string, unknown>, action: StandingGoalAction) {
      if (action === 'reconcile') {
        if (input.writerExited !== true || typeof input.roundRequestId !== 'string') throw new GoalError('invalid_goal')
        return mutate(owner, input, {action, roundRequestId:input.roundRequestId})
      }
      if (action === 'check' || action === 'approve-check') {
        if (typeof input.id !== 'number' || (action === 'approve-check' && typeof input.fingerprint !== 'string')) throw new GoalError('invalid_goal')
        const row = store.row(input.id)
        if (!row || row.owner !== owner) throw new GoalError('goal_not_found')
        const receipt = typeof input.requestId === 'string' ? store.operationReceipt(owner,row.id,input.requestId) : null
        if (!receipt && !o.checkReady?.(row)) throw new GoalError('goal_state_conflict',store.view(row))
        const goal = mutate(owner,input,{action,...(action === 'approve-check' ? {fingerprint:input.fingerprint as string} : {})})
        void runner.tick()
        return goal
      }
      if (!['pause', 'resume', 'end'].includes(action)) throw new GoalError('invalid_goal')
      return mutate(owner, input, {action})
    },
  }
}

export type GoalService = ReturnType<typeof makeGoalService>
