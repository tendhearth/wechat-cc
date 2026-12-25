import {afterEach,expect,it,vi} from 'vitest'
import {mkdtempSync,mkdirSync,realpathSync,renameSync,symlinkSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {randomUUID} from 'node:crypto'
import {openTestDb} from '../../lib/db'
import {removeTempDir} from '../../lib/test-temp'
import {makeWorkbenchStore} from '../../adapters/store/workbench/store'
import {makeMatterStore} from '../../adapters/store/matters-store'
import {makePlacesStore} from '../../adapters/store/places-store'
import {createProviderRegistry} from '../../app/provider-registry'
import {MANAGED_NATIVE_CAPABILITIES,MANAGED_API_CAPABILITIES,UNATTENDED_CAPABILITIES} from '../../domain/workbench/executor-capabilities'
import type {UsageSnapshot} from '../../domain/subscription-usage'
import type {AgentEvent,AgentRuntimeSnapshot,SpawnContext} from '../../ports/agent-provider'
import {AsyncQueue} from '../../lib/async-queue'
import {makeWorkbenchService} from './service'
import {ledgerRoutes} from './ledger-routes'
import {createOpenAiAgentProvider} from '../../adapters/executors/openai/openai-agent-provider'
import {scriptedOpenAiModel,scriptedMcpTools} from '../../test-support/executors/openai-scripted'
import {collectTurn} from '../../ports/agent-provider'
import {MatterPlanRequest} from '../../../packages/protocol/src/desktop-api'
import {prepareChatApprovalPrompt} from '../../adapters/executors/chat-approval'
import {TIER_PROFILES} from '../../domain/user-tier'

const cleanups:Array<()=>Promise<void>>=[]
afterEach(async()=>{for(const cleanup of cleanups.splice(0))await cleanup()})
// Windows 上目录里还有别人刚关的句柄时 rename 报 EBUSY/EPERM,稍等就好;别的平台、别的错照抛。
async function renameWhenFree(from:string,to:string){
  for(let i=0;;i++){
    try{renameSync(from,to);return}catch(error){
      const code=(error as NodeJS.ErrnoException).code
      if(process.platform!=='win32'||(code!=='EBUSY'&&code!=='EPERM')||i>=50)throw error
      await new Promise(resolve=>setTimeout(resolve,100))
    }
  }
}

function setup(retained=false,extra:Partial<Parameters<typeof makeWorkbenchService>[0]>={}){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'cc-matter-plan-'))),project=join(root,'project'),stateDir=join(root,'state');mkdirSync(project);mkdirSync(stateDir)
  const db=openTestDb(),store=makeWorkbenchStore(db),matters=makeMatterStore(db),registry=createProviderRegistry()
  const calls:Array<{executor:string;context:SpawnContext;text:string;queue:AsyncQueue<AgentEvent>;idle?:(mode?:AgentRuntimeSnapshot['input'])=>void}>=[],reports:string[]=[],order:string[]=[]
  let nextBlock:null|'quota'|'ack'=null
  for(const executor of ['codex','claude','openai'])registry.register(executor,{async spawn(_p,context){
    const queue=new AsyncQueue<AgentEvent>()
    order.push(`spawn:${executor}`)
    if(retained&&executor==='codex'){
      let snapshot:AgentRuntimeSnapshot={retained:true,foreground:'running',backgroundCount:0,input:'send'}
      return {workbenchRuntime:{events:queue.iterable(),snapshot:()=>snapshot,start(text){calls.push({executor,context,text,queue,idle:(input=snapshot.input)=>{snapshot={...snapshot,foreground:'idle',input}}})},async submit(_id,text){snapshot={...snapshot,foreground:'running'};calls.push({executor,context,text,queue,idle:(input=snapshot.input)=>{snapshot={...snapshot,foreground:'idle',input}}});}},async *dispatch(){},async close(){order.push(`close:${executor}`);queue.end()}}
    }
    return {dispatch(text){calls.push({executor,context,text,queue});return queue.iterable()},async close(){order.push(`close:${executor}`);queue.end()}}
  }},{displayName:executor,canResume:()=>executor!=='openai',workbench:executor==='openai'?MANAGED_API_CAPABILITIES:MANAGED_NATIVE_CAPABILITIES})
  const opts={store,registry,stateDir,managedWorkspaceRoot:join(root,'Tasks'),ownerChatId:()=>'owner',matters,
    usage:(id:string):UsageSnapshot|null=>id==='claude'&&nextBlock==='quota'?{providerId:'claude',plan:null,fetchedAt:Date.now(),exhausted:true,windows:[{name:'5h',usedPercent:100,resetsAt:Date.now()+3600_000,durationMins:300}]}:null,
    executionConflict:()=>false,reports:{enqueue(id:string){reports.push(id)}}}
  Object.assign(opts,extra)
  let service=makeWorkbenchService(opts)
  cleanups.push(async()=>{await service.shutdown();db.close();removeTempDir(root)})
  const request=()=>({requestId:randomUUID(),target:{kind:'managed' as const},title:'出插图',legs:[{executor:'codex',brief:'出三张图'}]})
  const create=async()=>{const result=await service.matterPlan(request());await expect.poll(()=>calls.length).toBe(1);return result.task.id}
  const finish=async(index:number,text='已完成。',error=false)=>{const call=calls[index]!;call.idle?.();call.queue.push({kind:'init',sessionId:call.context.resumeSessionId??`session-${index}`});call.queue.push({kind:'text',itemId:'private',text:'RAW_TRANSCRIPT_CANARY'});call.queue.push({kind:'text',itemId:'final',text});if(error)call.queue.push({kind:'error',message:'synthetic_failure'});else call.queue.push({kind:'result',sessionId:call.context.resumeSessionId??`session-${index}`,numTurns:1,durationMs:1});if(!call.idle)call.queue.end()}
  return {root,project,db,store,matters,registry,calls,reports,order,request,create,finish,blockNext(mode:typeof nextBlock){nextBlock=mode;if(mode==='ack')registry.get('claude')!.opts.workbench=UNATTENDED_CAPABILITIES},get service(){return service},async restart(overrides:Partial<Parameters<typeof makeWorkbenchService>[0]>={}){await service.shutdown();service=makeWorkbenchService({...opts,...overrides})}}
}

it.each([false,true])('creates an ordinary task with one report and no ledger (retained=%s)',async retained=>{
  const f=setup(retained),request={...f.request(),title:'整理插图',legs:[{executor:'codex',brief:'整理插图'}]}
  const first=await f.service.matterPlan(request),id=first.task.id
  expect((await f.service.matterPlan(request)).receipt).toEqual(first.receipt)
  await expect.poll(()=>f.calls.length).toBe(1)
  expect(f.store.list()).toHaveLength(1)
  expect(f.matters.list({kind:'task'})).toHaveLength(1)
  expect(f.matters.get(id)?.originMatterId).toBeTruthy()
  expect(f.service.detail(id).agentRuns).toBeUndefined()
  expect(f.calls[0]!.text).not.toContain('matter_ledger_data')
  await f.finish(0)
  await expect.poll(()=>f.reports).toEqual([id])
  expect(f.calls).toHaveLength(1)
  await expect(f.service.matterPlan({...request,legs:[{executor:'claude',brief:'接着做'}]})).rejects.toThrow('creation_conflict')
})

it.each([0,2])('rejects %s legs with a Chinese explanation and creates nothing',async length=>{
  const f=setup(),route=ledgerRoutes({workbench:f.service,resolveAdminChatId:()=>'owner'})['POST /v1/matter/plan']!
  const result=await route(new URLSearchParams(),{...f.request(),legs:Array.from({length},()=>({executor:'codex',brief:'整理插图'}))},{tier:'admin',origin:'session',chatId:'owner'})
  expect(result.status).toBe(400)
  expect(result.body).toMatchObject({error:'invalid_matter_plan',approved:false,message:expect.stringContaining('一次只交给一位')})
  expect(JSON.stringify(result.body)).toContain('没建成')
  expect(f.store.list()).toEqual([])
  expect(f.calls).toEqual([])
})

it('fills the desktop default before showing the approval card and keeps the original input bound to it',async()=>{
 const context={scope:'default-executor-turn'},caller={chatId:'owner',provider:'codex'}
 const f=setup(false,{defaultProvider:'claude',planConversation:()=>context})
 const {requestId:_id,...body}=f.request(),input={...body,title:'加个收藏',legs:[{brief:'加一个收藏按钮'}]}
 const shown=structuredClone(input),tool='mcp__wechat__matter_plan'
 expect(MatterPlanRequest.safeParse(input).success).toBe(true)
 expect(f.service.entryOptions({ownerKey:'owner',surface:'desktop'}).defaultProviderId).toBe('claude')
 const {prompt:card}=await prepareChatApprovalPrompt('Codex',tool,shown,'test',{
   resolveMatterPlan:(args,chatId,provider)=>f.service.matterPlanPreview(args as typeof input,{chatId,provider}),
 },'owner')
 expect(card).toContain('确认交办：加个收藏')
 expect(card).toContain('第 1 棒 · claude：\n│ 加一个收藏按钮')
 expect(shown.legs).toEqual([{executor:'claude',brief:'加一个收藏按钮'}])
 expect(f.calls).toEqual([])
 f.service.noteMatterApproval(tool,input,caller)
 expect(f.service.matterApprovalStatus(tool,shown,caller)).toBe(true)
 const route=ledgerRoutes({workbench:f.service,resolveAdminChatId:()=>'owner',planConversation:()=>context})['POST /v1/matter/plan']!
 const post=(args:unknown)=>route(new URLSearchParams(),args,{tier:'admin',origin:'session',...caller})
 f.blockNext('quota')
 expect(await post(input)).toMatchObject({status:409,body:{error:'provider_quota_exhausted',approved:true}})
 expect(f.calls).toEqual([])
 f.blockNext(null)
 const result=await post(input)
 expect(result).toMatchObject({status:202,body:{task:{providerId:'claude'}}})
 f.blockNext('quota')
 expect(await post(input)).toEqual(result)
 expect(await post(shown)).toEqual(result)
 await expect.poll(()=>f.calls.map(call=>call.executor)).toEqual(['claude'])
})

it.each(['quota','ack'] as const)('replays the accepted default when it is blocked by %s',async block=>{
 const f=setup(false,{defaultProvider:'claude'})
 const input={...f.request(),legs:[{brief:'加收藏'}]}
 const first=await f.service.matterPlan(input)
 await expect.poll(()=>f.calls.map(call=>call.executor)).toEqual(['claude'])
 f.blockNext(block)
 expect((await f.service.matterPlan(input)).receipt).toEqual(first.receipt)
 await expect(f.service.matterPlan({...input,legs:[{brief:'改成导出'}]})).rejects.toThrow('creation_conflict')
 await expect(f.service.matterPlan({...input,legs:[{executor:'codex',brief:'加收藏'}]})).rejects.toThrow('creation_conflict')
 expect(f.calls).toHaveLength(1)
})

it('replays the accepted default after the configured default changes',async()=>{
 const f=setup(false,{defaultProvider:'claude'})
 const input={...f.request(),legs:[{brief:'加收藏'}]}
 const first=await f.service.matterPlan(input)
 await expect.poll(()=>f.calls.map(call=>call.executor)).toEqual(['claude'])
 await f.finish(0)
 await f.restart({defaultProvider:'codex'})
 expect(f.service.planExecutors().defaultProviderId).toBe('codex')
 expect((await f.service.matterPlan(input)).receipt).toEqual(first.receipt)
 expect(f.calls).toHaveLength(1)
})

it.each([
 ['quota','额度已用完'],
 ['ack','请先在电脑上确认免审执行'],
] as const)('explains why the configured default is blocked by %s',async(block,reason)=>{
 const f=setup(false,{defaultProvider:'claude'})
 f.blockNext(block)
 const input={...f.request(),legs:[{brief:'加收藏'}]}
 const route=ledgerRoutes({workbench:f.service,resolveAdminChatId:()=>'owner'})['POST /v1/matter/plan']!
 const post=()=>route(new URLSearchParams(),input,{tier:'admin',origin:'session',chatId:'owner'})
 expect(await post()).toMatchObject({status:409,body:{error:'unavailable_provider',message:expect.stringContaining('当前可用的执行者 id：codex、openai')}})
 expect(await post()).toMatchObject({body:{message:expect.stringContaining(reason)}})
 for(const id of ['codex','openai'])f.registry.get(id)!.opts.workbench=undefined
 const result=await post()
 expect(result).toMatchObject({body:{message:expect.stringContaining(reason)}})
 expect(result.body).not.toMatchObject({message:expect.stringContaining('连接一位工作执行者')})
 expect(f.calls).toEqual([])
})

it.each([
 {label:'two executors at once',legs:[{executor:'codex',brief:'改'},{executor:'claude',brief:'检查'}],status:400,error:'invalid_matter_plan',message:'一次只交给一位'},
 {label:'no available executor',legs:[{brief:'改'}],empty:true,status:409,error:'unavailable_provider',message:'现在没有可用的执行者'},
 {label:'unknown executor',legs:[{executor:'CC',brief:'改'}],status:409,error:'unavailable_provider',message:'当前可用的执行者 id：codex、claude、openai'},
 {label:'no default with other executors available',legs:[{brief:'改'}],status:409,error:'unavailable_provider',message:'当前可用的执行者 id：codex、claude、openai'},
])('rejects $label with actionable feedback',async({legs,empty,status,error,message})=>{
 const f=setup()
 if(empty)for(const id of f.registry.list())f.registry.get(id)!.opts.workbench=undefined
 const input={...f.request(),legs}
 expect(MatterPlanRequest.safeParse(input).success).toBe(status!==400)
 const route=ledgerRoutes({workbench:f.service,resolveAdminChatId:()=>'owner'})['POST /v1/matter/plan']!
 expect(await route(new URLSearchParams(),input,{tier:'admin',origin:'session',chatId:'owner'})).toMatchObject({
   status,body:{error,approved:false,message:expect.stringContaining(message)},
 })
 expect(f.store.list()).toEqual([])
 expect(f.calls).toEqual([])
})

it('manual handoff closes a quiet retained executor without reporting it a second time',async()=>{
  const f=setup(true),id=await f.create();await f.finish(0)
  await expect.poll(()=>JSON.stringify(f.store.steps(id))).toContain('已完成。')
  await expect.poll(()=>f.reports).toEqual([id])
  await f.service.matterHandoff(id,'openai','主人手动换人')
  await expect.poll(()=>f.calls.map(call=>call.executor)).toEqual(['codex','openai'])
  expect(f.order).toEqual(['spawn:codex','close:codex','spawn:openai'])
  expect(f.calls[1]!.text).toContain('matter_ledger_data')
  expect(f.calls[1]!.text).not.toContain('RAW_TRANSCRIPT_CANARY')
  expect(f.reports).toEqual([id])
})

it('plan route rejects visitors, unrelated chats and nonconversation sources without creating work',async()=>{
  const f=setup(),route=ledgerRoutes({workbench:f.service,resolveAdminChatId:()=>'owner'})['POST /v1/matter/plan']!
  for(const caller of [undefined,{tier:'guest',origin:'session',chatId:'owner'},{tier:'admin',origin:'session',chatId:'other'},{tier:'admin',origin:'operator'},{tier:'admin',origin:'session',sharedTurn:'ambiguous',turnChatId:'owner'}]){
    expect(await route(new URLSearchParams(),f.request(),caller as never)).toMatchObject({status:403})
  }
  expect(f.store.list()).toEqual([]);expect(f.calls).toEqual([])
})

it('a creation transaction failure leaves no matter, baton or running executor',async()=>{
  const f=setup()
  f.db.exec("CREATE TRIGGER reject_plan BEFORE INSERT ON workbench_entry_requests BEGIN SELECT RAISE(ABORT,'synthetic_plan_fault'); END")
  await expect(f.service.matterPlan(f.request())).rejects.toThrow('synthetic_plan_fault')
  expect(f.store.list()).toEqual([])
  expect(f.db.query('SELECT * FROM matter_agents').all()).toEqual([]);expect(f.calls).toEqual([])
})

it.each(['inbound','background'] as const)('unapproved %s model tool call never reaches matter creation',async source=>{
  const f=setup(),input=f.request(),cards:string[]=[],route=ledgerRoutes({workbench:f.service,resolveAdminChatId:()=>'owner'})['POST /v1/matter/plan']!
  const bridge=scriptedMcpTools({tools:[{name:'matter_plan',server:'wechat'}],call:async(_name,body)=>JSON.stringify(await route(new URLSearchParams(),body,{tier:'admin',origin:'session',chatId:'owner'}))})
  const model=scriptedOpenAiModel([{calls:[{name:'matter_plan',input}]},{text:'未交办。'}])
  const provider=createOpenAiAgentProvider({makeChatModel:()=>model.model,makeMcpBridge:async()=>bridge.bridge,approval:{adminFor:()=>'owner',askUser:async(_chat,prompt)=>{cards.push(prompt);return 'deny'}}})
  const session=await provider.spawn({alias:'offline',path:'/tmp'},{tierProfile:TIER_PROFILES.admin,permissionMode:'strict',chatId:'owner'})
  try{await collectTurn(session.dispatch('安排插图',undefined,{source}))}finally{await session.close()}
  expect(cards).toHaveLength(source==='inbound'?1:0)
  expect(bridge.calls).toEqual([]);expect(f.store.list()).toEqual([]);expect(f.calls).toEqual([])
})

it('replaying a plan request does not create another matter; changing the brief conflicts',async()=>{
  const f=setup(),request=f.request(),first=await f.service.matterPlan(request)
  expect((await f.service.matterPlan(request)).receipt).toEqual(first.receipt)
  await expect(f.service.matterPlan({...request,legs:[{...request.legs[0]!,brief:'换了分工'}]})).rejects.toThrow('creation_conflict')
  await expect.poll(()=>f.calls.length).toBe(1)
  expect(f.store.list()).toHaveLength(1)
})


it('same normalized plan in one owner turn has one durable receipt; different content or turn has another',async()=>{
 const f=setup(),input=f.request(),{requestId:_id,...body}=input
 const caller={scope:'owner-turn-1',path:f.project}
 const [a,b]=await Promise.all([f.service.matterPlan(body,caller),f.service.matterPlan({...body,title:'  出插图  ',legs:body.legs.map(l=>({...l,brief:'  '+l.brief+'  '}))},caller)])
 expect(b.receipt).toEqual(a.receipt)
 await f.restart()
 expect((await f.service.matterPlan(body,caller)).receipt).toEqual(a.receipt)
 const c=await f.service.matterPlan({...body,title:'另一件事'},caller)
 const d=await f.service.matterPlan(body,{...caller,scope:'owner-turn-2'})
 expect(c.receipt.requestId).not.toBe(a.receipt.requestId)
 expect(d.receipt.requestId).not.toBe(a.receipt.requestId)
 expect(f.store.list()).toHaveLength(3)
})

it.each(['relay-lab','RELAY-LAB','id','path','current'] as const)('resolves %s to a catalog project without a model-generated id',async kind=>{
 const f=setup();f.service.addProject({path:f.project,providerId:'claude'})
 // Registered names are authoritative, not the folder basename.
 const g=setup(false,{registeredProjects:()=>[{alias:'relay-lab',path:f.project}]})
 const p=g.service.entryOptions({ownerKey:'owner',surface:'desktop'}).projects.find(p=>p.path===f.project)!
 const {requestId:_id,target:_target,...body}=g.request()
 const input={...body,...(kind==='current'?{}:{project:kind==='id'?p.id:kind==='path'?f.project:kind})}
 const result=await g.service.matterPlan(input,{scope:'turn',path:f.project})
 expect(result.task.path).toBe(f.project)
 expect(g.store.list()).toHaveLength(1)
})

it.each([
 {label:'invented projectId',input:{target:{kind:'project',projectId:'p-00000000000000000000',base:'relay-lab'}}},
 {label:'local target',input:{target:{kind:'local'}}},
 {label:'project without id',input:{target:{kind:'project'}}},
 {label:'missing project outside catalog',input:{}},
 {label:'unknown project',input:{project:'made-up'}},
])('acceptance input $label returns a useful project error and creates nothing',async row=>{
 const f=setup(),g=setup(false,{registeredProjects:()=>[{alias:'relay-lab',path:f.project}]}),{requestId:_id,target:_target,...body}=g.request()
 const route=ledgerRoutes({workbench:g.service,resolveAdminChatId:()=>'owner',planConversation:()=>({scope:'turn',path:g.project})})['POST /v1/matter/plan']!
 const result=await route(new URLSearchParams(),{...body,...row.input},{tier:'admin',origin:'session',chatId:'owner',sessionKey:'openai/offline/owner'})
 expect(result.status).toBeGreaterThanOrEqual(400)
 expect(result.body).toMatchObject({error:expect.any(String),message:expect.stringContaining('relay-lab')})
 expect(JSON.stringify(result.body)).toContain('没建成')
 expect(g.store.list()).toHaveLength(0)
})

it('duplicate registered names require an exact catalog id or path instead of guessing',async()=>{
 const a=setup(),b=setup(),f=setup(false,{registeredProjects:()=>[{alias:'Relay-Lab',path:a.project},{alias:'relay-lab',path:b.project}]})
 const {requestId:_id,target:_target,...body}=f.request()
 const route=ledgerRoutes({workbench:f.service,resolveAdminChatId:()=>'owner',planConversation:()=>({scope:'turn',path:f.project})})['POST /v1/matter/plan']!
 const result=await route(new URLSearchParams(),{...body,project:'RELAY-LAB'},{tier:'admin',origin:'session',chatId:'owner'})
 expect(result.body).toMatchObject({error:'matter_project_ambiguous',message:expect.stringContaining('重名')})
 // 比对解析后的文字:JSON 文本里 Windows 路径的反斜杠是转义过的。
 const message=(result.body as {message:string}).message
 expect(message).toContain(a.project)
 expect(message).toContain(b.project)
 expect(f.store.list()).toHaveLength(0)
})

it.each(['native_session_busy','unavailable_provider','invalid_matter_plan'] as const)('approved plan %s failure explicitly explains approval and recovery',async code=>{
 const f=setup(false,{...(code==='native_session_busy'?{executionConflict:()=>true}:{}),planConversation:()=>({scope:'approved-turn'})})
 const request=f.request()
 if(code==='unavailable_provider')request.legs[0]!.executor='relay-unregistered'
 if(code==='invalid_matter_plan')request.legs=[]
 f.service.noteMatterApproval('mcp__wechat__matter_plan',request,{chatId:'owner',provider:'openai'})
 const route=ledgerRoutes({workbench:f.service,resolveAdminChatId:()=>'owner'})['POST /v1/matter/plan']!
 const result=await route(new URLSearchParams(),request,{tier:'admin',origin:'session',chatId:'owner'})
 expect(result.status).toBeGreaterThanOrEqual(400)
 expect(result.body).toMatchObject({error:code,message:expect.stringContaining('主人已批准')})
 expect(JSON.stringify(result.body)).toContain('没建成')
 expect(JSON.stringify(result.body)).toContain(code==='native_session_busy'?'工作区':code==='unavailable_provider'?'执行者':'一次只交给一位')
 expect(f.store.list()).toHaveLength(0)
})

it('daemon pins the approved original project input even if its name now resolves elsewhere',async()=>{
 const a=setup(),b=setup();let named=a.project
 const context={scope:'live-owner-turn',path:b.project}
 const f=setup(false,{registeredProjects:()=>[{alias:'relay-lab',path:named},{alias:'old-project',path:a.project}],planConversation:()=>context})
 const {requestId:_id,target:_target,...body}=f.request(),input={...body,project:'relay-lab'},caller={chatId:'owner',provider:'openai'}
 const shown=f.service.matterPlanPreview(input,caller)
 f.service.noteMatterApproval('mcp__wechat__matter_plan',input,caller)
 named=b.project
 expect((await f.service.matterPlan(input,context)).task.path).toBe(shown.projectPath)
 expect(f.store.list()[0]!.path).toBe(a.project)
 expect(f.service.matterApprovalStatus('mcp__wechat__matter_plan',input,caller)).toBe(true)
 expect(f.service.matterApprovalStatus('mcp__wechat__matter_plan',{...input,title:'别的'},caller)).toBe(false)
})

it('a bypassed tool invocation never claims the owner clicked approval',async()=>{
 const f=setup(false,{executionConflict:()=>true,planConversation:()=>({scope:'turn'})})
 const route=ledgerRoutes({workbench:f.service,resolveAdminChatId:()=>'owner'})['POST /v1/matter/plan']!
 const result=await route(new URLSearchParams(),f.request(),{tier:'admin',origin:'session',chatId:'owner',sessionKey:'openai/lab/owner'})
 expect(result.body).toMatchObject({error:'native_session_busy',approved:false})
 expect(JSON.stringify(result.body)).not.toContain('主人已批准')
 expect(JSON.stringify(result.body)).toContain('没建成')
})

it('a long live turn retains the accepted project binding for a delayed retry',async()=>{
 const a=setup(),b=setup();let named=a.project
 const context={scope:'long-live-turn',path:b.project},caller={chatId:'owner',provider:'openai'}
 const f=setup(false,{registeredProjects:()=>[{alias:'relay-lab',path:named},{alias:'old-project',path:a.project}],planConversation:()=>context})
 const {requestId:_id,target:_target,...body}=f.request(),input={...body,project:'relay-lab'}
 f.service.matterPlanPreview(input,caller);f.service.noteMatterApproval('mcp__wechat__matter_plan',input,caller)
 const first=await f.service.matterPlan(input,context)
 named=b.project
 const future=Date.now()+16*60_000,clock=vi.spyOn(Date,'now').mockReturnValue(future)
 try{expect((await f.service.matterPlan(input,context)).receipt).toEqual(first.receipt);expect(f.store.list()).toHaveLength(1)}finally{clock.mockRestore()}
})

it('an accepted external structured-target request replays even after the project folder disappears',async()=>{
 const f=setup();f.service.addProject({path:f.project,providerId:'claude'})
 const p=f.service.entryOptions({ownerKey:'owner',surface:'desktop'}).projects[0]!,input={...f.request(),target:{kind:'project' as const,projectId:p.id}}
 const first=await f.service.matterPlan(input)
 // 先等任务真的派出去:受理之后服务还会在项目文件夹里做准备,Windows 上有句柄开着时改名报 EBUSY
 // (合并队列 46228960722 等四次)。这条要测的是「受理之后文件夹没了」,不是和准备抢时间。
 await expect.poll(()=>f.calls.length).toBe(1)
 await renameWhenFree(f.project,join(f.root,'moved-project'))
 expect((await f.service.matterPlan(input)).receipt).toEqual(first.receipt)
 expect(f.store.list()).toHaveLength(1)
})

it('same turn overlapping approval previews retain the first target rather than overwrite its card',async()=>{
 const a=setup(),b=setup();let named=a.project
 const context={scope:'overlapping-cards',path:b.project},caller={chatId:'owner',provider:'codex'}
 const f=setup(false,{registeredProjects:()=>[{alias:'relay-lab',path:named},{alias:'old-project',path:a.project}],planConversation:()=>context})
 const {requestId:_id,target:_target,...body}=f.request(),input={...body,project:'relay-lab'}
 const first=f.service.matterPlanPreview(input,caller)
 named=b.project
 expect(f.service.matterPlanPreview(input,caller).projectPath).toBe(first.projectPath)
 f.service.noteMatterApproval('mcp__wechat__matter_plan',input,caller)
 expect((await f.service.matterPlan(input,context)).task.path).toBe(first.projectPath)
})

it('project approval preview checks owner identity before resolving or exposing the catalog',()=>{
 const f=setup(false,{planConversation:()=>({scope:'unrelated-admin'})})
 expect(()=>f.service.matterPlanPreview({...f.request(),target:undefined,project:'private-project'},{chatId:'other-admin',provider:'openai'})).toThrow('matter_ledger_forbidden')
 expect(f.store.list()).toHaveLength(0)
})

it('handoff failure retains approval after MCP trims the brief',async()=>{
 const f=setup(false,{planConversation:()=>({scope:'handoff-turn'})}),id=await f.create()
 const args={matter:id,executor:'relay-unregistered',brief:'  接着做  '}
 f.service.noteMatterApproval('mcp__wechat__matter_handoff',args,{chatId:'owner',provider:'openai'})
 const route=ledgerRoutes({workbench:f.service,resolveAdminChatId:()=>'owner'})['POST /v1/matter/relay']!
 const result=await route(new URLSearchParams(),{...args,brief:'接着做'},{tier:'admin',origin:'session',chatId:'owner'})
 expect(result.body).toMatchObject({error:'unavailable_provider',approved:true,message:expect.stringContaining('主人已批准')})
 expect(JSON.stringify(result.body)).toContain('没接成')
})

function registrationSetup(executionConflict=()=>false){
 const context={scope:'register-on-handoff'}
 const caller={chatId:'owner',provider:'openai',tier:'admin' as const,origin:'session' as const}
 const tool='mcp__wechat__matter_plan'
 const f=setup(false,{planPlaces:()=>places.list(),planConversation:()=>context,executionConflict})
 const places=makePlacesStore(f.db),addProject=vi.spyOn(f.store,'addProject')
 const addPlace=(name:string,root:string)=>places.add([{key:root,root,name,position:places.list().length,hidden:false}],1)
 const route=ledgerRoutes({workbench:f.service,resolveAdminChatId:()=>'owner',planConversation:()=>context})['POST /v1/matter/plan']!
 const input={title:'加个收藏',project:'rici',legs:[{executor:'claude',brief:'添加收藏'}]}
 const call=(body:unknown=input)=>route(new URLSearchParams(),body,caller)
 const card=async(body=input)=>(await prepareChatApprovalPrompt('OpenAI',tool,structuredClone(body),'test',{
  resolveMatterPlan:args=>f.service.matterPlanPreview(MatterPlanRequest.parse(args),caller),
 },'owner')).prompt
 const approve=(body=input)=>f.service.noteMatterApproval(tool,body,caller)
 return {f,input,call,card,approve,addPlace,addProject}
}

it.each(['rici','RICI','stored-basename','root'])('a stored place resolves via %s and displays its own folder',async match=>{
 const t=registrationSetup(),root=join(t.f.root,'stored-basename')
 mkdirSync(root)
 t.addPlace('rici',root)
 const input={...t.input,project:match==='root'?root:match}
 expect(await t.card(input)).toContain('工作区：rici（'+root+'）· 还没登记，批准后登记为工作项目')
 expect(t.addProject).not.toHaveBeenCalled()
 expect(t.f.store.projects()).toEqual([])
})

it('shows the actual registration folder and its saved symlink on the card',async()=>{
 const t=registrationSetup(),destination=join(t.f.root,'destination')
 t.addPlace('rici',t.f.project)
 renameSync(t.f.project,destination)
 symlinkSync(destination,t.f.project,process.platform==='win32'?'junction':'dir')
 expect(await t.card()).toContain(`工作区：rici（${destination}，由 ${t.f.project} 指过去）· 还没登记，批准后登记为工作项目`)
 t.approve()
 expect(await t.call()).toMatchObject({status:202,body:{task:{path:destination}}})
 expect(t.addProject).toHaveBeenCalledExactlyOnceWith({path:destination,name:'rici',providerId:'claude'})
})

it('a missing match or unknown path offers only candidate names',async()=>{
 const t=registrationSetup()
 t.addPlace('rici',t.f.project)
 for(const project of ['unknown',join(t.f.root,'other','rici')]){
  const result=await t.call({...t.input,project})
  expect(result.body).toMatchObject({error:'project_stale',message:expect.stringContaining('可选项目：rici。')})
  expect(JSON.stringify(result.body)).not.toContain(t.f.root)
 }
 expect(t.addProject).not.toHaveBeenCalled()
})

it('ambiguity lists matching place names without directory paths or identifiers',async()=>{
 const t=registrationSetup(),other=join(t.f.root,'rici')
 mkdirSync(other)
 t.addPlace('rici',t.f.project)
 t.addPlace('菜谱本',other)
 const result=await t.call()
 expect(result.body).toMatchObject({error:'matter_place_ambiguous',message:expect.stringContaining('可选项目：rici、菜谱本。')})
 expect(JSON.stringify(result.body)).not.toContain(t.f.root)
 expect(t.addProject).not.toHaveBeenCalled()
})

it('registration follows the approved card and a different project or path needs another card',async()=>{
 const t=registrationSetup(),other=join(t.f.root,'melu')
 mkdirSync(other)
 t.addPlace('rici',t.f.project)
 t.addPlace('melu',other)
 // The model supplied a folder basename as the project selector. Only the saved root is displayed.
 const input={...t.input,project:'project'}
 expect(await t.card(input)).toContain('工作区：rici（'+t.f.project+'）· 还没登记，批准后登记为工作项目')
 expect((await t.call(input)).body).toMatchObject({error:'matter_project_registration_requires_approval',approved:false})
 expect(t.addProject).not.toHaveBeenCalled()
 t.approve(input)
 expect((await t.call({...input,legs:[{executor:'codex',brief:'换分工'}]})).body)
  .toMatchObject({error:'matter_project_registration_requires_approval',approved:false})
 const result=await t.call(input)
 expect(result.status).toBe(202)
 expect(result.body).toMatchObject({task:{path:t.f.project,providerId:'claude'}})
 expect((await t.call(input)).body).toMatchObject({receipt:(result.body as {receipt:unknown}).receipt})
 expect(t.addProject).toHaveBeenCalledExactlyOnceWith({path:t.f.project,name:'rici',providerId:'claude'})
 const changed={...input,project:'melu'}
 expect((await t.call(changed)).body).toMatchObject({error:'matter_project_registration_requires_approval',approved:false})
 expect(await t.card(changed)).toContain('工作区：melu（'+other+'）· 还没登记，批准后登记为工作项目')
 const changedPath={...input,project:other}
 expect((await t.call(changedPath)).body).toMatchObject({error:'matter_project_registration_requires_approval',approved:false})
 expect(await t.card(changedPath)).toContain('工作区：melu（'+other+'）· 还没登记，批准后登记为工作项目')
 expect(t.addProject).toHaveBeenCalledTimes(1)
})

it('a missing place folder prevents the approval card and registration',async()=>{
 const t=registrationSetup()
 t.addPlace('rici',join(t.f.root,'missing'))
 await expect(t.card()).rejects.toThrow('这个地方的文件夹不存在')
 expect((await t.call()).body).toMatchObject({error:'matter_place_invalid_path',approved:false})
 expect(t.addProject).not.toHaveBeenCalled()
})

it('an approved project survives a later workbench creation failure',async()=>{
 const t=registrationSetup(()=>true)
 t.addPlace('rici',t.f.project)
 await t.card()
 t.approve()
 expect((await t.call()).body).toMatchObject({error:'native_session_busy',approved:true})
 expect(t.addProject).toHaveBeenCalledExactlyOnceWith({path:t.f.project,name:'rici',providerId:'claude'})
 expect(t.f.store.projects()).toMatchObject([{path:t.f.project,name:'rici',providerId:'claude'}])
 expect(t.f.store.list()).toEqual([])
})

it('approval keeps the original stored folder if the place name later becomes ambiguous',async()=>{
 const t=registrationSetup(),other=join(t.f.root,'other')
 mkdirSync(other)
 t.addPlace('rici',t.f.project)
 expect(await t.card()).toContain('工作区：rici（'+t.f.project+'）')
 t.addPlace('rici',other)
 t.approve()
 expect((await t.call()).body).toMatchObject({task:{path:t.f.project}})
 expect(t.addProject).toHaveBeenCalledExactlyOnceWith({path:t.f.project,name:'rici',providerId:'claude'})
})

it('rejects approval when a different directory replaces the folder shown on the card',async()=>{
 const t=registrationSetup()
 t.addPlace('rici',t.f.project)
 await t.card()
 renameSync(t.f.project,join(t.f.root,'original-project'))
 mkdirSync(t.f.project)
 t.approve()
 expect(await t.call()).toMatchObject({status:409,body:{
  error:'matter_place_changed',approved:true,message:expect.stringContaining('这个文件夹和你确认的那个不是同一个了'),
 }})
 expect(t.addProject).not.toHaveBeenCalled()
 expect(t.f.store.projects()).toEqual([])
 expect(t.f.store.list()).toEqual([])
 expect(t.f.calls).toEqual([])
})

it('requires fresh approval for a replacement folder in the same turn',async()=>{
 const t=registrationSetup()
 t.addPlace('rici',t.f.project)
 await t.card()
 t.approve()
 renameSync(t.f.project,join(t.f.root,'original-project'))
 mkdirSync(t.f.project)
 expect(await t.call()).toMatchObject({status:409,body:{error:'matter_place_changed',approved:true}})
 await t.card()
 expect(await t.call()).toMatchObject({status:409,body:{error:'matter_project_registration_requires_approval',approved:false}})
 expect(t.addProject).not.toHaveBeenCalled()
 t.approve()
 const result=await t.call()
 expect(result).toMatchObject({status:202,body:{task:{path:t.f.project}}})
 expect(await t.call()).toMatchObject({status:202,body:{receipt:(result.body as {receipt:unknown}).receipt}})
 expect(t.addProject).toHaveBeenCalledExactlyOnceWith({path:t.f.project,name:'rici',providerId:'claude'})
 expect(t.f.store.list()).toHaveLength(1)
})

it('replays the original receipt when a retry selects the newly registered catalog ID',async()=>{
 const t=registrationSetup()
 t.addPlace('rici',t.f.project)
 await t.card()
 t.approve()
 const first=await t.call()
 expect(first.status).toBe(202)
 const projectId=t.f.service.projects()[0]!.id
 const retry=await t.call({...t.input,project:projectId})
 expect(retry).toMatchObject({status:202,body:{receipt:(first.body as {receipt:unknown}).receipt}})
 expect(t.f.store.list()).toHaveLength(1)
 expect(t.addProject).toHaveBeenCalledTimes(1)
})

it('reports project registration on dispatch failure only when this call added it',async()=>{
 const t=registrationSetup(()=>true)
 t.addPlace('rici',t.f.project)
 await t.card()
 t.approve()
 expect(await t.call()).toMatchObject({status:409,body:{
  error:'native_session_busy',approved:true,projectRegistered:true,message:expect.stringContaining('项目已经登记'),
 }})
 expect(t.f.store.projects()).toMatchObject([{path:t.f.project,name:'rici'}])
 expect(t.f.store.list()).toEqual([])
 const retry=await t.call({...t.input,project:t.f.service.projects()[0]!.id})
 expect(retry).toMatchObject({status:409,body:{error:'native_session_busy'}})
 expect(retry.body).not.toHaveProperty('projectRegistered')
 expect(t.addProject).toHaveBeenCalledTimes(1)
})

it.each(['moved','draining'])('replays accepted registration with a changed workspace state (%s)',async scenario=>{
 const t=registrationSetup()
 t.addPlace('rici',t.f.project)
 await t.card()
 t.approve()
 const first=await t.call()
 expect(first.status).toBe(202)
 if(scenario==='moved')renameSync(t.f.project,join(t.f.root,'moved-project'))
 else await t.f.service.shutdown()
 const {receipt}=first.body as {receipt:{requestId:string}}
 expect(await t.call()).toMatchObject({status:202,body:{receipt}})
 await expect(t.card()).resolves.toContain('确认交办')
 // A receipt alone does not authorize a different plan with the same ID.
 const target=t.f.store.entryRequests.get('owner',receipt.requestId)?.target
 expect(target).toMatchObject({kind:'project'})
 const {project:_project,...plan}=t.input
 expect(await t.call({...plan,requestId:receipt.requestId,title:'另一件事',target})).toMatchObject({status:409,body:{error:'creation_conflict'}})
 expect(t.addProject).toHaveBeenCalledTimes(1)
 expect(t.f.store.list()).toHaveLength(1)
})

it('keeps a desktop-added project basename ahead of an unregistered place with the same name',async()=>{
 const t=registrationSetup(),site=join(t.f.root,'site'),other=join(t.f.root,'other')
 mkdirSync(site)
 mkdirSync(other)
 t.f.service.addProject({path:site,name:'Personal Website',providerId:'claude'})
 t.addPlace('site',other)
 for(const project of ['site','SITE','Personal Website',site,t.f.service.projects()[0]!.id]){
  const card=await t.card({...t.input,project})
  expect(card).toContain('工作区：Personal Website（'+site+'）')
  expect(card).not.toContain('还没登记')
 }
 expect(await t.call({...t.input,project:'site'})).toMatchObject({status:202,body:{task:{path:site}}})
 expect(t.addProject).toHaveBeenCalledTimes(1)
})

it.each(['different','same'])('offers usable private selectors for places with the same basename and %s parent names',async scenario=>{
 const t=registrationSetup(),parents=['Documents','Projects']
 const roots=parents.map(parent=>join(t.f.root,parent,...(scenario==='same'?['Web']:[]),'site'))
 for(const root of roots){
  mkdirSync(root,{recursive:true})
  t.addPlace('site',root)
 }
 const input={...t.input,project:'site'}
 const result=await t.call(input)
 expect(result).toMatchObject({status:409,body:{error:'matter_place_ambiguous',placeChoices:parents.map(parent=>({
  label:scenario==='same'?`site（在 Web 下，上层目录有 ${parent}）`:`site（在 ${parent} 下）`,
  selector:expect.stringMatching(/^place:[a-f0-9]+$/),
 }))}})
 const {placeChoices}=result.body as {placeChoices:Array<{label:string;selector:string}>}
 expect(new Set(placeChoices.map(choice=>choice.selector)).size).toBe(2)
 expect(JSON.stringify(result.body)).not.toContain(t.f.root)
 for(const [i,choice] of placeChoices.entries()){
  await expect(t.card(input)).rejects.toThrow(choice.selector)
  const selected={...input,project:choice.selector}
  expect(await t.card(selected)).toContain('工作区：site（'+roots[i]+'）')
  expect(t.addProject).not.toHaveBeenCalled()
 }
 const selected={...input,project:placeChoices[1]!.selector}
 t.approve(selected)
 expect(await t.call(selected)).toMatchObject({status:202,body:{task:{path:roots[1]}}})
 expect(t.addProject).toHaveBeenCalledExactlyOnceWith({path:roots[1],name:'site',providerId:'claude'})
})
