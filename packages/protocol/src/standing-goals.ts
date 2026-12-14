import z from 'zod'

export interface StandingGoalDefinition {
  title: string
  understanding: string
  conditions: string[]
  deadline: number | null
  roundsPerDay: number
  scope: string
  checkCommand?: string | null
}

export type StandingGoalState = 'queued' | 'running' | 'paused' | 'decision' | 'review' | 'achieved' | 'ended'
export type StandingGoalAction = 'pause' | 'resume' | 'end' | 'reconcile' | 'check' | 'approve-check'
export type StandingGoalError = 'invalid_goal' | 'goal_not_found' | 'goal_version_conflict' | 'goal_request_conflict' | 'goal_state_conflict' | 'standing_goals_off' | 'goal_decision_stale' | 'goal_project_required'

export interface StandingGoal {
  id: number
  matterId: string
  source: 'wechat' | 'desktop' | 'app'
  original: string
  projectId: string
  version: number
  state: StandingGoalState
  reason: string | null
  reconcileRequestId: string | null
  definition: StandingGoalDefinition
  checkProposal?: GoalCheckProposal
  timeZone: string
  baseline: string | null
  workspace: string | null
  remainingToday: number
  nextAt: number
}

export const StandingGoalDefinitionSchema: z.ZodType<StandingGoalDefinition> = z.object({
  title: z.string(), understanding: z.string(), conditions: z.array(z.string()),
  deadline: z.number().nullable(), roundsPerDay: z.number(), scope: z.string(), checkCommand: z.string().nullable().optional(),
})
const GoalCheckProposalSchema = z.object({
  command: z.string(), fingerprint: z.string(), inputSha256: z.string(), runtimeSha256: z.string(),
  files: z.array(z.object({path: z.string(), sha256: z.string()})),
})
export type GoalCheckProposal = z.infer<typeof GoalCheckProposalSchema>

export const StandingGoalSchema: z.ZodType<StandingGoal> = z.object({
  id: z.number(), matterId: z.string(), source: z.enum(['wechat', 'desktop', 'app']),
  original: z.string(), projectId: z.string(), version: z.number(),
  state: z.enum(['queued', 'running', 'paused', 'decision', 'review', 'achieved', 'ended']),
  reason: z.string().nullable(), reconcileRequestId: z.string().nullable(),
  definition: StandingGoalDefinitionSchema, checkProposal: GoalCheckProposalSchema.optional(), timeZone: z.string(),
  baseline: z.string().nullable(), workspace: z.string().nullable(),
  remainingToday: z.number(), nextAt: z.number(),
})
export const GoalDecisionSchema = z.object({
  roundRequestId: z.string(), fingerprint: z.string(), path: z.string(), expiresAt: z.number(),
})
export type GoalDecision = z.infer<typeof GoalDecisionSchema>

export const GoalDraftSchema = z.object({
  original: z.string(), projectId: z.string(), project: z.string(), definition: StandingGoalDefinitionSchema,
  executorReady: z.boolean(), timeZone: z.string().optional(),
})
export type GoalDraft = z.infer<typeof GoalDraftSchema>

const GoalSummarySchema = z.object({
  id: z.number(), matterId: z.string(), title: z.string(), project: z.string(),
  state: z.enum(['queued', 'running', 'paused', 'decision', 'review', 'achieved', 'ended']),
  reason: z.string().nullable(), updatedAt: z.number(),
})
export type GoalSummary = z.infer<typeof GoalSummarySchema>
export const GoalListSchema = z.object({
  goals: z.array(GoalSummarySchema), nextCursor: z.number().nullable(),
})
export const GoalDetailSchema = z.object({
  goal: StandingGoalSchema.nullable(),
  receipt: z.object({ evidence: z.string().nullable() }).nullable().optional(),
  decision: GoalDecisionSchema.nullable().optional(),
  project: z.string().optional(),
})
export type GoalDetail = z.infer<typeof GoalDetailSchema>

export type GoalWrite =
  | { kind: 'create'; body: { requestId: string; original: string; projectId: string; definition: StandingGoalDefinition } }
  | { kind: 'update'; body: GoalVersionedWrite & { patch: Partial<StandingGoalDefinition> } }
  | { kind: 'control'; body: GoalVersionedWrite & { action: Exclude<StandingGoalAction, 'reconcile'>; fingerprint?: string } }
  | { kind: 'decide'; body: GoalVersionedWrite & Pick<GoalDecision, 'roundRequestId' | 'fingerprint'> & { decision: 'allow' | 'deny' } }
type GoalVersionedWrite = { id: number; expectedVersion: number; requestId: string }
