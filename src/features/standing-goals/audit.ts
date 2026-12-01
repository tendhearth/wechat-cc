import { mkdirSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { writeJsonExclusive } from '../../lib/json-file'
import type { GoalFileDecision } from './workspace'

export function startGoalAudit(stateDir: string, requestId: string) {
  if (!/^[a-f0-9-]{36}$/.test(requestId)) throw Error('invalid_goal_request_id')
  const directory = join(realpathSync(stateDir),'standing-goal-audit')
  mkdirSync(directory,{mode:0o700,recursive:true})
  if (realpathSync(directory) !== directory) throw Error('invalid_goal_audit_directory')
  let sequence = 0
  function append(event: GoalFileDecision | {accepted: true}) {
    const number = String(++sequence).padStart(6,'0')
    writeJsonExclusive(join(directory,`${requestId}.${number}.json`),{requestId,sequence,...event})
  }
  append({accepted:true})
  return append
}
