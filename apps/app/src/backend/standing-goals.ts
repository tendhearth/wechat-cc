import type { GoalWrite } from '@wechat-cc/protocol'
import { BackendError, type GoalBackend } from './types'

export const goalRefused = (error: unknown) => error instanceof BackendError && [
  'goal_version_conflict', 'goal_decision_stale', 'goal_state_conflict', 'goal_request_conflict',
  'invalid', 'not_found', 'revoked',
].includes(error.code)

export async function sendGoalWrite(backend: GoalBackend, attempt: GoalWrite, retry: boolean) {
  if (retry) {
    const receipt = await backend.receipt(attempt)
    if (receipt) return receipt
  }
  try {
    return await backend.write(attempt)
  } catch (error) {
    if (goalRefused(error)) throw error
    const receipt = await backend.receipt(attempt).catch(() => null)
    if (receipt) return receipt
    throw error
  }
}
