import { createHash } from 'node:crypto'
import type { StandingGoalDefinition } from '@wechat-cc/protocol'
import { matchRule } from '../../adapters/permission-rules/rules-file'
import type { RulesFile } from '../../domain/permission-rules/types'
import type { StandingGoalDriver } from './runner'
import type { GoalRow, Settlement, makeGoalStore } from './store'
import { GoalBlocked, makeGoalTool, prepareGoalWorkspace, type GoalTool } from './workspace'

/** Only a verified tool-free transport may enter this port. All repository tools are brokered by the daemon. */
export interface StandingGoalTransport {
  provider: 'claude' | 'codex'
  admit(): boolean
  run(input: {requestId: string; original: string; definition: StandingGoalDefinition; previousEvidence?: string; tool: GoalTool; signal: AbortSignal}): Promise<{receipt: string; review?: boolean}>
  recover(requestId: string): Promise<Settlement | 'unaccepted' | 'unknown'>
}

const emptyStamp = createHash('sha256').update('\0').digest('hex')

export function makeDriver(o: {
  stateDir: string
  store: ReturnType<typeof makeGoalStore>
  transport: StandingGoalTransport
  allowed(goal: GoalRow): boolean
  rules(): RulesFile | null
  now(): number
}): StandingGoalDriver {
  const {provider} = o.transport
  const admit = (goal: GoalRow) => ['claude','codex'].includes(provider) && o.allowed(goal) && o.transport.admit()
  return {
    provider, admit,
    recover: round => o.transport.recover(round.request_id),
    async run(goal, round, signal) {
      const definition = o.store.definition(goal)
      let workspace: Awaited<ReturnType<typeof prepareGoalWorkspace>>
      const live = () => {
        const current = o.store.row(goal.id)
        return !signal.aborted && current?.state === 'running' && current.version === round.version && (definition.deadline ?? Infinity) > o.now() && admit(goal)
      }
      const blocked = (error: unknown): Settlement | null => error instanceof GoalBlocked ? {outcome:error.outcome,reason:error.message} : null
      try {
        workspace = await prepareGoalWorkspace({stateDir:o.stateDir,projectPath:goal.project_path,
          matterId:goal.matter_id,previous:goal.workspace && goal.baseline ? {root:goal.workspace,base:goal.baseline} : null,signal})
      } catch (error) {
        return blocked(error) ?? {outcome:'decision',reason:'独立工作区没准备好。请核对目录和基线。'}
      }
      o.store.bindWorkspace(goal.id,workspace.root,workspace.base)
      const snapshotAllowed = () => {
        const rules = o.rules()
        return rules?.enabled && matchRule(rules.rules,{surface:'workbench',provider,tool:'Snapshot',paths:[workspace.projectRoot],
          cwd:workspace.projectRoot,project:goal.project_path,isolatedWorktree:true,tier:'admin',scope:round.request_id})?.then === 'allow'
      }
      if (!live()) return {outcome:'stopped'}
      if (!snapshotAllowed()) return {outcome:'decision',reason:'等你定。请核对读取工作区改动快照的放行规则。'}
      const before = await workspace.snapshot()
      const previous = o.store.previousEvidence(goal.id, round.sequence)
      if (before.extra || before.stamp !== (previous?.stamp ?? emptyStamp)) return {outcome:'decision',reason:'工作区有未归属的改动。请先核对。'}
      if (!live()) return {outcome:'stopped'}
      let attempt: Settlement | undefined
      const broker = makeGoalTool({root:workspace.projectRoot,scope:definition.scope,provider,registeredProject:goal.project_path,
        requestId:round.request_id,rules:o.rules,live})
      const response = await o.transport.run({requestId:round.request_id,original:goal.original,definition,previousEvidence:previous?.diff,signal,tool:request => {
        if (attempt) throw new GoalBlocked('decision',attempt.reason!)
        try { return broker(request) }
        catch (error) {
          attempt = blocked(error) ?? {outcome:'decision',reason:'无法确认文件操作的边界。这一步已停。'}
          throw error
        }
      }}).catch(error => {
        if (error instanceof GoalBlocked && attempt) return null
        throw error
      })
      if (signal.aborted) return {outcome:'stopped',receipt:response?.receipt}
      if (!snapshotAllowed()) return {outcome:'decision',receipt:response?.receipt,reason:'快照的放行规则变了。请在前台核对改动。'}
      const after = await workspace.snapshot()
      if (after.extra) attempt ??= {outcome:'decision',reason:'工作区出现未归属的文件。请先核对。'}
      if (attempt) return {...attempt, evidence:JSON.stringify(after)}
      const verified = definition.conditions.filter(condition => {
        const test = /^文件 (\S+) 包含 (.+)$/.exec(condition)
        if (!test) return false
        try { return broker({tool:'Read',path:test[1]})?.includes(test[2]!) === true }
        catch { return false }
      })
      const evidence = JSON.stringify({...after,verified})
      if (verified.length === definition.conditions.length) return {outcome:'achieved',reason:`做到了。我核对了 ${verified.length} 条文件条件。改动留给你看。`,receipt:response?.receipt,evidence}
      if (verified.some(condition => !previous?.verified?.includes(condition))) return {outcome:'progress',reason:`这轮核对了 ${verified.length} 条文件条件。其余条件还要看。`,receipt:response?.receipt,evidence}
      if (response?.review) return {outcome:'review', reason:'可以看了。请核对改动和完成条件。', receipt:response.receipt, evidence}
      return {outcome:'no_progress', reason:'这一轮没有可核对的完成证据。', receipt:response?.receipt, evidence}
    },
  }
}
