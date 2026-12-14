import type { GoalDetail, StandingGoal } from '@wechat-cc/protocol'
import { BackendError } from './types'
import type { GoalBackend, GoalFixtureScenario } from './types'

export function demoGoals(now: () => number) {
  const goals = new Map<string, GoalDetail & {goal: StandingGoal}>()
  const receipts = new Map<string, StandingGoal>()
  let fixture: GoalFixtureScenario | undefined
  let conflict = false
  const project = 'Portfolio'
  const timeZone = 'America/Los_Angeles'
  const definition = (understanding: string) => ({
    understanding, title:understanding.slice(0,40), conditions:[] as string[], roundsPerDay:2, scope:'.', deadline:null,
  })
  const make = (id: number, original: string): StandingGoal => ({
    id, matterId:`demo-goal-${id}`, original, definition:definition(original), source:'app', projectId:'portfolio',
    version:1, state:'queued', reason:'CC 还不能自己动手，先帮你记着。', reconcileRequestId:null,
    timeZone, baseline:null, workspace:null, remainingToday:2, nextAt:now(),
  })
  function reset() { goals.clear(); receipts.clear(); fixture = undefined; conflict = false }
  function seed(scenario: typeof fixture) {
    reset()
    fixture = scenario
    if (!scenario || scenario === 'create') return
    const approving = scenario === 'approve'
    conflict = scenario === 'edit'
    const goal = make(1, 'Make the home page fit a small screen')
    goal.definition.conditions = ['No side scrolling at 390 px']
    if (approving || scenario === 'check') {
      goal.state = 'decision'
      goal.reason = null
    }
    if (scenario === 'check') {
      const command = 'bun test web/'
      goal.definition.checkCommand = command
      goal.checkProposal = {
        command, fingerprint:'a'.repeat(64), inputSha256:'b'.repeat(64), runtimeSha256:'c'.repeat(64),
        files:[{path:'web', sha256:'d'.repeat(64)}],
      }
    }
    goals.set(goal.matterId, {goal, project, ...(approving ? {
      decision:{roundRequestId:'demo-goal-round-1', fingerprint:'demo-fingerprint', path:'README.md', expiresAt:now()+30*60_000},
    } : {})})
  }
  const backend: GoalBackend = {
    async list({state}) {
      return {goals:[...goals.values()].map(({goal}) => ({
        id:goal.id, matterId:goal.matterId, title:goal.definition.title, project, state:goal.state, reason:goal.reason, updatedAt:now(),
      })).filter(g => !state || state === g.state), nextCursor:null}
    },
    async read(matterId) { return goals.get(matterId) ?? {goal:null} },
    async draft(original) {
      return {original, definition:definition(original), project, projectId:'portfolio', executorReady:false, timeZone}
    },
    async write(attempt) {
      const requestId = attempt.body.requestId
      const saved = receipts.get(requestId)
      if (saved) return saved
      if (attempt.kind === 'create') {
        const goal = {...make(goals.size+1, attempt.body.original), definition:attempt.body.definition}
        goals.set(goal.matterId,{goal, project})
        receipts.set(requestId,goal)
        return goal
      }
      const current = goals.get(`demo-goal-${attempt.body.id}`)
      if (!current) throw new BackendError('not_found')
      const version = current.goal.version + 1
      if (attempt.kind === 'update' && conflict) {
        conflict = false
        goals.set(current.goal.matterId,{...current,goal:{...current.goal,version, definition:{...current.goal.definition, understanding:'Keep the main button in view'}}})
        throw new BackendError('goal_version_conflict')
      }
      if (attempt.body.expectedVersion !== current.goal.version) throw new BackendError('goal_version_conflict')
      const goal = {...current.goal,version}
      if (attempt.kind === 'update') goal.definition = {...goal.definition,...attempt.body.patch}
      if (attempt.kind === 'control') {
        if (attempt.body.action === 'approve-check') {
          if (!goal.checkProposal || goal.checkProposal.fingerprint !== attempt.body.fingerprint) throw new BackendError('goal_decision_stale')
          delete goal.checkProposal
          goal.reason = 'Check queued.'
        }
        goal.state = {pause:'paused',resume:'queued',end:'ended',check:'queued','approve-check':'queued'}[attempt.body.action] as StandingGoal['state']
      }
      if (attempt.kind === 'decide') {
        if (current.decision?.roundRequestId !== attempt.body.roundRequestId || current.decision.fingerprint !== attempt.body.fingerprint) throw new BackendError('goal_decision_stale')
        goal.state = attempt.body.decision === 'allow' ? 'queued' : 'paused'
        goal.reason = attempt.body.decision === 'allow' ? 'Allowed once.' : 'Declined. The goal is paused.'
      }
      goals.set(goal.matterId,{goal,project})
      receipts.set(requestId,goal)
      return goal
    },
    async receipt(attempt) { return receipts.get(attempt.body.requestId) ?? null },
  }
  return {backend, seed, reset, enabled: () => !!fixture}
}
