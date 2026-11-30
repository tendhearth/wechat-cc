import type { StandingGoal, StandingGoalAction, StandingGoalDefinition } from '@wechat-cc/protocol'
import type { MatterStore } from '../../ports/matters'
import type { Db } from '../../lib/db'
import { goalDefinition, GoalError, makeGoalStore, type GoalRow, type GoalRound } from './store'
import { makeGoalRunner, type StandingGoalDriver } from './runner'

export interface GoalServiceOptions {
  db: Db
  matters: MatterStore
  owner(): string | null
  projects(): {id: string; name: string; path: string; current?: boolean}[]
  resolveProject(id: string): string
  enabled(): boolean
  idle(): Promise<boolean>
  driver(goal: GoalRow, store: ReturnType<typeof makeGoalStore>): StandingGoalDriver | undefined
  notify?(goal: GoalRow, round: GoalRound): void
  now?: () => number
  timeZone?: string
}

export function makeGoalService(o: GoalServiceOptions) {
  const now = o.now ?? Date.now
  const store = makeGoalStore(o.db, o.matters, now, o.timeZone ?? new Intl.DateTimeFormat().resolvedOptions().timeZone)
  const runner = makeGoalRunner({...o, store, now, driver: goal => o.driver(goal, store)})
  function create(owner: string, source: StandingGoal['source'], input: Record<string, unknown>) {
    if (typeof input.projectId !== 'string' || typeof input.requestId !== 'string' || typeof input.original !== 'string') throw new GoalError('invalid_goal')
    return store.create({owner, source, requestId: input.requestId, original: input.original, projectId: input.projectId,
      definition: goalDefinition(input.definition)}, o.resolveProject, o.enabled)
  }
  function mutate(owner: string, input: Record<string, unknown>, change: {action: StandingGoalAction} | {patch: Partial<StandingGoalDefinition>}) {
    if (typeof input.id !== 'number' || typeof input.expectedVersion !== 'number' || typeof input.requestId !== 'string') throw new GoalError('invalid_goal')
    const goal = store.mutate(owner, input.id, input.expectedVersion, input.requestId, change)
    runner.interrupt()
    return goal
  }
  return {
    owner: o.owner, projects: o.projects, enabled: o.enabled, now, store, runner, create,
    update(owner: string, input: Record<string, unknown>) {
      const {patch} = input
      const keys = ['title', 'understanding', 'conditions', 'deadline', 'roundsPerDay', 'scope']
      if (!patch || typeof patch !== 'object' || Array.isArray(patch) || !Object.keys(patch).length || Object.keys(patch).some(k => !keys.includes(k))) throw new GoalError('invalid_goal')
      const fields = patch as Record<string, unknown>
      return mutate(owner, input, {patch: Object.fromEntries(keys.filter(k => Object.hasOwn(fields, k)).map(k => [k, fields[k]]))})
    },
    control(owner: string, input: Record<string, unknown>, action: StandingGoalAction) {
      if (!['pause', 'resume', 'end'].includes(action)) throw new GoalError('invalid_goal')
      return mutate(owner, input, {action})
    },
  }
}

export type GoalService = ReturnType<typeof makeGoalService>
