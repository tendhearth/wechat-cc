/**
 * admission 域:执行者准入(登记项 / 免审门 / 输入校验)、续接判定、任务版本,以及
 * modelCatalog / prepareContinuation / acknowledgeUnattended 三个入口。
 * 从 service.ts 逐字搬来(spec 2026-09-27-workbench-service-split §3 第 7 项,提前到第 6 项前);只认 ctx。
 * 额度查询要 quota 域:构造时显式传进来(quota 不依赖任何域,先建好);停机闸走 ctx.ensureAccepting。
 */
import { canonicalProject } from '../../../adapters/workbench/artifacts'
import { restartPreview, type Continuation } from '../continuation'
import { normalizeExecutionChoice } from '../../../adapters/store/workbench/execution-settings'
import { canResumeWorkbenchExecutor, isUnattendedExecutor, isWorkbenchExecutorCapabilities, isWorkbenchProviderId, requireWorkbenchInput, type WorkbenchExecutorCapabilities } from '../../../domain/workbench/executor-capabilities'
import { snapshotHash } from '../../../adapters/workbench/native-adoption'
import { TERMINAL_TASK_STATUSES, timelineKind, type StoredTask } from '../../../adapters/store/workbench/store'
import type { Attachment } from '../../../ports/workbench'
import type { AgentExecutionChoice, AgentModelCatalog } from '../../../ports/agent-provider'
import type { ServiceCtx } from './ctx'
import type { AdmittedProvider } from './types'
import type { QuotaDomain } from './quota'

/** admission 只要 quota 的一个查询。 */
export interface AdmissionDomains {
  quota: Pick<QuotaDomain,'quotaExhausted'>
}

export interface AdmissionDomain {
  provider(id:string): AdmittedProvider
  requireInput(providerId:string,attachments:readonly unknown[],execution:AgentExecutionChoice,resume?:boolean,untrustedIntent?:boolean): AdmittedProvider
  requireEntryInput(providerId:string,attachments:readonly Attachment[],execution:AgentExecutionChoice,text:string): void
  canResume(task:StoredTask): boolean
  continuation(task:StoredTask,execution?:AgentExecutionChoice): Continuation
  taskVersion(task:StoredTask): string
  /** anyExecutor:只要执行者报得出目录就给(聊天换模型用);缺省还要求它的任务收得下模型设置。 */
  modelCatalog(providerId:string,path:string,opts?:{anyExecutor?:boolean}): Promise<AgentModelCatalog>
  prepareContinuation(id:string,executionChoice?:unknown): Continuation
  acknowledgeUnattended(): number
}

export function makeAdmissionDomain(ctx:ServiceCtx, domains:AdmissionDomains):AdmissionDomain {
  const { store } = ctx
  const { quotaExhausted } = domains.quota
  function provider(id: string) {
    const entry=isWorkbenchProviderId(id)?ctx.deps.registry.get(id):null
    if(!entry||!isWorkbenchExecutorCapabilities(entry.opts.workbench))throw new Error('unavailable_provider')
    return entry as typeof entry&{opts:typeof entry.opts&{workbench:WorkbenchExecutorCapabilities}}
  }
  function requireInput(providerId:string,attachments:readonly unknown[],execution:AgentExecutionChoice,resume=false,untrustedIntent=false){
    const entry=provider(providerId)
    // 从 issue 建的任务不给免审执行者:没人看着 + 外来文字(评审 #446,同 until 拒免审)
    if(untrustedIntent&&isUnattendedExecutor(entry.opts.workbench))throw new Error('issue_unattended_unsupported')
    if(isUnattendedExecutor(entry.opts.workbench)&&(ctx.deps.unattendedAck?.get()??null)===null)throw new Error('unattended_ack_required')
    requireWorkbenchInput(entry.opts.workbench,{attachments,execution,resume})
    return entry
  }
  function requireEntryInput(providerId:string,attachments:readonly Attachment[],execution:AgentExecutionChoice,text:string){
    const entry=requireInput(providerId,attachments,execution)
    entry.opts.validateWorkbenchInput?.({text,attachments})
    if(quotaExhausted(providerId))throw Error('provider_quota_exhausted')
  }
  function canResume(task:StoredTask):boolean {
    try {
      const entry=provider(task.providerId)
      // 导入了、还没发过第一句的任务:原会话记下的 cwd 经过符号链接(≠ 真目录)⇒ 不恢复原会话,只带记录新开。
      // 原生恢复要求「在原会话那个文件夹里」(plan 2026-09-12 native-sessions),换了路径写法的不算,保守处理。
      const source=task.id?store.source(task.id):null
      if(source&&source.firstDispatchedAt===null&&source.cwd!==task.path)return false
      return !!task.sessionId&&canResumeWorkbenchExecutor(entry.opts.workbench)&&!!entry.opts.canResume(task.path,task.sessionId)
    }
    catch { return false }
  }
  function continuation(task:StoredTask,execution:AgentExecutionChoice=store.execution.choice(task.id)):Continuation {
    const steps=store.steps(task.id)
    if (!steps.some(step => timelineKind(step)==='user' || timelineKind(step)==='text')) return {mode:'new'}
    if (canResume(task)) return {mode:'resume'}
    return {mode:'restart_required',restart:restartPreview(task,steps,execution,store.execution.choice(task.id))}
  }
  // 指纹里放的是时间线的线上投影(不是步本身):步的 updatedAt / cursor 重写一次就变,投影只在看得见的内容变了才变 —— 跟 M6c 以前同一个值。
  function taskVersion(task:StoredTask){return snapshotHash(JSON.stringify({updatedAt:task.updatedAt,status:task.status,sessionId:task.sessionId,events:store.events(task.id),source:store.source(task.id)?.firstDispatchedAt,execution:store.execution.choice(task.id)}))}
  async function modelCatalog(providerId:string,path:string,opts:{anyExecutor?:boolean}={}):Promise<AgentModelCatalog>{
    const entry=provider(providerId),canonical=canonicalProject(path)
    if((!opts.anyExecutor&&!entry.opts.workbench.features.modelCatalog)||!entry.provider.modelCatalog)throw Error('model_catalog_unavailable')
    // Discovery providers own one bounded lifecycle, including process cleanup.
    // A second race here would abandon (rather than cancel) their work.
    try{return await entry.provider.modelCatalog({alias:'workbench:model-catalog',path:canonical})}
    catch(error){throw Error(error instanceof Error&&error.message==='model_catalog_invalid'?'model_catalog_invalid':'model_catalog_unavailable')}
  }
  function prepareContinuation(id:string,executionChoice?:unknown):Continuation{
    ctx.ensureAccepting()
    const task=store.get(id)
    if(ctx.state.runsByTask.has(id)||!TERMINAL_TASK_STATUSES.includes(task.status))throw Error('workbench_busy')
    if(task.archivedAt!==null)throw Error('workbench_archived')
    if(store.source(id)?.firstDispatchedAt===null)throw Error('external_close_confirmation_required')
    return continuation(task,normalizeExecutionChoice(executionChoice,store.execution.choice(id)))
  }
  /** 免审执行者的一次性确认;不接 `unattendedAck`(老接线)时永远拒绝 —— 免审执行者只能停在
   *  「要求确认」,不能悄悄放行。 */
  function acknowledgeUnattended():number {
    if(!ctx.deps.unattendedAck)throw new Error('unattended_ack_unavailable')
    const at=Date.now()
    ctx.deps.unattendedAck.set(at)
    return at
  }

  return { provider,requireInput,requireEntryInput,canResume,continuation,taskVersion,modelCatalog,prepareContinuation,acknowledgeUnattended }
}
