import { randomBytes, randomUUID } from 'node:crypto'
import type { z } from 'zod'
import { MatterPlanRequest, WorkbenchEntryResultResponse } from '../../../packages/protocol/src/desktop-api'
import { matterToolFailure } from '../../../packages/protocol/src/workbench-errors'
import { PlanInputError, resolvePlanLegs, resolvePlanTarget } from '../../adapters/workbench/matter-plan-input'
import type { RecordMatterPlan } from '../../daemon/internal-api/token-registry'
import type { EvalPlanCall } from '../../domain/output-eval'

function recordFields(body: unknown): EvalPlanCall {
  const input = body && typeof body === 'object' ? body as Record<string, unknown> : {}
  const legs: EvalPlanCall['legs'] = []
  if (Array.isArray(input.legs)) {
    for (const leg of input.legs) {
      if (typeof leg?.brief !== 'string') continue
      const brief = [...leg.brief].slice(0, 200).join('')
      const parallel = Array.isArray(leg.parallel) && leg.parallel.every((id: unknown) => typeof id === 'string') ? leg.parallel as string[] : undefined
      const executor = typeof leg.executor === 'string' ? leg.executor : parallel?.[0]
      if (executor !== undefined) legs.push({ executor, brief, ...(parallel ? { parallel: [...parallel] } : {}) })
    }
  }
  return {
    title: typeof input.title === 'string' ? input.title : '',
    project: typeof input.project === 'string' ? input.project : null,
    resolvedProject: null,
    legs,
  }
}

export function makeMatterPlanRecorder(path: string, calls: EvalPlanCall[]) {
  let active = true
  const record: RecordMatterPlan = (query, body, projects, executors, places) => {
    // Authentication may have finished before the request body arrived.
    if (!active) return { status: 403, body: matterToolFailure('matter_ledger_forbidden', false) }
    const call = recordFields(body)
    calls.push(call)
    const parsed = MatterPlanRequest.safeParse(body)
    if (!parsed.success || query.size) {
      const failure = matterToolFailure('invalid_matter_plan', false)
      call.error = failure.error
      return { status: 400, body: failure }
    }
    const input = parsed.data
    try {
      const resolved = resolvePlanTarget(input, projects(), path, places)
      if (resolved.target.kind === 'project') call.resolvedProject = resolved.projectName
      if (resolved.registrationPath) call.wouldRegister = true
      const choices = executors()
      const legs = resolvePlanLegs(input, () => choices)
      call.legs = recordFields({ legs }).legs
      // 各出一版那棒的每一家都要在,不只看第一家
      if (!legs.every(leg => (leg.parallel ?? [leg.executor]).every(id => choices.available.includes(id)))) throw new PlanInputError('unavailable_provider', undefined, choices.available)
      const id = randomBytes(4).toString('hex')
      const acceptedAt = Date.now()
      const result: z.infer<typeof WorkbenchEntryResultResponse> = {
        receipt: { requestId: input.requestId ?? randomUUID(), taskId: id, matterId: id, runId: randomUUID(), acceptedAt },
        task: {
          id, title: input.title, path: resolved.projectPath, providerId: legs[0]!.executor,
          status: 'queued', workspaceKind: resolved.target.kind === 'managed' ? 'managed' : 'project',
          createdAt: acceptedAt, updatedAt: acceptedAt, error: null, archivedAt: null,
          phase: 'queued', canArchive: false, waitingFor: null,
        },
      }
      return { status: 202, body: result }
    } catch (error) {
      const details = error instanceof PlanInputError ? error : undefined
      const failure = matterToolFailure(error instanceof Error ? error.message : '', false, 'plan',
        details?.projects, details?.executors, details?.defaultUnavailableMessage, details?.candidateNames,details?.placeChoices)
      call.error = failure.error
      return { status: 409, body: failure }
    }
  }
  return { record, stop: () => { active = false } }
}
