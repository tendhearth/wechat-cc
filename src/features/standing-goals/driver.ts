import { relative, resolve, sep } from 'node:path'
import { performance } from 'node:perf_hooks'
import { createHash } from 'node:crypto'
import type { StandingGoalDefinition } from '@wechat-cc/protocol'
import type { RulesFile } from '../../domain/permission-rules/types'
import type { StandingGoalDriver } from './runner'
import type { GoalRow, GoalRound, Outcome, Settlement, makeGoalStore } from './store'
import { GoalBlocked, GoalCredentialBlocked, makeGoalFileAccess, prepareGoalWorkspace, type BoundGoalRead, type GoalFileDecision, type GoalTool, type GoalToolRequest } from './workspace'
import { startGoalAudit } from './audit'
import { runGoalCheck } from './check'
import { UNTIL_TAIL_MAX } from '../../adapters/workbench/until'

/** Only a verified tool-free transport may enter this port. All repository tools are brokered by the daemon. */
export interface StandingGoalTransport {
  provider: 'claude' | 'codex'
  auditFiles?: true
  admit(): boolean
  run(input: {requestId: string; original: string; definition: StandingGoalDefinition; previousEvidence?: string;
    previousCheck?: string; readEvidence(): string; previousReceipt?: {outcome: Outcome; receipt: string | null}; tool: GoalTool;
    bindRead(request: GoalToolRequest): BoundGoalRead; commit(requests: GoalToolRequest[], expires: number, live: () => void): void;
    verifyWorkspace(): Promise<void>; live(): boolean; signal: AbortSignal; expires: number}): Promise<{receipt: string; review?: boolean}>
  recover(requestId: string): Promise<Settlement | 'unaccepted' | 'unknown'>
}

const emptyStamp = createHash('sha256').update('\0').digest('hex')

export function makeDriver(o: {
  stateDir: string
  store: ReturnType<typeof makeGoalStore>
  transport: StandingGoalTransport
  checkBun?(): string | undefined
  allowed(goal: GoalRow): boolean
  rules(): RulesFile | null
  now(): number
}): StandingGoalDriver {
  const {provider} = o.transport
  const admit = (goal: GoalRow) => ['claude','codex'].includes(provider) && o.allowed(goal) && o.transport.admit()
  async function runRound(goal: GoalRow, round: GoalRound, signal: AbortSignal, expires: number, audit?: (decision: GoalFileDecision) => void): Promise<Settlement> {
    const definition = o.store.definition(goal)
    const {checkApproval, checkRequested} = o.store.checkSettings(goal)
    let workspace: Awaited<ReturnType<typeof prepareGoalWorkspace>>
    const live = () => {
      const current = o.store.row(goal.id)
      return !signal.aborted && performance.now() < expires && current?.state === 'running' && current.version === round.version && (definition.deadline ?? Infinity) > o.now() && admit(goal)
    }
    const blocked = (error: unknown): Settlement | null => error instanceof GoalBlocked ? {outcome:error.outcome,reason:error.message} : null
    try {
      workspace = await prepareGoalWorkspace({stateDir:o.stateDir,projectPath:goal.project_path,
        matterId:goal.matter_id,previous:goal.workspace && goal.baseline ? {root:goal.workspace,base:goal.baseline} : null,signal})
    } catch (error) {
      return blocked(error) ?? {outcome:'decision',reason:'独立工作区没准备好。请核对目录和基线。'}
    }
    o.store.bindWorkspace(goal.id,workspace.root,workspace.base)
    if (!live()) return {outcome:'stopped'}
    const before = await workspace.fingerprint()
    const previousStamp = o.store.previousStamp(goal.id, round.sequence)
    if (before.extra || before.stamp !== (previousStamp ?? emptyStamp)) return {outcome:'decision',reason:'工作区有未归属的改动。请先核对。'}
    let attempt: Settlement | undefined
    let asked: GoalBlocked['read']
    let wrote = false
    let credentialBlocked = false
    const {tool:broker,bindRead,bindSnapshot,checkPathAllowed,commit,verify} = makeGoalFileAccess({root:workspace.projectRoot,writerDirectory:workspace.writerDirectory,scope:definition.scope,provider,registeredProject:goal.project_path,
      requestId:round.request_id,rules:o.rules,live,audit,
      consumeRead: read => !wrote && live() && o.store.consumeRead(goal,round,read,before.stamp),
    })
    const verifiedConditions = () => definition.conditions.filter(condition => {
      const test = /^文件 (\S+) 包含 (.+)$/.exec(condition)
      if (!test) return false
      try { return verify({tool:'Read',path:test[1]}).includes(test[2]!) }
      catch { return false }
    })
    const priorEvidence = await workspace.evidence(bindSnapshot)
    async function verifyWorkspace() {
      if ((await workspace.fingerprint()).stamp !== before.stamp) throw new GoalBlocked('decision','工作区有未归属的改动。请先核对。')
    }
    try { await verifyWorkspace() }
    catch (error) { if (error instanceof GoalBlocked) return blocked(error)!; throw error }
    const verifiedBefore = verifiedConditions()
    if (!live()) return {outcome:'stopped'}
    const previousEvidence = o.transport.auditFiles ? undefined : priorEvidence() || undefined
    const previousReceipt = o.store.previousReceipt(round) ?? undefined
    const previousCheck = o.store.previousCheck(round)
    function record<T>(action: () => T): T {
      if (attempt) throw new GoalBlocked('decision',attempt.reason!)
      try { return action() }
      catch (error) {
        if (error instanceof GoalBlocked) asked = error.read
        attempt = blocked(error) ?? {outcome:'decision',reason:'无法确认文件操作的边界。这一步已停。'}
        throw error
      }
    }
    const response = checkRequested ? null : await o.transport.run({requestId:round.request_id,original:goal.original,definition,previousEvidence,previousCheck,
      readEvidence:()=>priorEvidence(true),previousReceipt,verifyWorkspace,live,signal,expires,
      tool:(request,mode)=>record(()=>{
        if (request.tool === 'Write' && !mode) wrote = true
        return broker(request,mode)
      }),
      bindRead:request=>record(()=>bindRead(request)),
      commit:(requests,expires,check)=>record(()=>{
        if (requests.some(request=>request.tool === 'Write')) wrote = true
        return commit(requests,expires,check)
      }),
    }).catch(error => {
      if (error instanceof GoalBlocked) {
        credentialBlocked = error instanceof GoalCredentialBlocked
        attempt ??= blocked(error)!
        return null
      }
      throw error
    })
    if (credentialBlocked) return attempt!
    if (signal.aborted) return {outcome:'stopped',receipt:response?.receipt}
    const after = await workspace.fingerprint()
    if (after.extra) attempt ??= {outcome:'decision',reason:'工作区出现未归属的文件。请先核对。'}
    const readDiff = await workspace.evidence(bindSnapshot)
    if (!live()) return attempt ?? {outcome:'stopped',receipt:response?.receipt}
    const verified = verifiedConditions()
    const evidence = JSON.stringify({diff:readDiff(),verified})
    if (attempt) {
      if (asked && !wrote && !after.extra && after.stamp === before.stamp) {
        return {...attempt,evidence,ask:{...asked,stamp:after.stamp},localStamp:after.stamp}
      }
      return {...attempt,evidence}
    }
    const localStamp = after.stamp
    if (definition.checkCommand) {
      const bun = o.checkBun?.()
      const details = {diff:readDiff(), verified}
      const partial = {localStamp, receipt:response?.receipt, evidence}
      if (!bun) return {...partial,outcome:'review',reason:'指定检查尚未准入。请核对现有证据。'}
      try {
        const rules = o.rules()
        const rulesStamp = JSON.stringify(rules)
        const checkLive = () => live() && o.checkBun?.() === bun && JSON.stringify(o.rules()) === rulesStamp
        const scope = relative(workspace.root,resolve(workspace.projectRoot,definition.scope)).split(sep).filter(Boolean)
        const {proposal, result} = await runGoalCheck({
          command:definition.checkCommand, approved:checkApproval, bun, root:workspace.root, scope,
          binding:JSON.stringify([goal.id, goal.matter_id, workspace.root, workspace.base, scope, rulesStamp]),
          allowPath:path=>checkPathAllowed(path,rules), live:checkLive, signal, expires,
          async verifyWorktree() {
            const fresh = await workspace.fingerprint()
            if (fresh.extra || fresh.stamp !== localStamp) throw new GoalBlocked('decision','检查期间工作区有未归属的改动。请核对工作区。')
          },
        })
        if (!result) return {...partial,outcome:'decision',checkProposal:proposal,reason:'请确认检查命令及当前文件指纹。',
          evidence:JSON.stringify({...details, checkProposal:proposal})}
        const passed = !result.timedOut && result.code === 0 && checkLive()
        const check = {fingerprint:proposal.fingerprint,inputSha256:proposal.inputSha256,passed,exit:result.code,timedOut:result.timedOut}
        if (!passed) return {...partial,outcome:'failure',checked:true,checkTimedOut:result.timedOut,reason:result.timedOut ? '检查超时，进程已退出。' : '检查没过，退出状态已记下。',
          evidence:JSON.stringify({...details,check,checkFailure:(result.summary.trim() || `退出码 ${result.code ?? '无'}`).slice(-UNTIL_TAIL_MAX)})}
        const achieved = verified.length === definition.conditions.length
        const canContinue = !response?.review && definition.conditions.every(condition => /^文件 \S+ 包含 .+$/.test(condition))
        const advanced = checkRequested || verified.some(condition => !verifiedBefore.includes(condition))
        const outcome = achieved ? 'achieved' : !canContinue ? 'review' : advanced ? 'progress' : 'no_progress'
        return {...partial,outcome,checked:true,reason:achieved
          ? '做到了。指定检查已通过。' : canContinue ? '指定检查已通过。其余文件条件还有待完成。' : '指定检查已通过。请核对其余完成条件。',
          evidence:JSON.stringify({...details,check})}
      } catch (error) {
        return {...partial, ...(blocked(error) ?? {outcome:'decision',reason:'无法核对指定检查的边界。请核对工作区。'})}
      }
    }
    if (verified.length === definition.conditions.length) return {outcome:'achieved',reason:`做到了。我核对了 ${verified.length} 条文件条件。改动留给你看。`,receipt:response?.receipt,evidence,localStamp}
    if (verified.some(condition => !verifiedBefore.includes(condition))) return {outcome:'progress',reason:`这轮核对了 ${verified.length} 条文件条件。其余条件还要看。`,receipt:response?.receipt,evidence,localStamp}
    if (response?.review) return {outcome:'review', reason:'可以看了。请核对改动和完成条件。', receipt:response.receipt, evidence, localStamp}
    return {outcome:'no_progress', reason:'这一轮没有可核对的完成证据。', receipt:response?.receipt, evidence, localStamp}
  }
  return {
    provider, admit,
    recover: round => o.transport.recover(round.request_id),
    async run(goal, round, signal, expires) {
      const audit = o.transport.auditFiles ? startGoalAudit(o.stateDir,round.request_id) : undefined
      return runRound(goal,round,signal,expires,audit)
    },
  }
}
