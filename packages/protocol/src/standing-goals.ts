export interface StandingGoalDefinition {
  title: string
  understanding: string
  conditions: string[]
  deadline: number | null
  roundsPerDay: number
  scope: string
}

export type StandingGoalState = 'queued' | 'running' | 'paused' | 'decision' | 'review' | 'achieved' | 'ended'
export type StandingGoalAction = 'pause' | 'resume' | 'end' | 'reconcile'
export type StandingGoalError = 'invalid_goal' | 'goal_not_found' | 'goal_version_conflict' | 'goal_request_conflict' | 'goal_state_conflict' | 'standing_goals_off'

export interface StandingGoal {
  id: number
  matterId: string
  source: 'wechat' | 'desktop'
  original: string
  projectId: string
  version: number
  state: StandingGoalState
  reason: string | null
  reconcileRequestId: string | null
  definition: StandingGoalDefinition
  timeZone: string
  baseline: string | null
  workspace: string | null
  remainingToday: number
  nextAt: number
}
