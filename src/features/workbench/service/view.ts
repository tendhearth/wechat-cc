import { workbenchPathHolders } from './path-occupancy'
/**
 * view 域:主人眼里的进度(阶段 / 等待行 / 任务视图)以及 attention / projects / addProject / list / detail 五个只读入口。
 * 从 service.ts 逐字搬来(spec 2026-09-27-workbench-service-split §3 第 7 项);只认 ctx。
 * 唯一的文字改动:waitingFor 里的 quiet(holder) 写成 isReplied(holder)——quiet 本来就是 isReplied 的别名(service.ts 仍保留给 lifecycle 用)。
 * 跨域三处:addProject 的 provider(admission)、list 的 quotaExhausted(quota)、detail 的 continuation(admission);
 * 详情里还带额度交接(quota-handoff 的只读那一半)与工作区脚本状态(scripts)。
 * 这几样都不依赖 view,构造时显式传进来。
 */
import { existsSync } from 'node:fs'
import { readableExecutionEvent } from '../../../adapters/executors/codex/codex-execution-error'
import { isWorkbenchExecutorCapabilities, isWorkbenchProviderId } from '../../../domain/workbench/executor-capabilities'
import { makeProjectCatalog } from '../../../adapters/workbench/project-catalog'
import { validateProjectRegistration } from '../../../adapters/workbench/project-registration'
import { writerAlive } from './writer-exit'
import { findPathBlocker } from '../../../adapters/workbench/scheduler'
import { TERMINAL_TASK_STATUSES, type Task, type WorkbenchListQuery } from '../../../adapters/store/workbench/store'
import type { AgentRuntimeSnapshot } from '../../../ports/agent-provider'
import type { TaskWaitingFor } from '../wechat-types'
import type { WorkbenchPhase, WorkbenchTaskView } from './types'
import type { ScriptsView } from './scripts'
import type { Active } from './state'
import { providerWhenUnnamed, type ServiceCtx } from './ctx'
import type { MatterOrigin } from '../../../ports/matters'
import type { PendingWorkbenchPermission, PendingUserInput } from '../../../ports/workbench'
import type { QuotaHandoffView } from './types'
import type { AdmissionDomain } from './admission'
import type { QuotaDomain } from './quota'
import type { PetTaskActivity } from '../../../domain/pet-turn'

export interface ViewDomains {
  admission: Pick<AdmissionDomain,'provider'|'continuation'>
  quota: Pick<QuotaDomain,'quotaExhausted'>
  /** 详情里的额度交接(只读那一半,不碰 execute);老测试不传。 */
  quotaHandoff?: (id:string) => QuotaHandoffView | null
  /** 详情里的工作区脚本状态;老测试不传。 */
  scripts?: (id:string) => ScriptsView | null
}

/** attention 里「第一件待决」原文的上限(字符)。桌面「N 件事等你」一行放得下的量;不在这里截就会把整段命令塞进轮询。 */
export const ATTENTION_TEXT_MAX = 120
const oneLine=(s:string):string=>{const t=s.replace(/\s+/g,' ').trim();return t.length>ATTENTION_TEXT_MAX?t.slice(0,ATTENTION_TEXT_MAX-1)+'…':t}
export interface AttentionFirst { kind:'permission'|'question'; text:string }
/** 第一件待决(权限优先、最早的那件),写法与手机 approvals 话题同一个:权限「工具: 说明」,提问取第一问。 */
function firstPending(permissions:readonly PendingWorkbenchPermission[],questions:readonly PendingUserInput[]):AttentionFirst|null {
  const p=[...permissions].sort((a,b)=>(a.createdAt??0)-(b.createdAt??0))[0]
  if(p){const text=oneLine([p.tool,p.description].filter(x=>typeof x==='string'&&x.trim()).join(': '));if(text)return{kind:'permission',text}}
  const q=[...questions].sort((a,b)=>(a.createdAt??0)-(b.createdAt??0))[0]
  const text=q?oneLine(q.questions?.[0]?.question??''):''
  return text?{kind:'question',text}:null
}

export function makeViewDomain(ctx:ServiceCtx, domains:ViewDomains) {
  const { store, state } = ctx
  const { provider, continuation } = domains.admission
  const { quotaExhausted } = domains.quota
  /** 当前占着文件夹的 run。 */
  const held=()=>[...state.reservations.values()]
  function waitingFor(running:Active):TaskWaitingFor|null {
    if (running.state !== 'queued') return null
    const earlier=state.queue.filter(item => item.order < running.order && item.state === 'queued')
    const blocked=findPathBlocker(running,[...workbenchPathHolders(state),...earlier])
    if (!blocked) return null
    const holder=state.runsByTask.get(blocked.taskId)
    // 找不到持有者是不该发生的时序缝隙;宁可继续说「还在写」,也不能凭空报一个假的倒计时。
    return {...blocked,holderWriting:!holder||!isReplied(holder),closeInMs:holder?.idleClose?Math.max(0,holder.idleClose.at-Date.now()):null}
  }
  function runtimeSnapshot(running:Active|undefined):AgentRuntimeSnapshot|undefined {
    const runtime=running?.session?.workbenchRuntime
    return runtime?{...runtime.snapshot()}:undefined
  }
  function inputMode(running:Active):'steer'|'send'|'queue' {
    return runtimeSnapshot(running)?.input??(running.session?.steer?'steer':'queue')
  }
  /** 本轮做完、会话闲着、没有子任务在写、也没有在等主人拍板 —— 只差主人下一句话。 */
  function isReplied(running:Active):boolean {
    if (running.cancelled||running.finishing||running.uncertain) return false
    const snapshot=runtimeSnapshot(running)
    return !!snapshot&&snapshot.retained&&snapshot.foreground==='idle'&&snapshot.backgroundCount===0
      &&running.permissions.pending().length===0&&running.questions.pending().length===0
  }
  function phaseOf(task:Task, running:Active|undefined):WorkbenchPhase {
    switch (task.status) {
      case 'queued': return 'queued'
      case 'running': case 'cancelling': return running&&isReplied(running)?'replied':'working'
      case 'completed': return 'replied'
      case 'failed': case 'cancelled': case 'interrupted': return task.status
    }
  }
  /** Owner-authorized runtime facts for project topics; no detail, history or seen side effects. */
  function projectActivity(id:string):{phase:WorkbenchPhase;requestId:string|null;waitingFor:string|null;requestKind?:'permission'|'question';tool?:string|null}|null {
    const owner=ctx.deps.ownerChatId()
    if(!owner)return null
    let task:ReturnType<typeof store.get>
    try {task=store.get(id)}catch{return null}
    if(task.ownerChatId!==owner||task.archivedAt!==null)return null
    const running=state.runsByTask.get(id)
    const permissions=running?.permissions.pending()??[],questions=running?.questions.pending()??[]
    const first=[...permissions].sort((a,b)=>a.createdAt-b.createdAt)[0]??[...questions].sort((a,b)=>a.createdAt-b.createdAt)[0]
    return {phase:phaseOf(task,running),requestId:first?.id??null,waitingFor:first ? ('tool' in first ? '等你批准' : '等你回答') : null,...(first?{requestKind:'tool' in first?'permission' as const:'question' as const,tool:'tool' in first?first.tool:null}:{})}
  }
  function taskView(task:Task, includePermissions=false):WorkbenchTaskView {
    const running=state.runsByTask.get(task.id)
    const runtime=runtimeSnapshot(running)
    return {
      ...task,
      phase:phaseOf(task,running),
      ...(runtime?{runtime}:{}),
      ...(!running&&TERMINAL_TASK_STATUSES.includes(task.status)&&store.source(task.id)?.firstDispatchedAt===null?{importedOnly:true}:{}),
      canArchive:TERMINAL_TASK_STATUSES.includes(task.status) && !running && task.error!=='writer_not_closed',
      // 独立工作区(2026-10-07):分支、源项目、目录删了没;桌面按源项目归组、给「提交到分支」。
      // port(2026-10-20):脚本拿到的 TENDHEARTH_PORT,用到时才分配。
      ...(()=>{const u=store.usage.totals(task.id);return u.turns?{usage:u}:{}})(),
      ...(()=>{const g=store.goals.get(task.id);return g?{until:{command:g.command,maxRounds:g.maxRounds,rounds:g.rounds,status:g.status,lastExit:g.lastExit,stopReason:g.stopReason}}:{}})(),
      ...(()=>{const wt=store.worktrees.get(task.id);return wt?{worktree:{...(wt.start?{base:wt.start.base,baseSha:wt.start.sha}:{}),branch:wt.branch,projectPath:wt.projectPath,removed:wt.removedAt!==null,merged:wt.mergedAt!==null,...(wt.port!==null?{port:wt.port}:{})}}:{}})(),
      // 「没确认退出」:进程组还活着 ⇒ 'alive'(先结束它);没有相反证据 ⇒ 'unconfirmed'(主人可以确认已经结束)。
      ...(task.error==='writer_not_closed'?{writerExit:writerAlive(ctx,task.id)?'alive' as const:'unconfirmed' as const}:{}),
      waitingFor:running ? waitingFor(running) : null,
      // 网络守护冻住了这条 run(2026-10-03):桌面 / 手机显示「已暂停(网络未受保护)」。
      ...(running?.networkSuspended && !running.networkSuspended.pending ? { networkSuspended:{since:running.networkSuspended.since} } : {}),
      ...(includePermissions ? { pendingPermissionCount:running?.permissions.pending().length ?? 0,pendingQuestionCount:running?.questions.pending().length ?? 0 } : {}),
    }
  }
  function attention(){
    const tasks=Array.from(state.runsByTask.values()).flatMap(run=>{
      const permissions=run.permissions.pending(),questions=run.questions.pending()
      if(!permissions.length&&!questions.length)return[]
      return[{id:run.taskId,title:run.title,providerId:run.task.providerId,pendingPermissionCount:permissions.length,pendingQuestionCount:questions.length,first:firstPending(permissions,questions),attentionKey:JSON.stringify([...permissions,...questions].map(q=>q.id).sort())}]
    })
    // 回复 / 停下的系统通知(2026-10-06):桌面拿前后两次的 phase 比,「在做 → 回复了 / 停下了」才弹。
    // 只给 id 与 phase —— 标题、内容不跟着进系统通知(同上面的待处理那条规矩)。在跑的 + 十分钟内动过的、没归档的。
    const recent=Date.now()-10*60_000
    const progress=store.list().filter(task=>task.archivedAt===null&&(state.runsByTask.has(task.id)||task.updatedAt>=recent))
      .map(task=>({id:task.id,phase:phaseOf(task,state.runsByTask.get(task.id))}))
    return{tasks,progress}
  }
  /** A bounded owner-only summary; never runs detail's scripts, git or touch path. */
  function petActivities():PetTaskActivity[] {
    const owner=ctx.deps.ownerChatId()
    if(!owner)return[]
    const tasks=new Map(store.listOwned(owner,20).map(task=>[task.id,task]))
    // A live decision can be older than the recent page. Authorize its stored
    // owner before consulting any pending text from the run.
    for(const id of state.runsByTask.keys()) {
      try {const task=store.get(id);if(task.ownerChatId===owner&&task.archivedAt===null)tasks.set(id,task)}catch{/* Run removed concurrently. */}
    }
    const recent=ctx.now()-10*60_000
    const bounded=(text:string,max:number)=>{const t=text.replace(/\s+/g,' ').trim();return t.length>max?t.slice(0,max-1)+'…':t}
    const activities:PetTaskActivity[]=[]
    for(const task of tasks.values()) {
      if(task.status==='cancelled'||task.archivedAt!==null)continue
      const run=state.runsByTask.get(task.id)
      let phase:PetTaskActivity['phase'],detail:string|null=null
      if(task.status==='cancelling'||run?.cancelled)phase='stopping'
      else if(run?.networkSuspended&&!run.networkSuspended.pending)phase='paused'
      else {
        const permissions=run?.permissions.pending()??[],questions=run?.questions.pending()??[]
        if(permissions.length||questions.length){phase='needs_input';detail='需要你决定'}
        else {const fact=phaseOf(task,run);if(fact==='cancelled')continue;phase=fact}
      }
      if(phase==='replied'&&task.updatedAt<recent)continue
      activities.push({taskId:task.id,title:bounded(task.title,80),phase,detail,updatedAt:task.updatedAt})
    }
    const rank:Record<PetTaskActivity['phase'],number>={needs_input:0,failed:1,interrupted:1,paused:1,replied:2,working:3,stopping:3,queued:4}
    return activities.sort((a,b)=>rank[a.phase]-rank[b.phase]||b.updatedAt-a.updatedAt||a.taskId.localeCompare(b.taskId)).slice(0,8)
  }
  function projects(forPlan=false){
    const ownerChatId=ctx.deps.ownerChatId();if(!ownerChatId)return[]
    const providers=ctx.deps.registry.list().filter(id=>isWorkbenchProviderId(id)&&isWorkbenchExecutorCapabilities(ctx.deps.registry.get(id)?.opts.workbench))
    // 主人在桌面「添加项目」加的那些也算(2026-10-07):以前只有配置里登记的 + 有过任务的才进交办选项,
    // 新加的项目在第一件事之前选不到 —— 「在独立工作区里做」只对项目有效,于是也开不了。
    const added=store.projects().map(project=>({path:project.path,providerId:project.providerId,name:project.name}))
    return makeProjectCatalog({ownerChatId,registered:ctx.deps.registeredProjects?.()??[],known:[...store.ownedProjects(ownerChatId,providers),...added],providers,defaultProvider:providerWhenUnnamed(ctx),includeLookupName:forPlan})
  }
  function validateProject(input:{path:string;name?:string;providerId:string},expectedPath?:string) {
    const path=validateProjectRegistration(input,()=>provider(input.providerId))
    if(expectedPath!==undefined&&path!==expectedPath)throw Error('invalid_path')
    return path
  }
  function addProject(input:{path:string;name?:string;providerId:string},expectedPath?:string) {
    return store.addProject({...input,path:validateProject(input,expectedPath)})
  }
  /** 每件事有哪些执行者参与过(matter.agents 同一个出处;一次查一页)。没接 matters / 查不出来 ⇒ 不带,桌面退回任务自己那一家。 */
  // 出生地(2026-10-19)同一个出处:matters.origin_surface;不知道的不带,桌面就不画来源字形。
  type Marks={agents:Map<string,string[]>;origins:Map<string,MatterOrigin>}
  function agentsOf(ids:string[]):Marks {
    let agents=new Map<string,string[]>(),origins=new Map<string,MatterOrigin>()
    try{agents=ctx.deps.matters?.agents(ids)??agents}catch{/* 见上 */}
    try{origins=ctx.deps.matters?.origins(ids)??origins}catch{/* 见上 */}
    return {agents,origins}
  }
  const handoffIds=(h:QuotaHandoffView|null):string[]=>h?[h.from,...('to' in h?[h.to]:[])]:[]
  /** 执行者 id → 正式名字(收敛清单 ⑥):唯一出处 registry.namesOf;桌面只读这张,不存自己的名字表。 */
  const agentNamesOf=(ids:Iterable<string|null|undefined>):Record<string,string>=>{const out:Record<string,string>={};for(const id of ids)if(id&&!(id in out))out[id]=ctx.deps.registry.namesOf(id).name;return out}
  const withAgents=(view:WorkbenchTaskView,marks:Marks):WorkbenchTaskView=>{const a=marks.agents.get(view.id),origin=marks.origins.get(view.id);return a?.length||origin?{...view,...(a?.length?{agents:a}:{}),...(origin?{origin}:{})}:view}
  function list(query:WorkbenchListQuery={}) {
    const providers=ctx.deps.registry.list().flatMap(id=>{const p=ctx.deps.registry.get(id);return isWorkbenchProviderId(id)&&p&&isWorkbenchExecutorCapabilities(p.opts.workbench)?[{id,displayName:ctx.deps.registry.namesOf(id).name,settingsLabel:ctx.deps.registry.namesOf(id).settings,capabilities:structuredClone(p.opts.workbench),quota:quotaExhausted(id),refusal:ctx.deps.refusal?.(id)??null}]:[]})
    const result=store.listPage(query)
    // 文件夹已经不在、名下也没有没归档的任务 ⇒ 不再列出(2026-10-05):这种项目点进去什么也做不了,
    // 自检 / 临时目录留下的空壳会把「其他项目」撑到几十个。行不删,文件夹回来了就又出现。
    const active=store.activeTaskPaths()
    const projects=store.projects().filter(project=>active.has(project.path)||existsSync(project.path))
    const projectProviders=Object.fromEntries(projects.map(project=>[project.path,store.projectProvider(project.path)??project.providerId]))
    const agents=agentsOf(result.tasks.map(task=>task.id)),historyProviders=Object.keys(ctx.deps.nativeHistory??{})
    const agentNames=agentNamesOf([...providers.map(p=>p.id),...historyProviders,...result.tasks.flatMap(task=>[task.providerId,...(agents.agents.get(task.id)??[])])])
    return {projects,tasks:result.tasks.map(task => withAgents(taskView(task,true),agents)),page:result.page,projectProviders,providers,historyProviders,agentNames,defaultProvider:providers.find(p=>p.id===providerWhenUnnamed(ctx))?.id ?? providers[0]?.id ?? null,canWechat:!!ctx.deps.ownerChatId(),unattendedAcknowledgedAt:ctx.deps.unattendedAck?.get()??null}
  }
  // 连接页只读事项和成果，避免 list/detail 间接刷新执行者额度。
  const connectionsRead = {
    list(query: WorkbenchListQuery) {
      const { tasks } = store.listPage(query)
      return { tasks: tasks.map(task => ({ id: task.id, title: task.title, updatedAt: task.updatedAt, phase: phaseOf(task, state.runsByTask.get(task.id)) })) }
    },
    detail: (id: string) => ({ artifacts: store.artifacts(id) }),
  }
  // The experimental map needs only the roster inputs. Full list/detail reads
  // also maintain quota state and inspect scripts, neither is part of the map.
  const rosterRead = {
    attention,
    // 话题显示 30 天，普通口语候选只有 7 天。已经确定的 id 单独按主人和归档状态核对。
    candidate(id: string) {
      const view = projectActivity(id)
      if (!view || view.requestId) return null
      const task = store.get(id), run = state.runsByTask.get(id)
      if (run && !isReplied(run)) return null
      const restartRequired = !run && continuation(task).mode !== 'resume'
      const { title, path, providerId, updatedAt, error } = task
      return { id, title, path, providerId, updatedAt, error, phase: view.phase, restartRequired }
    },
    list(query: WorkbenchListQuery) {
      const { tasks, page } = store.listPage(query)
      const ids = tasks.map(t => t.id)
      const imported = store.undispatchedSources(ids)
      const checks = store.goals.forRoster(ids, id => {
        const run = state.runsByTask.get(id)
        return run && `${run.identity}:${run.turnSeq}`
      })
      return { tasks: tasks.map(task => {
        const run = state.runsByTask.get(task.id)
        return { id: task.id, status: task.status, phase: phaseOf(task, run), check: checks.get(task.id),
          ...(!run && TERMINAL_TASK_STATUSES.includes(task.status) && imported.has(task.id) ? { importedOnly: true } : {}),
          ...(task.error === 'provider_quota_exhausted' ? { quota: true } : {}),
          ...(task.error === 'writer_not_closed' ? { writerExit: 'unconfirmed' } : {}),
          ...(run?.networkSuspended && !run.networkSuspended.pending ? { networkSuspended: { since: run.networkSuspended.since } } : {}) }
      }), page }
    },
    detail(id: string) {
      const running = state.runsByTask.get(id)
      return { permissions: running?.permissions.pending() ?? [], questions: running?.questions.pending() ?? [] }
    },
  }
  function detail(id:string,options:{since?:number;sinceCursor?:number}={}) {
    const detail=store.detail(id,options),running=state.runsByTask.get(id)
    const runtime=runtimeSnapshot(running)
    const subscription=store.wechatNotifications.subscription(id)
    const wechatNotifications={enabled:!!subscription?.enabled,notices:store.wechatNotifications.list(id).slice(-10).map(({id,runId,kind,status,reason,createdAt})=>({id,runId,kind,status,reason,createdAt}))}
    // 工作区脚本(2026-10-20)只进详情:读 tendhearth.json 要跑 git,列表不背这个;原文给桌面的确认框。
    const view=taskView(detail.task,true),scripts=view.worktree?domains.scripts?.(id)??null:null
    const detailMarks=agentsOf([id]),quotaHandoff=domains.quotaHandoff?.(id)??null
    const result={...detail,...(store.ledger.enabled(id)?{...(store.ledger.terminals.list(id).length?{terminalParticipants:store.ledger.terminals.list(id)}:{}),agentRuns:store.ledger.agents(id),...store.ledger.recent(id)}:{}),events:detail.events.map(readableExecutionEvent),wechatNotifications,quotaHandoff,...(runtime?{runtime}:{}),execution:store.execution.choice(id),lastExecution:store.execution.last(id),attachments:store.attachments.list(id),task:withAgents(scripts&&view.worktree?{...view,worktree:{...view.worktree,scripts}}:view,detailMarks),agentNames:agentNamesOf([...store.ledger.agents(id).map(a=>a.executor),view.providerId,...(detailMarks.agents.get(id)??[]),...handoffIds(quotaHandoff)]),inputs:store.liveInputs.list(id),questions:running?.questions.pending()??[],
      // The timeline stays live through cancellation and process cleanup;
      // accepting supplemental input is a separate, narrower capability.
      ...(running?{runId:running.identity}:{}),
      ...(running&&!running.cancelled&&!running.finishing&&!running.uncertain?{inputMode:inputMode(running)}:{}),
      permissions:running?.permissions.pending() ?? [],...(!running ? {continuation:continuation(store.get(id)),...(store.source(id)?.firstDispatchedAt===null?{requiresExternalClose:true}:{})} : {})}
    return result
  }

  return { held,waitingFor,runtimeSnapshot,inputMode,isReplied,phaseOf,projectActivity,taskView,attention,petActivities,projects,validateProject,addProject,list,detail,rosterRead,connectionsRead }
}
export type ViewDomain = ReturnType<typeof makeViewDomain>
