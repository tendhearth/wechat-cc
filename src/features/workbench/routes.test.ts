import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { request as httpRequest } from 'node:http'
import { createInternalApi, type InternalApi } from '../../daemon/internal-api/index'
import { workbenchRoutes } from './routes'
import { makeMattersService } from '../../app/matters/service'
import { minTierFor } from '../../daemon/internal-api/route-tiers'
import {openDb} from '../../lib/db'
import {makeWorkbenchStore} from '../../adapters/store/workbench/store'
import {makeWorkbenchService} from './service'
import {createProviderRegistry} from '../../app/provider-registry'
import type {AgentExecutionChoice} from '../../ports/agent-provider'
import {MANAGED_NATIVE_CAPABILITIES} from '../../domain/workbench/executor-capabilities'
import {removeTempDir} from '../../lib/test-temp'

const TASK = {
  id: 'deadbeef', title: 'Draft', path: '/tmp/project', providerId: 'codex',
  status: 'queued', createdAt: 1, updatedAt: 1, error: null,
}
const MARK = {
  taskId: 'deadbeef', artifactSha256: 'a'.repeat(64), path: 'src/a.ts', afterSha256: null,
  mark: 'accepted' as const, comment: '', createdAt: 1,
}

function service(overrides: Record<string, unknown> = {}) {
  return {
    list: vi.fn(() => ({ tasks: [TASK], providers: [{ id: 'codex', displayName: 'Codex' }], defaultProvider: 'codex', canWechat: true })),
    detail: vi.fn((_id: string, opts?: { since?: number }) => ({ task: TASK, events: [], artifacts: [], version: 5, ...(opts?.since !== undefined ? { since: opts.since } : {}) })),
    changes: { wait: vi.fn(async () => 5) },
    create: vi.fn(() => TASK),
    continueTask: vi.fn(() => TASK),
    setArchived: vi.fn(() => ({ ...TASK, archivedAt: 123, canArchive: true })),
    cancel: vi.fn(async () => ({ ...TASK, status: 'cancelling' })),
    artifact: vi.fn(() => ({ name: 'draft.md', mime: 'text/markdown', size: 5, sha256: 'a'.repeat(64), contentBase64: 'aGVsbG8=' })),
    approve: vi.fn(() => undefined),
    resolvePermission: vi.fn(() => undefined),
    acknowledgeUnattended: vi.fn(() => 1_700_000_000_000),
    reviewList: vi.fn(() => []),
    markReviewFile: vi.fn(() => MARK),
    returnReviewFiles: vi.fn(() => TASK),
    ...overrides,
  }
}

describe('Workbench internal HTTP API', () => {
  it('marks a task as born on the desktop only for the desktop app operator token; other admin callers leave it unknown (2026-10-19)',async()=>{
    const input={requestId:crypto.randomUUID(),text:'Draft this',target:{kind:'managed'}}
    const result={receipt:{requestId:input.requestId,taskId:TASK.id,matterId:TASK.id,runId:crypto.randomUUID(),acceptedAt:1},task:TASK}
    const createEntry=vi.fn(()=>result),workbench=service({createEntry}),{request,operatorToken,adminToken}=await start(workbench)
    const post=(path:string,body:unknown,token:string)=>request(path,{method:'POST',body:JSON.stringify(body)},token)
    expect((await post('/v1/workbench/create-entry',input,operatorToken)).status).toBe(202)
    expect((await post('/v1/workbench/create-entry',{...input,requestId:crypto.randomUUID()},adminToken)).status).toBe(202)
    expect(createEntry.mock.calls.map(c=>(c as unknown[])[1])).toEqual([expect.objectContaining({surface:'desktop',origin:'desktop'}),expect.not.objectContaining({origin:expect.anything()})])
    // 请求体里自报出生地是不认的字段 ⇒ 400
    expect((await post('/v1/workbench/create-entry',{...input,origin:'app'},operatorToken)).status).toBe(400)
    expect((await post('/v1/workbench/create',{path:'/tmp/project',providerId:'codex',text:'new'},adminToken)).status).toBe(202)
    expect(workbench.create).toHaveBeenLastCalledWith({path:'/tmp/project',providerId:'codex',text:'new'})
    expect((await post('/v1/workbench/create',{path:'/tmp/project',providerId:'codex',text:'new',origin:'cli'},operatorToken)).status).toBe(202)
    expect(workbench.create).toHaveBeenLastCalledWith({path:'/tmp/project',providerId:'codex',text:'new',origin:'desktop'})
  })
  it('serves task entry only to operator and admin sessions with the configured owner context',async()=>{
    const input={requestId:crypto.randomUUID(),text:'Draft this',target:{kind:'managed'}},options={status:'ready',defaultProviderId:'codex',providers:[],projects:[]}
    const result={receipt:{requestId:input.requestId,taskId:TASK.id,matterId:TASK.id,runId:crypto.randomUUID(),acceptedAt:1},task:TASK}
    const entryOptions=vi.fn(()=>options),createEntry=vi.fn(()=>result),entryReceipt=vi.fn(()=>result)
    const {request,operatorToken,adminToken,trustedToken,trustedSessionToken,guestToken}=await start(service({entryOptions,createEntry,entryReceipt}))
    const routes=[['GET','/v1/workbench/entry-options',options],['POST','/v1/workbench/create-entry',result],['GET','/v1/workbench/entry-receipt?requestId='+input.requestId,result]] as const
    for(const [method,path,expected] of routes){
      const init={method,...(method==='POST'?{body:JSON.stringify(input)}:{})}
      for(const token of [guestToken,trustedToken,trustedSessionToken])expect((await request(path,init,token)).status).toBe(403)
      for(const token of [operatorToken,adminToken]){
        const response=await request(path,init,token)
        expect(response.status).toBe(method==='POST'?202:200);expect(await response.json()).toEqual(expected)
      }
      const route=path.split('?')[0]!
      expect((await request(route,{method:method==='POST'?'GET':'POST',body:method==='GET'?'{}':undefined},operatorToken)).status).toBe(404)
      for(const suffix of ['/extra','/','-extra'])expect((await request(route+suffix,init,operatorToken)).status).toBe(404)
    }
    expect(entryOptions).toHaveBeenCalledWith({ownerKey:'configured-owner',surface:'desktop'})
    expect(createEntry).toHaveBeenCalledWith(input,{ownerKey:'configured-owner',surface:'desktop'})
    expect(entryReceipt).toHaveBeenCalledWith(input.requestId,{ownerKey:'configured-owner',surface:'desktop'})
    expect(entryOptions).toHaveBeenCalledTimes(2);expect(createEntry).toHaveBeenCalledTimes(2);expect(entryReceipt).toHaveBeenCalledTimes(2)
  })

  it('rejects unknown entry fields and caller-supplied identity before calling the service',async()=>{
    const createEntry=vi.fn(),{request,operatorToken}=await start(service({createEntry}))
    const input={requestId:crypto.randomUUID(),text:'Draft',target:{kind:'managed'}}
    for(const key of ['path','ownerKey','ownerChatId','accountId','surface','scope','unexpected']){
      const response=await request('/v1/workbench/create-entry',{method:'POST',body:JSON.stringify({...input,[key]:'forged'})},operatorToken)
      expect(response.status).toBe(400);expect(await response.json()).toEqual({error:'invalid_entry'})
    }
    for(const body of [null,{}, {...input,target:{kind:'project',path:'/tmp'}},{...input,context:{source:'owner-chat',excerpts:[],ownerKey:'forged'}}])expect((await request('/v1/workbench/create-entry',{method:'POST',body:JSON.stringify(body)},operatorToken)).status).toBe(400)
    expect(createEntry).not.toHaveBeenCalled()
  })

  it('validates receipt queries and returns missing receipts without accepting a supplied owner',async()=>{
    let owner='configured-owner'
    const own=crypto.randomUUID(),foreign=crypto.randomUUID(),db=openDb({path:join(stateDir,'entry-receipts.sqlite')}),store=makeWorkbenchStore(db)
    const task=store.create({title:'Private',path:stateDir,ownerChatId:owner,providerId:'codex'}),runId=crypto.randomUUID()
    store.entryRequests.reserve({ownerKey:owner,requestId:own,canonicalRequestHash:'a'.repeat(64),target:{kind:'project',projectId:'p-'+'a'.repeat(20)},workspaceId:null,resolvedPath:stateDir,directoryIdentity:'1:1',providerId:'codex',execution:{defaults:'provider',model:null,reasoningEffort:null},materialSnapshot:[]})
    store.entryRequests.accept(owner,own,{taskId:task.id,matterId:task.id,runId,acceptedAt:1,resolvedPath:stateDir,directoryIdentity:'1:1'})
    const actual=makeWorkbenchService({store,registry:createProviderRegistry(),stateDir,ownerChatId:()=>owner}),entryReceipt=vi.spyOn(actual,'entryReceipt')
    try{
      const {request,operatorToken}=await start(actual as never,()=>owner)
      const response=await request('/v1/workbench/entry-receipt?requestId='+own,{},operatorToken)
      expect(response.status).toBe(200);expect(await response.json()).toMatchObject({receipt:{requestId:own,taskId:task.id,matterId:task.id,runId,acceptedAt:1},task:{id:task.id,title:'Private'}})
      for(const id of [foreign,own]){
        if(id===own)owner='different-owner'
        const missing=await request('/v1/workbench/entry-receipt?requestId='+id,{},operatorToken)
        expect(missing.status).toBe(404);expect(await missing.json()).toEqual({error:'not_found'})
      }
      for(const query of ['', '?requestId=bad',`?requestId=${own}&requestId=${own}`,`?requestId=${own}&ownerKey=configured-owner`,`?requestId=${own}&unknown=x`])expect((await request('/v1/workbench/entry-receipt'+query,{},operatorToken)).status).toBe(400)
      expect(entryReceipt).toHaveBeenCalledTimes(3)
    }finally{await actual.shutdown();db.close()}
  })

  it('keeps needs_connection as an options response and maps entry errors to stable JSON status codes',async()=>{
    const entryOptions=vi.fn(()=>({status:'needs_connection',defaultProviderId:null,providers:[],projects:[]})),createEntry=vi.fn()
    const {request,operatorToken}=await start(service({entryOptions,createEntry}),()=>null)
    const options=await request('/v1/workbench/entry-options',{},operatorToken)
    expect(options.status).toBe(200);expect(await options.json()).toMatchObject({status:'needs_connection'})
    expect(entryOptions).toHaveBeenCalledWith({ownerKey:'',surface:'desktop'})
    expect((await request('/v1/workbench/entry-options?ownerKey=forged',{},operatorToken)).status).toBe(400)
    const input={requestId:crypto.randomUUID(),text:'Draft',target:{kind:'managed'}}
    for(const [code,status] of [
      ['invalid_entry_owner',403],['creation_conflict',409],['project_stale',409],['managed_workspace_changed',409],
      ['entry_not_wired',503],['managed_workspace_unavailable',503],['invalid_managed_workspace',503],['workbench_stopping',503],
      ['invalid_entry',400],['invalid_request_id',400],['invalid_text',400],['invalid_title',400],['invalid_context',400],
      ['invalid_target',400],['invalid_execution',400],['invalid_provider',400],['invalid_attachment',400],['invalid_path',400],
      ['api_task_input_invalid',400],['api_task_attachment_invalid',400],['api_task_attachment_unsupported',422],
      ['workbench_attachments_unsupported',422],['workbench_execution_unsupported',422],['attachment_changed',409],['entry_expired',410],
      ['attachment_scope',404],['attachment_limit',413],['unattended_ack_required',422],['unavailable_provider',422],
    ] as const){
      createEntry.mockImplementationOnce(()=>{throw Error(code)})
      const response=await request('/v1/workbench/create-entry',{method:'POST',body:JSON.stringify(input)},operatorToken)
      expect(response.status,code).toBe(status);expect(await response.json()).toEqual({error:code==='attachment_scope'?'not_found':code})
    }
  })

  it('returns unavailable on each entry route before workbench is wired',async()=>{
    const {request,operatorToken}=await start()
    for(const [path,init] of [
      ['/v1/workbench/entry-options',{}],
      ['/v1/workbench/create-entry',{method:'POST',body:JSON.stringify({requestId:crypto.randomUUID(),text:'Draft',target:{kind:'managed'}})}],
      ['/v1/workbench/entry-receipt?requestId='+crypto.randomUUID(),{}],
    ] as const){const response=await request(path,init,operatorToken);expect(response.status).toBe(503);expect(await response.json()).toEqual({error:'workbench_not_wired'})}
  })

  it('preserves the desktop upload body contract while refusing forged identity fields',async()=>{
    const uploadAttachment=vi.fn(()=>({id:crypto.randomUUID()})),{request,operatorToken}=await start(service({uploadAttachment}))
    const input={id:crypto.randomUUID(),draftId:crypto.randomUUID(),name:'x.txt',mime:'text/plain',base64:'eA=='}
    expect((await request('/v1/workbench/attachment',{method:'POST',body:JSON.stringify({...input,size:1,sha256:'a'.repeat(64)})},operatorToken)).status).toBe(200)
    expect(uploadAttachment).toHaveBeenCalledWith(input)
    for(const key of ['ownerKey','ownerChatId','accountId','surface','scope','owner','owner_key','owner_chat_id','account_id']){
      const response=await request('/v1/workbench/attachment',{method:'POST',body:JSON.stringify({...input,[key]:'forged'})},operatorToken)
      expect(response.status,key).toBe(400);expect(await response.json()).toEqual({error:'invalid_request'})
    }
    expect(uploadAttachment).toHaveBeenCalledTimes(1)
  })

  it('allows adding a project only through the exact desktop operator route',async()=>{
    const project={id:'p-site',path:'/tmp/project',name:'网站',providerId:'codex'},addProject=vi.fn(()=>project)
    const {request,operatorToken,trustedToken}=await start(service({addProject}))
    const post=(body:unknown,token=operatorToken)=>request('/v1/workbench/project',{method:'POST',body:JSON.stringify(body)},token)
    expect((await post(project,trustedToken)).status).toBe(403)
    const response=await post(project);expect(response.status).toBe(200);expect(await response.json()).toEqual({project})
    for(const body of [{path:'relative',providerId:'codex'},{path:'/tmp',providerId:123},null])expect((await post(body)).status).toBe(400)
    expect(addProject).toHaveBeenCalledTimes(1)
    expect((await request('/v1/workbench/project',{},operatorToken)).status).toBe(404)
  })
  it('prepares continuation only on its exact operator route and preserves absent versus explicit execution',async()=>{
    const continuation={mode:'restart_required',restart:{token:'a'.repeat(64),context:'history'}}
    const prepareContinuation=vi.fn(()=>continuation),{request,operatorToken,trustedToken}=await start(service({prepareContinuation}))
    const route='/v1/workbench/prepare-continuation',execution={defaults:'provider',model:'chosen',reasoningEffort:null}
    const post=(body:unknown,token=operatorToken)=>request(route,{method:'POST',body:JSON.stringify(body)},token)
    expect((await post({id:TASK.id,execution},trustedToken)).status).toBe(403)
    const response=await post({id:TASK.id,execution})
    expect(response.status).toBe(200);expect(await response.json()).toEqual({continuation})
    expect(prepareContinuation).toHaveBeenLastCalledWith(TASK.id,execution)
    expect((await post({id:TASK.id})).status).toBe(200)
    expect(prepareContinuation).toHaveBeenLastCalledWith(TASK.id)
    expect((await post({id:TASK.id,execution:null})).status).toBe(200)
    expect(prepareContinuation).toHaveBeenLastCalledWith(TASK.id,null)
    for(const body of [null,{}, {id:'bad'}])expect((await post(body)).status).toBe(400)
    expect((await request(route,{},operatorToken)).status).toBe(404)
    expect((await request(route+'/extra',{method:'POST',body:JSON.stringify({id:TASK.id})},operatorToken)).status).toBe(404)
    expect(prepareContinuation).toHaveBeenCalledTimes(3)
  })
  it('binds restart tokens to the selected execution through real HTTP, service and SQLite',async()=>{
    const db=openDb({path:join(stateDir,'execution.sqlite')}),registry=createProviderRegistry(),seen:AgentExecutionChoice[]=[]
    registry.register('codex',{async spawn(_project,context){seen.push(context.execution!);return{async *dispatch(){yield{kind:'text' as const,text:'completed fixture'};yield{kind:'result' as const,sessionId:'fixture-native',numTurns:1,durationMs:1}},async close(){}}}},{displayName:'Codex',canResume:()=>false,workbench:MANAGED_NATIVE_CAPABILITIES})
    const actual=makeWorkbenchService({store:makeWorkbenchStore(db),registry,stateDir,ownerChatId:()=>null})
    try{
      const {request,operatorToken}=await start(actual as never)
      const a:AgentExecutionChoice={defaults:'provider',model:'model-a',reasoningEffort:null},b={...a,model:'model-b'}
      const task=actual.create({path:stateDir,providerId:'codex',text:'initial',execution:a})
      await vi.waitFor(()=>expect(actual.detail(task.id).task.status).toBe('completed'))
      const post=(path:string,body:unknown)=>request(path,{method:'POST',body:JSON.stringify(body)},operatorToken)
      const prepare=await post('/v1/workbench/prepare-continuation',{id:task.id,execution:b})
      expect(prepare.status).toBe(200)
      const tokenB=(await prepare.json()).continuation.restart.token,tokenA=actual.detail(task.id).continuation!.restart!.token
      expect(tokenB).not.toBe(tokenA)
      const rejected=await post('/v1/workbench/continue',{id:task.id,text:'next',execution:b,restartToken:tokenA})
      expect(rejected.status).toBe(409);expect(await rejected.json()).toEqual({error:'restart_confirmation_stale'})
      expect(seen).toEqual([a])
      expect((await post('/v1/workbench/continue',{id:task.id,text:'next',execution:b,restartToken:tokenB})).status).toBe(202)
      await vi.waitFor(()=>expect(actual.detail(task.id).task.status).toBe('completed'))
      expect(seen).toEqual([a,b])
    }finally{await actual.shutdown();db.close()}
  })
  it('discovers models through the exact operator route and rejects other credentials, methods and malformed queries',async()=>{
    const catalog={source:'native',models:[{id:'model-a',displayName:'Model A',reasoningEfforts:['high']}]}
    const modelCatalog=vi.fn(async()=>catalog),{request,operatorToken,trustedToken}=await start(service({modelCatalog}))
    const route='/v1/workbench/models?providerId=codex&path=%2Ftmp%2Fproject'
    const response=await request(route,{},operatorToken)
    expect(response.status).toBe(200);expect(await response.json()).toEqual({catalog})
    expect(modelCatalog).toHaveBeenCalledExactlyOnceWith('codex','/tmp/project')
    expect((await request(route,{},trustedToken)).status).toBe(403)
    expect((await request(route,{},'invalid')).status).toBe(401)
    expect((await request(route,{method:'POST'},operatorToken)).status).toBe(404)
    expect((await request('/v1/workbench/models/extra?providerId=codex&path=/tmp',{},operatorToken)).status).toBe(404)
    for(const suffix of ['', 'providerId=codex','providerId=bad%2Fprovider&path=/tmp','providerId=codex&path=relative','providerId=codex&path=/tmp&path=/other','providerId=codex&providerId=claude&path=/tmp','providerId=claude&path=%2Ftmp%00bad','providerId=claude&path=%2F'+'x'.repeat(4096)]){
      expect((await request('/v1/workbench/models?'+suffix,{},operatorToken)).status).toBe(400)
    }
    expect(modelCatalog).toHaveBeenCalledTimes(1)
  })
  it('passes syntactically valid admitted provider ids through create and model discovery',async()=>{
    const catalog={source:'native',models:[]},modelCatalog=vi.fn(async()=>catalog),workbench=service({modelCatalog}),{request,operatorToken}=await start(workbench)
    const providerId='local.managed-1'
    const models=await request(`/v1/workbench/models?providerId=${providerId}&path=/tmp/project`,{},operatorToken)
    expect(models.status).toBe(200);expect(await models.json()).toEqual({catalog})
    expect(modelCatalog).toHaveBeenCalledExactlyOnceWith(providerId,'/tmp/project')
    const created=await request('/v1/workbench/create',{method:'POST',body:JSON.stringify({path:'/tmp/project',providerId,text:'new'})},operatorToken)
    expect(created.status).toBe(202)
    expect(workbench.create).toHaveBeenCalledWith({path:'/tmp/project',providerId,text:'new',origin:'desktop'})
  })
  it('lets the service classify a valid but unavailable provider',async()=>{
    const create=vi.fn(()=>{throw Error('unavailable_provider')}),modelCatalog=vi.fn(()=>{throw Error('unavailable_provider')}),{request,operatorToken}=await start(service({create,modelCatalog}))
    const created=await request('/v1/workbench/create',{method:'POST',body:JSON.stringify({path:'/tmp',providerId:'unadmitted',text:'new'})},operatorToken)
    expect(created.status).toBe(422);expect(await created.json()).toEqual({error:'unavailable_provider'})
    const models=await request('/v1/workbench/models?providerId=unadmitted&path=/tmp',{},operatorToken)
    expect(models.status).toBe(422);expect(await models.json()).toEqual({error:'unavailable_provider'})
  })
  it('forwards explicitly supplied execution choices through create, continue and native preparation without attachments',async()=>{
    const prepareNativeResume=vi.fn(async()=>({token:'a'.repeat(64)})),continueNativeTask=vi.fn(async()=>TASK)
    const workbench=service({prepareNativeResume,continueNativeTask}),{request,operatorToken}=await start(workbench)
    const execution={defaults:'native',model:null,reasoningEffort:'high'},post=(path:string,body:unknown)=>request(path,{method:'POST',body:JSON.stringify(body)},operatorToken)
    expect((await post('/v1/workbench/create',{path:'/tmp/project',providerId:'codex',text:'new',execution})).status).toBe(202)
    expect(workbench.create).toHaveBeenCalledWith({path:'/tmp/project',providerId:'codex',text:'new',execution,origin:'desktop'})
    expect((await post('/v1/workbench/continue',{id:TASK.id,text:'next',execution})).status).toBe(202)
    expect(workbench.continueTask).toHaveBeenCalledWith(TASK.id,'next',{execution})
    expect((await post('/v1/workbench/prepare-resume',{id:TASK.id,execution})).status).toBe(200)
    expect(prepareNativeResume).toHaveBeenCalledWith(TASK.id,'native_resume',execution)
    expect((await post('/v1/workbench/continue',{id:TASK.id,text:'native',sourceClosedToken:'a'.repeat(64),execution})).status).toBe(202)
    expect(continueNativeTask).toHaveBeenCalledWith(TASK.id,'native','a'.repeat(64),undefined,{execution})
    // A supplied null reaches service validation; omission must remain omission.
    expect((await post('/v1/workbench/continue',{id:TASK.id,text:'null',execution:null})).status).toBe(202)
    expect(workbench.continueTask).toHaveBeenCalledWith(TASK.id,'null',{execution:null})
    expect((await post('/v1/workbench/prepare-resume',{id:TASK.id})).status).toBe(200)
    expect(prepareNativeResume).toHaveBeenLastCalledWith(TASK.id,'native_resume')
  })
  it('rejects execution overrides on live input instead of silently steering with changed settings',async()=>{
    const submitInput=vi.fn(),{request}=await start(service({submitInput}))
    for(const execution of [null,{defaults:'native',model:'model-a',reasoningEffort:null}]){
      expect((await request('/v1/workbench/input',{method:'POST',body:JSON.stringify({id:TASK.id,text:'change',requestId:crypto.randomUUID(),runId:crypto.randomUUID(),execution})})).status).toBe(400)
    }
    expect(submitInput).not.toHaveBeenCalled()
  })
  it('maps discovery and execution validation failures without downgrading them to internal errors',async()=>{
    const modelCatalog=vi.fn(),create=vi.fn(),{request,operatorToken}=await start(service({modelCatalog,create}))
    for(const code of ['model_catalog_unavailable','model_catalog_invalid']){
      modelCatalog.mockImplementationOnce(()=>{throw Error(code)})
      const response=await request('/v1/workbench/models?providerId=codex&path=/tmp',{},operatorToken)
      expect(response.status).toBe(503);expect(await response.json()).toEqual({error:code})
    }
    for(const [code,status] of [['invalid_execution',400],['execution_model_unsupported',400],['execution_model_unknown',400],['execution_effort_unsupported',400],['execution_conflict',409]] as const){
      create.mockImplementationOnce(()=>{throw Error(code)})
      const response=await request('/v1/workbench/create',{method:'POST',body:JSON.stringify({path:'/tmp',providerId:'claude',text:'start',execution:null})},operatorToken)
      expect(response.status).toBe(status);expect(await response.json()).toEqual({error:code})
    }
    for(const code of ['workbench_attachments_unsupported','workbench_execution_unsupported','workbench_resume_unsupported']){
      create.mockImplementationOnce(()=>{throw Error(code)})
      const response=await request('/v1/workbench/create',{method:'POST',body:JSON.stringify({path:'/tmp',providerId:'claude',text:'start'})},operatorToken)
      expect(response.status).toBe(422);expect(await response.json()).toEqual({error:code})
    }
  })
  it('accepts attachment-only messages and forwards scoped material through create, continue and live input',async()=>{
    const submitInput=vi.fn(async()=>({status:'pending'})),workbench=service({submitInput}),{request}=await start(workbench)
    const material={draftId:crypto.randomUUID(),attachmentIds:[crypto.randomUUID()]}
    expect((await request('/v1/workbench/create',{method:'POST',body:JSON.stringify({path:'/tmp/project',providerId:'claude',text:'',...material})})).status).toBe(202)
    expect(workbench.create).toHaveBeenCalledWith({path:'/tmp/project',providerId:'claude',text:'',...material})
    const inputRequestId=crypto.randomUUID()
    expect((await request('/v1/workbench/continue',{method:'POST',body:JSON.stringify({id:TASK.id,text:'',inputRequestId,...material})})).status).toBe(202)
    expect(workbench.continueTask).toHaveBeenCalledWith(TASK.id,'',{inputRequestId,...material})
    const live={id:TASK.id,text:'',requestId:crypto.randomUUID(),runId:crypto.randomUUID(),...material}
    expect((await request('/v1/workbench/input',{method:'POST',body:JSON.stringify(live)})).status).toBe(200)
    const {id,...expected}=live;expect(submitInput).toHaveBeenCalledWith(id,expected)
    for(const attachmentIds of [null,'not-array',[material.attachmentIds[0],material.attachmentIds[0]],['invalid']])expect((await request('/v1/workbench/create',{method:'POST',body:JSON.stringify({path:'/tmp/project',providerId:'claude',text:'x',...material,attachmentIds})})).status).toBe(400)
  })
  it('limits upload bodies before decoding and keeps uploads and reads behind exact admin routes',async()=>{
    const attachment={id:crypto.randomUUID(),name:'a.txt',mime:'text/plain',size:1,sha256:'a'.repeat(64)},draftId=crypto.randomUUID()
    const uploadAttachment=vi.fn(()=>attachment),readAttachment=vi.fn(()=>({attachment,base64:'eA=='})),discardAttachment=vi.fn()
    const {request,trustedToken,operatorToken,port}=await start(service({uploadAttachment,readAttachment,discardAttachment}))
    const input={...attachment,draftId,base64:'eA=='}
    expect((await request('/v1/workbench/attachment',{method:'POST',body:JSON.stringify(input)},trustedToken)).status).toBe(403)
    const response=await request('/v1/workbench/attachment',{method:'POST',body:JSON.stringify(input)},operatorToken)
    expect(response.status).toBe(200);expect(await response.json()).toEqual({attachment})
    expect((await request('/v1/workbench/attachment?taskId='+TASK.id+'&id='+attachment.id,{},operatorToken)).status).toBe(200)
    expect(readAttachment).toHaveBeenCalledWith(TASK.id,attachment.id)
    expect((await request('/v1/workbench/discard-attachment',{method:'POST',body:JSON.stringify({id:attachment.id,draftId})},operatorToken)).status).toBe(200)
    // 超长 body:服务端看 content-length 就回 413 并关连接(不把 12MB 读完 —— 那是 DoS 面),
    // 客户端此时还在写。Bun 的客户端能读到那个 413;Node 的 http 客户端写失败(ECONNRESET)
    // 就把请求销毁,响应可能读不到。两种都算"在解码之前被拒":要么 413,要么连接被切。
    const oversized=await new Promise<number>((resolve,reject)=>{
      const body=' '.repeat(12*1024*1024+1)
      const req=httpRequest({host:'127.0.0.1',port,path:'/v1/workbench/attachment',method:'POST',headers:{authorization:`Bearer ${operatorToken}`,'content-type':'application/json','content-length':String(body.length)}},res=>{res.resume();res.on('end',()=>resolve(res.statusCode!));res.on('error',reject)})
      req.on('error',()=>resolve(-1))
      req.end(body)
    })
    expect([413,-1]).toContain(oversized)
    expect(uploadAttachment).toHaveBeenCalledTimes(1)
  })
  it('distinguishes foreign, changed and over-limit attachments from internal errors',async()=>{
    const uploadAttachment=vi.fn(),{request}=await start(service({uploadAttachment}))
    for(const [error,status] of [['attachment_scope',404],['attachment_conflict',409],['attachment_changed',409],['attachment_storage_limit',413],['invalid_attachment_size',413],['attachment_platform_unsupported',422]] as const){
      uploadAttachment.mockImplementationOnce(()=>{throw Error(error)})
      expect((await request('/v1/workbench/attachment',{method:'POST',body:JSON.stringify({id:crypto.randomUUID(),draftId:crypto.randomUUID(),name:'x.txt',mime:'text/plain',base64:'eA=='})})).status).toBe(status)
    }
  })
  it('bounds chunked uploads without trusting a content length and keeps the API usable',async()=>{
    const uploadAttachment=vi.fn(),{port,adminToken,request}=await start(service({uploadAttachment}))
    const result=await new Promise<{status:number;body:string;connection:string|undefined}|'reset'>((resolve,reject)=>{
      let stopped=false,sent=0
      const req=httpRequest({host:'127.0.0.1',port,path:'/v1/workbench/attachment',method:'POST',headers:{authorization:`Bearer ${adminToken}`,'content-type':'application/json','transfer-encoding':'chunked'}},res=>{
        stopped=true
        let body='';res.setEncoding('utf8');res.on('data',chunk=>{body+=chunk});res.on('end',()=>{resolve({status:res.statusCode!,body,connection:res.headers.connection})});res.on('error',error=>{req.destroy();reject(error)})
      })
      // 回应读完不再 req.destroy():服务器已经 connection: close,Bun 下这时销毁会撞上已关的请求体流、抛出没人接的
      // TypeError「ReadableStreamDirectController is now closed」(2026-10-13 CI Linux,整次运行判红)。
      // 服务器回 413 后立刻断开:客户端下一次写可能先撞上 EPIPE / ECONNRESET、来不及读到回应(node 下常见)——
      // 那同样是「服务器拒收了」,不算失败;下面照样核对没存东西、API 还能用。
      req.on('error',error=>{stopped=true;req.destroy();const code=(error as NodeJS.ErrnoException).code;if(code==='EPIPE'||code==='ECONNRESET')resolve('reset');else reject(error)})
      const chunk=Buffer.alloc(64*1024,32)
      // Respect backpressure and let the early 413 stop the upload before queuing more data.
      const send=()=>{
        if(stopped)return
        if(sent===13*1024*1024){req.end();return}
        sent+=chunk.length
        if(req.write(chunk))setImmediate(send)
        else req.once('drain',()=>setImmediate(send))
      }
      send()
    })
    if(result!=='reset'){
      expect(result.status).toBe(413)
      expect(result.connection).toBe('close')
      expect(JSON.parse(result.body)).toEqual({error:'request_body_too_large'})
    }
    expect(uploadAttachment).not.toHaveBeenCalled()
    const following=await request('/v1/workbench')
    expect({status:following.status,body:await following.text()}).toEqual({status:200,body:JSON.stringify({tasks:[TASK],providers:[{id:'codex',displayName:'Codex'}],defaultProvider:'codex',canWechat:true})})
  })
  it('gates live input, question answers and unpaginated attention behind exact admin routes',async()=>{
    const submitInput=vi.fn(async()=>({status:'pending'})),resolveAnswer=vi.fn(),withdrawInput=vi.fn(),attention=vi.fn(()=>({tasks:[]}))
    const {request,trustedToken}=await start(service({submitInput,resolveAnswer,withdrawInput,attention}))
    const requestId=crypto.randomUUID(),runId=crypto.randomUUID()
    for(const [path,body] of [
      ['/v1/workbench/input',{id:TASK.id,runId,requestId,text:'补充'}],
      ['/v1/workbench/answer',{id:TASK.id,requestId,answers:{q:['文字']}}],
      ['/v1/workbench/withdraw-input',{id:TASK.id,requestId}],
    ] as const){
      expect((await request(path,{method:'POST',body:JSON.stringify(body)},trustedToken)).status).toBe(403)
      expect((await request(path,{method:'POST',body:JSON.stringify(body)})).status).toBe(200)
      expect((await request(path+'/extra',{method:'POST',body:JSON.stringify(body)})).status).toBe(404)
    }
    expect(submitInput).toHaveBeenCalledExactlyOnceWith(TASK.id,{runId,requestId,text:'补充'})
    expect(resolveAnswer).toHaveBeenCalledExactlyOnceWith(TASK.id,requestId,{q:['文字']})
    expect((await request('/v1/workbench/attention',{},trustedToken)).status).toBe(403)
    expect((await request('/v1/workbench/attention')).status).toBe(200)
    expect((await request('/v1/workbench/input',{method:'POST',body:JSON.stringify({id:TASK.id,runId:'bad',requestId,text:'x'})})).status).toBe(400)
  })
  let stateDir: string
  let api: InternalApi | null

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), 'workbench-api-'))
    api = null
  })

  afterEach(async () => {
    await api?.stop()
    removeTempDir(stateDir)
  })

  async function start(initial?: ReturnType<typeof service>,resolveAdminChatId:()=>string|null=()=> 'configured-owner',desktop?:{notePoll():void;seen(id:string):void}) {
    // P3e:一件事上的动作(停下 / 批准 / 回答 / 成果 / 交给另一位 / 工作区 / 交办)是内部 API 自己的 /v1/matter/* 处理器(MattersService 那一层),
    // 这些用例照旧打桌面的 /v1/workbench/* 旧键(wire-compat.ts 的别名,同一个处理器)。生产里 MattersService 的工作台就是这一个服务。
    api = createInternalApi({ stateDir, daemonPid: 1, resolveAdminChatId, ...(initial ? { matters: makeMattersService({ store: {} as never, workbench: initial as never }) } : {}) } as never)
    // 架构终态 A5:桌面路由由 workbench 模块自己挂;没挂上 ⇒ 模块门回 503 workbench_not_wired(和搬家前一样)
    if (initial) api.mount('workbench', workbenchRoutes({ workbench: initial as never, resolveAdminChatId, ...(desktop?{desktop}:{}) }))
    const adminToken = api.mintSessionToken('admin', 'codex/default/owner')
    const guestToken = api.mintSessionToken('guest', 'codex/default/guest')
    const trustedSessionToken = api.mintSessionToken('trusted', 'codex/default/trusted')
    const { port, tokenFilePath, operatorTokenFilePath } = await api.start()
    const trustedToken = readFileSync(tokenFilePath, 'utf8').trim()
    const operatorToken = readFileSync(operatorTokenFilePath, 'utf8').trim()
    const request = (path: string, init: RequestInit = {}, token = adminToken) => fetch(`http://127.0.0.1:${port}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...init.headers },
    })
    return { request, trustedToken, operatorToken, port, adminToken,guestToken,trustedSessionToken }
  }

  it('桌面那一侧(S3b):attention 记「桌面 app 开着」,读一件任务的详情记「在电脑上看过」;参数不对的不记',async()=>{
    const notePoll=vi.fn(),seen=vi.fn()
    const {request}=await start(service({attention:vi.fn(()=>({tasks:[]})),detail:vi.fn(async()=>({task:{id:'abcdef12'}}))} as never),()=> 'configured-owner',{notePoll,seen})
    expect((await request('/v1/workbench/attention')).status).toBe(200)
    expect(notePoll).toHaveBeenCalledOnce()
    await request('/v1/workbench/task?id=abcdef12')
    expect(seen).toHaveBeenCalledWith('abcdef12')
    await request('/v1/workbench/task?id=NOT_AN_ID')
    await request('/v1/workbench/task?id=abcdef12&since_cursor=3&wait_ms=0')   // 打开以后挂着的长轮询不算看过(窗口在后台时它照样在拉)
    await request('/v1/workbench/task?id=abcdef12&since=3')
    expect(seen).toHaveBeenCalledOnce()
  })

  it('reads native history only through exact admin routes with bounded query input',async()=>{
    const listNativeHistory=vi.fn(async()=>({items:[],nextCursor:null,coverage:'native_indexed_history'})),readNativeHistory=vi.fn(async()=>({messages:[],nextCursor:null}))
    const {request,trustedToken}=await start(service({listNativeHistory,readNativeHistory}))
    const key=Buffer.from(JSON.stringify({v:1,providerId:'codex',nativeId:'source-id'})).toString('base64url')
    expect((await request('/v1/workbench/sessions?providerId=codex&q=hello&limit=25')).status).toBe(200)
    expect(listNativeHistory).toHaveBeenCalledWith('codex',{q:'hello',limit:25})
    expect((await request(`/v1/workbench/session?key=${key}&limit=50`)).status).toBe(200)
    expect(readNativeHistory).toHaveBeenCalledWith(key,{limit:50})
    for(const route of ['/v1/workbench/sessions?providerId=codex','/v1/workbench/session?key='+key])expect((await request(route,{},trustedToken)).status).toBe(403)
    for(const suffix of ['providerId=unknown','providerId=codex&providerId=claude','providerId=codex&limit=101','providerId=codex&q='+ 'x'.repeat(201)])expect((await request('/v1/workbench/sessions?'+suffix)).status).toBe(400)
    expect((await request('/v1/workbench/session?key=../secret')).status).toBe(400)
    expect((await request('/v1/workbench/sessions/extra?providerId=codex')).status).toBe(404)
    expect(minTierFor('GET /v1/workbench/sessions')).toBe('admin');expect(minTierFor('GET /v1/workbench/session')).toBe('admin')
  })

  it('keeps handoff previews read-only, submits explicit tokens and serves records only on exact admin routes',async()=>{
    const previewHandoff=vi.fn(async()=>({token:'a'.repeat(64),context:'chosen v1'})),handoff=vi.fn(async()=>({task:TASK})),handoffRecord=vi.fn(()=>({packet:{context:'chosen v1'}}))
    const {request,trustedToken}=await start(service({previewHandoff,handoff,handoffRecord}))
    const input={sourceTaskId:TASK.id,targetProviderId:'claude',purpose:'review',request:'检查',artifacts:[]}
    expect((await request('/v1/workbench/handoff-preview',{method:'POST',body:JSON.stringify(input)})).status).toBe(200)
    expect(previewHandoff).toHaveBeenCalledWith(input);expect(handoff).not.toHaveBeenCalled()
    expect((await request('/v1/workbench/handoff',{method:'POST',body:JSON.stringify({token:'a'.repeat(64)})})).status).toBe(202)
    expect(handoff).toHaveBeenCalledWith({token:'a'.repeat(64)})
    expect((await request('/v1/workbench/handoff?taskId=deadbeef&handoffId=123e4567-e89b-42d3-a456-426614174000')).status).toBe(200)
    for(const [method,path] of [['POST','/v1/workbench/handoff-preview'],['POST','/v1/workbench/handoff'],['GET','/v1/workbench/handoff']]){
      expect(minTierFor(`${method} ${path}`)).toBe('admin')
      expect((await request(path!,{method},trustedToken)).status).toBe(403)
    }
    expect((await request('/v1/workbench/handoff',{method:'POST',body:JSON.stringify({token:'../unsafe'})})).status).toBe(400)
    expect((await request('/v1/workbench/handoff?taskId=deadbeef&taskId=cafefeed&handoffId=123e4567-e89b-42d3-a456-426614174000')).status).toBe(400)
    previewHandoff.mockRejectedValueOnce(new Error('handoff_changed'))
    expect((await request('/v1/workbench/handoff-preview',{method:'POST',body:JSON.stringify(input)})).status).toBe(409)
  })

  it('declares every Workbench route admin-only and rejects the trusted file token', async () => {
    const { request, trustedToken } = await start(service())
    const keys = [
      'GET /v1/workbench', 'GET /v1/workbench/task', 'POST /v1/workbench/create',
      'POST /v1/workbench/continue', 'POST /v1/workbench/cancel',
      'GET /v1/workbench/artifact', 'POST /v1/workbench/approve',
      'POST /v1/workbench/permission', 'POST /v1/workbench/unattended-ack',
      'GET /v1/workbench/review', 'POST /v1/workbench/review-mark', 'POST /v1/workbench/review-return',
      'GET /v1/workbench/rewind-preview', 'POST /v1/workbench/rewind', 'POST /v1/workbench/rewind-resolve',
    ]
    for (const key of keys) expect(minTierFor(key)).toBe('admin')
    const response = await request('/v1/workbench', {}, trustedToken)
    expect(response.status).toBe(403)
    expect(await response.json()).toMatchObject({ error: 'forbidden', required: 'admin' })
  })

  it('returns 503 until the workbench module mounts its routes', async () => {
    const { request } = await start()
    expect((await request('/v1/workbench')).status).toBe(503)
    const workbench = service()
    api!.mount('workbench', workbenchRoutes({ workbench: workbench as never }))
    const response = await request('/v1/workbench')
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual(await workbench.list())
  })

  it('allows the generated desktop operator token to read and mutate Workbench tasks', async () => {
    const workbench = service()
    const { request, operatorToken } = await start(workbench)
    const list = await request('/v1/workbench', {}, operatorToken)
    expect(list.status).toBe(200)
    expect(await list.json()).toEqual(await workbench.list())
    const create = await request('/v1/workbench/create', {
      method: 'POST',
      body: JSON.stringify({ path: '/tmp/project', providerId: 'claude', text: 'draft this' }),
    }, operatorToken)
    expect(create.status).toBe(202)
    expect(await create.json()).toEqual({ task: TASK })
  })

  it.each([
    ['GET', '/v1/workbench/attention'],
    ['POST', '/v1/workbench/input'],
    ['POST', '/v1/workbench/withdraw-input'],
    ['POST', '/v1/workbench/answer'],
  ])('allows the generated desktop operator file token through HTTP for %s %s', async (method, path) => {
    const requestId = crypto.randomUUID(), runId = crypto.randomUUID()
    const receipt = { id: requestId, taskId: TASK.id, runId, text: '补充', status: 'pending' }
    const pending = { tasks: [{ id: TASK.id, title: TASK.title, providerId: TASK.providerId, pendingPermissionCount: 0, pendingQuestionCount: 1, attentionKey: JSON.stringify([requestId]) }] }
    const attention = vi.fn(() => pending), submitInput = vi.fn(async () => receipt)
    const resolveAnswer = vi.fn(), withdrawInput = vi.fn()
    const { request, operatorToken, trustedToken } = await start(service({ attention, submitInput, resolveAnswer, withdrawInput }))
    const calls: Record<string, { body?: unknown; response: unknown }> = {
      '/v1/workbench/attention': { response: pending },
      '/v1/workbench/input': { body: { id: TASK.id, runId, requestId, text: '补充' }, response: { input: receipt } },
      '/v1/workbench/withdraw-input': { body: { id: TASK.id, requestId }, response: { ok: true } },
      '/v1/workbench/answer': { body: { id: TASK.id, requestId, answers: { q: ['文字'] } }, response: { ok: true } },
    }
    const call = calls[path!]!
    const init = { method, ...(call.body ? { body: JSON.stringify(call.body) } : {}) }
    expect(minTierFor(`${method} ${path}`)).toBe('admin')
    const refused = await request(path!, init, trustedToken)
    expect(refused.status).toBe(403)
    expect(await refused.json()).toMatchObject({ error: 'forbidden', required: 'admin' })
    expect(attention).not.toHaveBeenCalled(); expect(submitInput).not.toHaveBeenCalled()
    expect(resolveAnswer).not.toHaveBeenCalled(); expect(withdrawInput).not.toHaveBeenCalled()

    // This comes from api.start().operatorTokenFilePath, just as both desktop
    // proxies load it; a minted admin session would miss routeAllow failures.
    const response = await request(path!, init, operatorToken)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual(call.response)
    expect((await request(path + '/extra', init, operatorToken)).status).toBe(404)
    expect((await request(path!, { method: method === 'GET' ? 'POST' : 'GET' }, operatorToken)).status).toBe(404)
    if (path === '/v1/workbench/attention') expect(attention).toHaveBeenCalledExactlyOnceWith()
    if (path === '/v1/workbench/input') expect(submitInput).toHaveBeenCalledExactlyOnceWith(TASK.id, { runId, requestId, text: '补充' })
    if (path === '/v1/workbench/withdraw-input') expect(withdrawInput).toHaveBeenCalledExactlyOnceWith(TASK.id, requestId)
    if (path === '/v1/workbench/answer') expect(resolveAnswer).toHaveBeenCalledExactlyOnceWith(TASK.id, requestId, { q: ['文字'] })
  })

  it('serves all eight routes with the documented wire shapes and 202 mutations', async () => {
    const workbench = service()
    const { request } = await start(workbench)
    const calls: Array<[string, RequestInit, number]> = [
      ['/v1/workbench', {}, 200],
      ['/v1/workbench/task?id=deadbeef', {}, 200],
      ['/v1/workbench/create', { method: 'POST', body: JSON.stringify({ title: ' Draft ', path: '/tmp/project', providerId: 'codex', text: ' write it ' }) }, 202],
      ['/v1/workbench/continue', { method: 'POST', body: JSON.stringify({ id: 'deadbeef', text: ' revise ' }) }, 202],
      ['/v1/workbench/cancel', { method: 'POST', body: JSON.stringify({ id: 'deadbeef' }) }, 202],
      ['/v1/workbench/artifact?id=deadbeef&artifactId=123e4567-e89b-12d3-a456-426614174000', {}, 200],
      ['/v1/workbench/approve', { method: 'POST', body: JSON.stringify({ id: 'deadbeef', artifactId: '123e4567-e89b-12d3-a456-426614174000', sha256: 'a'.repeat(64) }) }, 200],
      ['/v1/workbench/permission', { method: 'POST', body: JSON.stringify({ id: 'deadbeef', requestId: '123e4567-e89b-42d3-a456-426614174000', decision: 'deny' }) }, 200],
    ]
    for (const [path, init, status] of calls) expect((await request(path, init)).status).toBe(status)
    expect(workbench.create).toHaveBeenCalledWith({ title: 'Draft', path: '/tmp/project', providerId: 'codex', text: 'write it' })
    expect(workbench.continueTask).toHaveBeenCalledWith('deadbeef', 'revise')
    expect(workbench.approve).toHaveBeenCalledWith('deadbeef', '123e4567-e89b-12d3-a456-426614174000', 'a'.repeat(64))
    expect(workbench.resolvePermission).toHaveBeenCalledWith('deadbeef', '123e4567-e89b-42d3-a456-426614174000', 'deny')
    expect((await request('/v1/workbench/permission',{method:'POST',body:JSON.stringify({id:'deadbeef',requestId:'123e4567-e89b-42d3-a456-426614174000',decision:'deny',reason:'不要 SSH'})})).status).toBe(200)
    expect(workbench.resolvePermission).toHaveBeenCalledWith('deadbeef','123e4567-e89b-42d3-a456-426614174000','deny','不要 SSH')
  })

  it('keeps per-task waiting and permission information intact through list and detail', async () => {
    const running = { ...TASK, status: 'running', waitingFor: null, pendingPermissionCount: 2 }
    const waitingFor = { taskId: TASK.id, title: 'Draft', reason: 'nested_path' }
    const queued = { ...TASK, id: 'cafefeed', path: '/tmp/project/docs', waitingFor, pendingPermissionCount: 0 }
    const workbench = service({
      list: vi.fn(() => ({ tasks: [running, queued], providers: [], defaultProvider: null, canWechat: false })),
      detail: vi.fn((id: string) => ({ task: id === queued.id ? queued : running, events: [], artifacts: [], permissions: [] })),
    })
    const { request } = await start(workbench)
    expect(await (await request('/v1/workbench')).json()).toMatchObject({ tasks: [running, queued] })
    expect(await (await request(`/v1/workbench/task?id=${queued.id}`)).json()).toMatchObject({ task: queued, permissions: [] })
    expect(workbench.detail).toHaveBeenCalledWith(queued.id, {})
    queued.waitingFor.reason = 'writer_not_closed'
    expect(await (await request(`/v1/workbench/task?id=${queued.id}`)).json()).toMatchObject({
      task: { waitingFor: { taskId: TASK.id, reason: 'writer_not_closed' } },
    })
  })

  it('rejects malformed identifiers and bounded create fields before calling the service', async () => {
    const workbench = service()
    const { request } = await start(workbench)
    const badRequests: Array<[string, RequestInit]> = [
      ['/v1/workbench/task?id=NOPE', {}],
      ['/v1/workbench/artifact?id=deadbeef&artifactId=../secret', {}],
      ['/v1/workbench/create', { method: 'POST', body: JSON.stringify({ title: '', path: 'relative', providerId: 'other', text: ' ' }) }],
      ['/v1/workbench/create', { method: 'POST', body: JSON.stringify({ title: 'x'.repeat(121), path: '/tmp', providerId: 'claude', text: 'x'.repeat(20_001) }) }],
      ['/v1/workbench/approve', { method: 'POST', body: JSON.stringify({ id: 'deadbeef', artifactId: '123e4567-e89b-12d3-a456-426614174000', sha256: 'abc' }) }],
      ['/v1/workbench/permission', { method: 'POST', body: JSON.stringify({ id: 'deadbeef', requestId: '../wrong', decision: 'always' }) }],
    ]
    for (const [path, init] of badRequests) {
      const response = await request(path, init)
      expect(response.status).toBe(400)
      expect(await response.json()).toMatchObject({ error: 'invalid_request' })
    }
    expect(workbench.create).not.toHaveBeenCalled()
    expect(workbench.detail).not.toHaveBeenCalled()
    expect(workbench.artifact).not.toHaveBeenCalled()
    expect(workbench.approve).not.toHaveBeenCalled()
    expect(workbench.resolvePermission).not.toHaveBeenCalled()
  })

  it.each([
    ['workbench_busy', 409], ['not_found', 404], ['unavailable_provider', 422],
    ['invalid_text', 400], ['invalid_path', 400], ['artifact_changed', 409], ['permission_stale', 409],
    ['secret backend detail', 500],
  ])('maps service error %s to %i without exposing unknown details', async (code, expected) => {
    const { request } = await start(service({ list: vi.fn(() => { throw new Error(code) }) }))
    const response = await request('/v1/workbench')
    expect(response.status).toBe(expected)
    expect(await response.json()).toEqual(expected === 500 ? { error: 'internal' } : { error: code })
  })

  it('parses list filters and rejects invalid query values before reading tasks',async()=>{
    const workbench=service(),{request}=await start(workbench)
    expect((await request('/v1/workbench?q=%20report%20&archived=all&limit=25&cursor=opaque')).status).toBe(200)
    expect(workbench.list).toHaveBeenCalledWith({q:'report',archived:'all',limit:25,cursor:'opaque'})
    workbench.list.mockClear()
    for(const query of ['limit=0','limit=101','limit=1.5','limit=1e1','limit=','archived=no','q='+ 'x'.repeat(201),'cursor='+ 'x'.repeat(1025),'limit=5&limit=6']) {
      const response=await request('/v1/workbench?'+query)
      expect(response.status).toBe(400)
    }
    expect(workbench.list).not.toHaveBeenCalled()
  })

  it('allows desktop archive and restore, denies agent credentials, and rejects malformed bodies',async()=>{
    const workbench=service(),{request,operatorToken,trustedToken}=await start(workbench)
    const agentToken=api!.mintSessionToken('trusted','claude/default/agent')
    for(const token of [trustedToken,agentToken]) {
      expect((await request('/v1/workbench/archive',{method:'POST',body:JSON.stringify({id:'deadbeef',archived:true})},token)).status).toBe(403)
    }
    expect(workbench.setArchived).not.toHaveBeenCalled()
    for(const archived of [true,false]) {
      const response=await request('/v1/workbench/archive',{method:'POST',body:JSON.stringify({id:'deadbeef',archived})},operatorToken)
      expect(response.status).toBe(200);expect(await response.json()).toMatchObject({task:{id:'deadbeef',canArchive:true}})
      expect(workbench.setArchived).toHaveBeenCalledWith('deadbeef',archived)
    }
    for(const body of [{id:'deadbeef'},{id:'bad',archived:true},{id:'deadbeef',archived:'true'}])expect((await request('/v1/workbench/archive',{method:'POST',body:JSON.stringify(body)})).status).toBe(400)
  })

  it('lets the desktop owner confirm a stuck writer exited; a live writer is a 409, agents are denied',async()=>{
    const workbench=service(),{request,operatorToken,trustedToken}=await start(workbench)
    const confirm=vi.fn(async(id:string)=>{ if(id==='cafebabe')throw new Error('writer_alive'); return {id,canArchive:true} })
    ;(workbench as unknown as {confirmWriterExited:typeof confirm}).confirmWriterExited=confirm
    expect((await request('/v1/workbench/writer-exited',{method:'POST',body:JSON.stringify({id:'deadbeef'})},trustedToken)).status).toBe(403)
    expect(confirm).not.toHaveBeenCalled()
    const ok=await request('/v1/workbench/writer-exited',{method:'POST',body:JSON.stringify({id:'deadbeef'})},operatorToken)
    expect(ok.status).toBe(200);expect(await ok.json()).toMatchObject({task:{id:'deadbeef',canArchive:true}})
    const alive=await request('/v1/workbench/writer-exited',{method:'POST',body:JSON.stringify({id:'cafebabe'})},operatorToken)
    expect(alive.status).toBe(409);expect(await alive.json()).toEqual({error:'writer_alive'})
    expect((await request('/v1/workbench/writer-exited',{method:'POST',body:JSON.stringify({id:'bad'})},operatorToken)).status).toBe(400)
  })

  it('reverts one reviewed file for the desktop owner; changed file is 409, unrecoverable is 422, agents are denied (2026-10-06)',async()=>{
    const workbench=service(),{request,operatorToken,trustedToken}=await start(workbench)
    const revert=vi.fn((_id:string,input:{artifactId:string;path:string})=>{
      if(input.path==='changed.ts')throw new Error('review_file_changed')
      if(input.path==='bin.dat')throw new Error('review_revert_unavailable')
      return {path:input.path,restored:'content'}
    })
    ;(workbench as unknown as {revertReviewFile:typeof revert}).revertReviewFile=revert
    const body=(path:string,extra={})=>({method:'POST',body:JSON.stringify({id:'deadbeef',artifactId:'11111111-1111-4111-8111-111111111111',path,...extra})})
    expect((await request('/v1/workbench/review-revert',body('a.ts'),trustedToken)).status).toBe(403)
    expect(revert).not.toHaveBeenCalled()
    const ok=await request('/v1/workbench/review-revert',body('src/a.ts'),operatorToken)
    expect(ok.status).toBe(200);expect(await ok.json()).toEqual({reverted:{path:'src/a.ts',restored:'content'}})
    expect((await request('/v1/workbench/review-revert',body('changed.ts'),operatorToken)).status).toBe(409)
    expect((await request('/v1/workbench/review-revert',body('bin.dat'),operatorToken)).status).toBe(422)
    for(const bad of [body(''),body('a.ts',{extra:1}),{method:'POST',body:JSON.stringify({id:'bad',artifactId:'x',path:'a'})}])expect((await request('/v1/workbench/review-revert',bad,operatorToken)).status).toBe(400)
  })

  it('line review routes (2026-10-21): exact key sets, status mapping, agents denied',async()=>{
    const workbench=service(),{request,operatorToken,trustedToken}=await start(workbench)
    const comment=vi.fn((_id:string,input:Record<string,unknown>)=>{
      if(input.body==='stale')throw new Error('review_hunk_stale')
      if(input.body==='sent')throw new Error('review_comment_sent')
      if(input.body==='dup')throw new Error('review_comment_conflict')
      if(input.body==='full')throw new Error('review_comment_limit')
      if(input.body==='gone')throw new Error('review_comment_not_found')
      if(input.body==='old')throw new Error('review_round_discarded')
      return 'delete' in input?{deleted:input.commentId}:{comment:{id:input.commentId,hunk:0,body:input.body,state:'draft'}}
    })
    const send=vi.fn(async(id:string,_input:Record<string,unknown>)=>{
      if(id==='cafebabe')throw new Error('workbench_busy')
      if(id==='0badf00d')throw new Error('restart_confirmation_required')
      if(id==='feedface')throw new Error('review_comment_not_found')
      return {task:{id},sent:2,remaining:1,skippedDiscarded:0}
    })
    const hunk=vi.fn((_id:string,input:Record<string,unknown>)=>{
      if(input.path==='stale.ts')throw new Error('review_hunk_stale')
      if(input.path==='changed.ts')throw new Error('review_file_changed')
      if(input.path==='added.ts')throw new Error('review_revert_unavailable')
      if(input.path==='busy.ts')throw new Error('workbench_busy')
      return {path:input.path,hunk:input.hunk,state:'reverted'}
    })
    Object.assign(workbench as object,{reviewComment:comment,sendReviewComments:send,revertReviewHunk:hunk})
    const post=(route:string,value:Record<string,unknown>,token=operatorToken)=>request(route,{method:'POST',body:JSON.stringify(value)},token)
    const cid='22222222-2222-4222-8222-222222222222',art='11111111-1111-4111-8111-111111111111',sha='a'.repeat(64)
    const create={id:'deadbeef',commentId:cid,artifactId:art,path:'src/a.ts',hunk:1,hunkSha256:sha,body:'判空'}
    // 代理只认 operator
    for(const route of ['/v1/workbench/review-comment','/v1/workbench/review-comments-send','/v1/workbench/review-hunk'])expect((await post(route,{id:'deadbeef'},trustedToken)).status).toBe(403)
    expect(comment).not.toHaveBeenCalled()
    // 建 / 改 / 删
    let res=await post('/v1/workbench/review-comment',create)
    expect(res.status).toBe(200);expect(await res.json()).toEqual({comment:{id:cid,hunk:0,body:'判空',state:'draft'}})
    expect(comment).toHaveBeenLastCalledWith('deadbeef',{commentId:cid,artifactId:art,path:'src/a.ts',hunk:1,hunkSha256:sha,body:'判空'})
    await post('/v1/workbench/review-comment',{...create,rowStart:0,rowEnd:2})
    expect(comment).toHaveBeenLastCalledWith('deadbeef',expect.objectContaining({rowStart:0,rowEnd:2}))
    expect((await post('/v1/workbench/review-comment',{id:'deadbeef',commentId:cid,body:'改'})).status).toBe(200)
    expect(comment).toHaveBeenLastCalledWith('deadbeef',{commentId:cid,body:'改'})
    res=await post('/v1/workbench/review-comment',{id:'deadbeef',commentId:cid,delete:true})
    expect(await res.json()).toEqual({deleted:cid})
    const calls=comment.mock.calls.length
    for(const bad of [
      {...create,rowStart:0},{...create,rowEnd:1},{...create,quote:'x'},{...create,side:'new'},{...create,extra:1},
      {...create,hunk:-1},{...create,hunk:1.5},{...create,hunk:'1'},{...create,hunkSha256:'x'},{...create,artifactId:'bad'},{...create,path:''},
      {...create,body:''},{...create,body:'  '},{...create,body:'x'.repeat(2001)},{...create,commentId:'not-uuid'},{...create,id:'bad'},
      {...create,rowStart:-1,rowEnd:0},{...create,rowStart:0,rowEnd:'1'},
      {id:'deadbeef',commentId:cid,delete:false},{id:'deadbeef',commentId:cid,delete:'true'},{id:'deadbeef',commentId:cid,delete:true,body:'x'},
      {id:'deadbeef',commentId:cid},{id:'deadbeef',commentId:cid,body:'x',artifactId:art},
    ])expect((await post('/v1/workbench/review-comment',bad)).status,JSON.stringify(bad)).toBe(400)
    expect(comment.mock.calls.length).toBe(calls)
    for(const [body,status] of [['stale',409],['sent',409],['dup',409],['full',409],['gone',404],['old',409]] as const){
      res=await post('/v1/workbench/review-comment',{id:'deadbeef',commentId:cid,body})
      expect(res.status,body).toBe(status);expect(await res.json()).toEqual({error:`review_${({stale:'hunk_stale',sent:'comment_sent',dup:'comment_conflict',full:'comment_limit',gone:'comment_not_found',old:'round_discarded'})[body]}`})
    }
    // 发出
    res=await post('/v1/workbench/review-comments-send',{id:'deadbeef',summary:'整体',inputRequestId:cid,restartToken:sha})
    expect(res.status).toBe(202);expect(await res.json()).toEqual({task:{id:'deadbeef'},sent:2,remaining:1,skippedDiscarded:0})
    expect(send).toHaveBeenLastCalledWith('deadbeef',{summary:'整体',inputRequestId:cid,restartToken:sha})
    expect((await post('/v1/workbench/review-comments-send',{id:'deadbeef'})).status).toBe(202)
    expect(send).toHaveBeenLastCalledWith('deadbeef',{})
    for(const [id,status] of [['cafebabe',409],['0badf00d',409],['feedface',404]] as const)expect((await post('/v1/workbench/review-comments-send',{id})).status).toBe(status)
    for(const bad of [{id:'deadbeef',summary:'x'.repeat(2001)},{id:'deadbeef',summary:1},{id:'deadbeef',inputRequestId:'x'},{id:'deadbeef',restartToken:'x'},{id:'deadbeef',extra:1},{id:'bad'}])expect((await post('/v1/workbench/review-comments-send',bad)).status).toBe(400)
    // 按块撤回
    const h={id:'deadbeef',artifactId:art,path:'src/a.ts',hunk:0,hunkSha256:sha,action:'revert'}
    res=await post('/v1/workbench/review-hunk',h)
    expect(res.status).toBe(200);expect(await res.json()).toEqual({hunk:{path:'src/a.ts',hunk:0,state:'reverted'}})
    expect(hunk).toHaveBeenLastCalledWith('deadbeef',{artifactId:art,path:'src/a.ts',hunk:0,hunkSha256:sha,action:'revert'})
    for(const [path,status] of [['stale.ts',409],['changed.ts',409],['added.ts',422],['busy.ts',409]] as const)expect((await post('/v1/workbench/review-hunk',{...h,path})).status,path).toBe(status)
    const n=hunk.mock.calls.length
    for(const bad of [{...h,action:'accept'},{...h,extra:1},{...h,hunk:-1},{...h,hunk:'0'},{...h,hunkSha256:'x'},{...h,path:''},{id:'deadbeef',artifactId:art,path:'a',hunk:0,action:'revert'}])expect((await post('/v1/workbench/review-hunk',bad)).status).toBe(400)
    expect(hunk.mock.calls.length).toBe(n)
  })

  it('worktree commit/remove for the desktop owner; dirty is 409, plain task 422, agents denied (2026-10-07)',async()=>{
    const workbench=service(),{request,operatorToken,trustedToken}=await start(workbench)
    const act=vi.fn((id:string,action:string)=>{
      if(id==='cafebabe')throw new Error('worktree_dirty')
      if(id==='0badf00d')throw new Error('not_worktree')
      if(id==='feedface')throw new Error('worktree_not_ff')
      return action==='commit'?{branch:'cc/abcd1234',committed:true,sha:'s',mergeHint:'cd /p && git merge cc/abcd1234'}:{branch:'cc/abcd1234',removed:true}
    })
    ;(workbench as unknown as {worktreeAction:typeof act}).worktreeAction=act
    const body=(id:string,action:string,extra={})=>({method:'POST',body:JSON.stringify({id,action,...extra})})
    expect((await request('/v1/workbench/worktree',body('deadbeef','commit'),trustedToken)).status).toBe(403)
    const ok=await request('/v1/workbench/worktree',body('deadbeef','commit'),operatorToken)
    expect(ok.status).toBe(200);expect(await ok.json()).toMatchObject({worktree:{committed:true,mergeHint:expect.stringContaining('git merge')}})
    expect((await request('/v1/workbench/worktree',body('cafebabe','remove'),operatorToken)).status).toBe(409)
    expect((await request('/v1/workbench/worktree',body('0badf00d','commit'),operatorToken)).status).toBe(422)
    // 合回项目(10-08):快进不了 409,主人自己合
    expect((await request('/v1/workbench/worktree',body('feedface','merge'),operatorToken)).status).toBe(409)
    for(const bad of [body('deadbeef','rebase'),body('bad','commit'),body('deadbeef','commit',{x:1})])expect((await request('/v1/workbench/worktree',bad,operatorToken)).status).toBe(400)
  })

  it('worktree run/stop + script-approve (2026-10-20): unapproved 428, busy 409, no run script 422, hash checked, agents denied',async()=>{
    const workbench=service(),{request,operatorToken,trustedToken}=await start(workbench)
    const scriptAction=vi.fn(async(id:string,action:string)=>{
      if(id==='cafebabe')throw new Error('script_approval_required')
      if(id==='feedface')throw new Error(action==='run'?'script_setup_running':'script_running')
      if(id==='0badf00d')throw new Error('no_scripts')
      return {branch:'cc/abcd1234',scripts:null,port:47100}
    })
    const approveScripts=vi.fn((id:string,_hash:string)=>{if(id==='feedface')throw new Error('script_config_changed');return null})
    Object.assign(workbench as object,{scriptAction,approveScripts})
    const body=(path:string,value:Record<string,unknown>)=>request(path,{method:'POST',body:JSON.stringify(value)},operatorToken)
    expect(minTierFor('POST /v1/workbench/script-approve')).toBe('admin')
    expect((await request('/v1/workbench/worktree',{method:'POST',body:JSON.stringify({id:'deadbeef',action:'run'})},trustedToken)).status).toBe(403)
    const ok=await body('/v1/workbench/worktree',{id:'deadbeef',action:'run'})
    expect(ok.status).toBe(200);expect(await ok.json()).toEqual({worktree:{branch:'cc/abcd1234',scripts:null,port:47100}})
    expect(scriptAction).toHaveBeenCalledWith('deadbeef','run')
    expect((await body('/v1/workbench/worktree',{id:'deadbeef',action:'stop'})).status).toBe(200)
    expect((await body('/v1/workbench/worktree',{id:'cafebabe',action:'run'})).status).toBe(428)
    expect((await body('/v1/workbench/worktree',{id:'feedface',action:'run'})).status).toBe(409)
    expect((await body('/v1/workbench/worktree',{id:'0badf00d',action:'run'})).status).toBe(422)
    const hash='a'.repeat(64)
    expect((await request('/v1/workbench/script-approve',{method:'POST',body:JSON.stringify({id:'deadbeef',hash})},trustedToken)).status).toBe(403)
    expect((await body('/v1/workbench/script-approve',{id:'deadbeef',hash})).status).toBe(200)
    expect(approveScripts).toHaveBeenCalledWith('deadbeef',hash)
    expect((await body('/v1/workbench/script-approve',{id:'feedface',hash})).status).toBe(409)
    // 请求体只认 {id, hash}
    for(const bad of [{id:'deadbeef'},{id:'deadbeef',hash:'xyz'},{id:'bad',hash},{id:'deadbeef',hash,extra:1}])expect((await body('/v1/workbench/script-approve',bad)).status).toBe(400)
    expect(approveScripts).toHaveBeenCalledTimes(2)
  })

  it('rewind (2026-10-21): preview / confirm / undo / resolve; exact bodies; 409 conflicts, 422 with reason, 502 with backup; agents denied',async()=>{
    const workbench=service(),{request,operatorToken,trustedToken}=await start(workbench)
    const ART='11111111-1111-4111-8111-111111111111',TOKEN='c'.repeat(64),UNDO='22222222-2222-4222-8222-222222222222'
    const preview={token:TOKEN,target:{artifactId:ART,to:'end',round:1},discarded:[]}
    const fail=(code:string,extra:Record<string,unknown>={})=>Object.assign(new Error(code),extra)
    const rewindPreview=vi.fn(async(id:string,_input:unknown)=>{
      if(id==='cafebabe')throw fail('rewind_unavailable',{reason:'branch_moved',detail:'x',steps:['secret']})
      if(id==='feedface')throw fail('rewind_needs_owner')
      if(id==='0badf00d')throw fail('rewind_noop')
      return preview
    })
    const rewind=vi.fn(async(id:string,_input:unknown)=>{
      if(id==='cafebabe')throw fail('rewind_confirmation_stale')
      if(id==='feedface')throw fail('rewind_failed',{rolledBack:true,backupRef:'refs/tendhearth/rewind/feedface/1',reason:'rewind_verify_file',path:'a.txt',steps:[{step:'branch'}]})
      if(id==='0badf00d')throw fail('rewind_ignored_conflict',{paths:['config/local.json']})
      return {rewindId:UNDO,backupRef:'refs/tendhearth/rewind/deadbeef/1',head:'p',discarded:[]}
    })
    const undoRewind=vi.fn(async(id:string,_expected?:string)=>{if(id==='cafebabe')throw fail('rewind_undo_stale');return {rewindId:'u',backupRef:'b',head:'h',discarded:[]}})
    const rewindResolve=vi.fn(async(id:string,choice:string)=>{if(id==='cafebabe')throw fail('rewind_not_blocked');return {resolution:choice}})
    Object.assign(workbench as object,{rewindPreview,rewind,undoRewind,rewindResolve})
    for(const key of ['GET /v1/workbench/rewind-preview','POST /v1/workbench/rewind','POST /v1/workbench/rewind-resolve'])expect(minTierFor(key)).toBe('admin')
    const get=(q:string,token=operatorToken)=>request(`/v1/workbench/rewind-preview?${q}`,{},token)
    const post=(path:string,value:unknown,token=operatorToken)=>request(path,{method:'POST',body:JSON.stringify(value)},token)
    expect((await get(`id=deadbeef&artifactId=${ART}&to=end`,trustedToken)).status).toBe(403)
    expect((await post('/v1/workbench/rewind',{id:'deadbeef',artifactId:ART,to:'end',token:TOKEN},trustedToken)).status).toBe(403)
    expect((await post('/v1/workbench/rewind-resolve',{id:'deadbeef',choice:'keep'},trustedToken)).status).toBe(403)
    expect(rewindPreview).not.toHaveBeenCalled();expect(rewind).not.toHaveBeenCalled();expect(rewindResolve).not.toHaveBeenCalled()
    const ok=await get(`id=deadbeef&artifactId=${ART}&to=end`)
    expect(ok.status).toBe(200);expect(await ok.json()).toEqual({preview})
    expect(rewindPreview).toHaveBeenCalledWith('deadbeef',{artifactId:ART,to:'end'})
    const unavailable=await get(`id=cafebabe&artifactId=${ART}&to=start`)
    expect(unavailable.status).toBe(422);expect(await unavailable.json()).toEqual({error:'rewind_unavailable',reason:'branch_moved',detail:'x'})
    expect((await get(`id=feedface&artifactId=${ART}&to=end`)).status).toBe(409)
    expect((await get(`id=0badf00d&artifactId=${ART}&to=end`)).status).toBe(422)
    for(const q of [`id=deadbeef&artifactId=${ART}`,`id=deadbeef&artifactId=${ART}&to=middle`,`id=bad&artifactId=${ART}&to=end`,`id=deadbeef&artifactId=${ART}&to=end&x=1`,`id=deadbeef&id=deadbeef&artifactId=${ART}&to=end`])expect((await get(q)).status).toBe(400)
    const done=await post('/v1/workbench/rewind',{id:'deadbeef',artifactId:ART,to:'end',token:TOKEN})
    expect(done.status).toBe(200);expect(await done.json()).toMatchObject({rewind:{rewindId:UNDO}})
    expect(rewind).toHaveBeenCalledWith('deadbeef',{artifactId:ART,to:'end',token:TOKEN})
    expect((await post('/v1/workbench/rewind',{id:'cafebabe',artifactId:ART,to:'end',token:TOKEN})).status).toBe(409)
    const failed=await post('/v1/workbench/rewind',{id:'feedface',artifactId:ART,to:'end',token:TOKEN})
    expect(failed.status).toBe(502);expect(await failed.json()).toEqual({error:'rewind_failed',rolledBack:true,backupRef:'refs/tendhearth/rewind/feedface/1',reason:'rewind_verify_file',path:'a.txt'})
    const ignored=await post('/v1/workbench/rewind',{id:'0badf00d',artifactId:ART,to:'end',token:TOKEN})
    expect(ignored.status).toBe(409);expect(await ignored.json()).toEqual({error:'rewind_ignored_conflict',paths:['config/local.json']})
    expect((await post('/v1/workbench/rewind',{id:'deadbeef',undo:UNDO})).status).toBe(200)
    expect(undoRewind).toHaveBeenCalledWith('deadbeef',UNDO)
    expect((await post('/v1/workbench/rewind',{id:'cafebabe',undo:UNDO})).status).toBe(409)
    // 请求体只认那两种形状
    for(const bad of [{id:'deadbeef',artifactId:ART,to:'end'},{id:'deadbeef',artifactId:ART,to:'end',token:'xyz'},{id:'deadbeef',artifactId:ART,to:'end',token:TOKEN,undo:UNDO},{id:'deadbeef',undo:'nope'},{id:'deadbeef',undo:UNDO,x:1},{id:'bad',undo:UNDO},{id:'deadbeef',artifactId:ART,to:'later',token:TOKEN}])expect((await post('/v1/workbench/rewind',bad)).status).toBe(400)
    expect(rewind).toHaveBeenCalledTimes(4);expect(undoRewind).toHaveBeenCalledTimes(2)
    for(const choice of ['keep','restore_backup']){const r=await post('/v1/workbench/rewind-resolve',{id:'deadbeef',choice});expect(r.status).toBe(200);expect(await r.json()).toEqual({resolved:{resolution:choice}})}
    expect((await post('/v1/workbench/rewind-resolve',{id:'cafebabe',choice:'keep'})).status).toBe(409)
    for(const bad of [{id:'deadbeef'},{id:'deadbeef',choice:'drop'},{id:'deadbeef',choice:'keep',x:1},{id:'bad',choice:'keep'}])expect((await post('/v1/workbench/rewind-resolve',bad)).status).toBe(400)
    expect(rewindResolve).toHaveBeenCalledTimes(3)
  })

  it('acknowledges an unattended executor only for the desktop operator credential',async()=>{
    const workbench=service(),{request,operatorToken,trustedToken}=await start(workbench)
    expect(minTierFor('POST /v1/workbench/unattended-ack')).toBe('admin')
    expect((await request('/v1/workbench/unattended-ack',{method:'POST'},trustedToken)).status).toBe(403)
    expect(workbench.acknowledgeUnattended).not.toHaveBeenCalled()
    const response=await request('/v1/workbench/unattended-ack',{method:'POST'},operatorToken)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({acknowledgedAt:1_700_000_000_000})
    expect(workbench.acknowledgeUnattended).toHaveBeenCalledOnce()
  })

  it('maps unattended_ack_unavailable from the service to 503',async()=>{
    const acknowledgeUnattended=vi.fn(()=>{throw new Error('unattended_ack_unavailable')})
    const {request,operatorToken}=await start(service({acknowledgeUnattended}))
    const response=await request('/v1/workbench/unattended-ack',{method:'POST'},operatorToken)
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({error:'unattended_ack_unavailable'})
  })

  it('maps unattended_ack_required from create to 428',async()=>{
    const create=vi.fn(()=>{throw new Error('unattended_ack_required')})
    const {request,operatorToken}=await start(service({create}))
    const response=await request('/v1/workbench/create',{method:'POST',body:JSON.stringify({path:'/tmp/project',providerId:'codex',text:'new'})},operatorToken)
    expect(response.status).toBe(428)
    expect(await response.json()).toEqual({error:'unattended_ack_required'})
  })

  it.each([['invalid_cursor',400],['workbench_archived',409]])('maps list/archive errors %s to %i',async(code,status)=>{
    const {request}=await start(service({list:()=>{throw new Error(code)}}))
    const response=await request('/v1/workbench')
    expect(response.status).toBe(status);expect(await response.json()).toEqual({error:code})
  })

  it('validates optional restart tokens and forwards approval only when supplied', async () => {
    const workbench=service(),{request}=await start(workbench)
    for(const restartToken of ['',null,7,'A'.repeat(64),'a'.repeat(63),'a'.repeat(65)]) {
      const response=await request('/v1/workbench/continue',{method:'POST',body:JSON.stringify({id:'deadbeef',text:'next',restartToken})})
      expect(response.status).toBe(400);expect(await response.json()).toEqual({error:'invalid_request'})
    }
    expect(workbench.continueTask).not.toHaveBeenCalled()
    const restartToken='a'.repeat(64)
    const response=await request('/v1/workbench/continue',{method:'POST',body:JSON.stringify({id:'deadbeef',text:' next ',restartToken})})
    expect(response.status).toBe(202)
    expect(workbench.continueTask).toHaveBeenCalledWith('deadbeef','next',{restartToken})
  })

  it.each(['restart_confirmation_required','restart_confirmation_stale'])('returns %s as 409 without echoing the token', async error => {
    const {request}=await start(service({continueTask:()=>{throw new Error(error)}}))
    const response=await request('/v1/workbench/continue',{method:'POST',body:JSON.stringify({id:'deadbeef',text:'next',restartToken:'a'.repeat(64)})})
    expect(response.status).toBe(409);expect(await response.json()).toEqual({error})
  })

  it('returns 409 for a stale task permission response', async () => {
    const workbench=service({resolvePermission:vi.fn(() => {throw new Error('permission_stale')})})
    const {request}=await start(workbench)
    const response=await request('/v1/workbench/permission',{
      method:'POST',body:JSON.stringify({id:'deadbeef',requestId:'123e4567-e89b-42d3-a456-426614174000',decision:'allow'}),
    })
    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({error:'permission_stale'})
  })
  it('requires owner routes for import and closure preparation and forwards native tokens separately',async()=>{
    const importNativeHistory=vi.fn(async()=>({task:TASK,source:{id:'source'},created:true})),prepareNativeResume=vi.fn(async()=>({token:'a'.repeat(64)})),continueNativeTask=vi.fn(async()=>TASK)
    const workbench=service({importNativeHistory,prepareNativeResume,continueNativeTask}),{request,operatorToken,trustedToken}=await start(workbench)
    const key=Buffer.from(JSON.stringify({v:1,providerId:'claude',nativeId:'native'})).toString('base64url'),input={key,pages:[{limit:100,cursor:null,sourceFingerprint:'b'.repeat(64)}],messageIds:['u']}
    for(const [path,body] of [['/v1/workbench/import',input],['/v1/workbench/prepare-resume',{id:TASK.id}] ] as const){
      expect(minTierFor('POST '+path)).toBe('admin')
      expect((await request(path,{method:'POST',body:JSON.stringify(body)},trustedToken)).status).toBe(403)
      expect((await request(path,{method:'POST',body:JSON.stringify(body)},operatorToken)).status).toBe(200)
      expect((await request(path+'/extra',{method:'POST',body:JSON.stringify(body)},operatorToken)).status).toBe(404)
    }
    expect(importNativeHistory).toHaveBeenCalledWith(input);expect(prepareNativeResume).toHaveBeenCalledWith(TASK.id,'native_resume')
    const response=await request('/v1/workbench/continue',{method:'POST',body:JSON.stringify({id:TASK.id,text:'next',sourceClosedToken:'a'.repeat(64)})},operatorToken)
    expect(response.status).toBe(202);expect(continueNativeTask).toHaveBeenCalledWith(TASK.id,'next','a'.repeat(64),undefined);expect(workbench.continueTask).not.toHaveBeenCalled()
    expect((await request('/v1/workbench/import',{method:'POST',body:JSON.stringify({...input,pages:[]})},operatorToken)).status).toBe(400)
    expect((await request('/v1/workbench/continue',{method:'POST',body:JSON.stringify({id:TASK.id,text:'next',sourceClosedToken:'bad'})},operatorToken)).status).toBe(400)
  })

  describe('GET /v1/workbench/task 长轮询', () => {
    it('不带 since ⇒ 不等待,detail 不带 since', async () => {
      const svc = service()
      const { request } = await start(svc)
      const response = await request('/v1/workbench/task?id=deadbeef')
      expect(response.status).toBe(200)
      expect(svc.changes.wait).not.toHaveBeenCalled()
      expect(svc.detail).toHaveBeenCalledWith('deadbeef', {})
    })

    it('带 since 与 wait_ms,但 detail 首次探测已经比 since 新 ⇒ 不必等,不调用 wait(顺带省掉一次冗余长轮询)', async () => {
      const svc = service()   // 默认 mock:detail 恒返回 version:5
      const { request } = await start(svc)
      const response = await request('/v1/workbench/task?id=deadbeef&since=4&wait_ms=99999')
      expect(response.status).toBe(200)
      expect(svc.changes.wait).not.toHaveBeenCalled()
      expect(svc.detail).toHaveBeenCalledTimes(1)
      expect(svc.detail).toHaveBeenCalledWith('deadbeef', { since: 4 })
      expect((await response.json()).version).toBe(5)
    })

    it('detail 首次探测还停在 since ⇒ 先 wait(钳到 20000),等它回来才第二次 detail({since})', async () => {
      let detailCalls = 0
      let resolveWait: (v: number) => void = () => {}
      const waitDone = new Promise<number>(resolve => { resolveWait = resolve })
      const detail = vi.fn((_id: string, opts?: { since?: number }) => {
        detailCalls++
        return { task: TASK, events: [], artifacts: [], version: detailCalls === 1 ? 4 : 6, ...(opts?.since !== undefined ? { since: opts.since } : {}) }
      })
      const wait = vi.fn(async () => waitDone)
      const svc = service({ detail, changes: { wait } })
      const { request } = await start(svc)
      const responsePromise = request('/v1/workbench/task?id=deadbeef&since=4&wait_ms=99999')
      // 等**条件**,不是赌时钟:`wait` 被调用本身就证明第一次 detail 已经发生、
      // handler 正停在长轮询上。这里原来是 `setTimeout(r, 5)` —— 满载套件里
      // (614 个文件 / 18 worker)5ms 真时钟不够让这条异步链推进到 wait,
      // 2026-09-19 就这么假红过一次(detail 0 次)。断言一个字没动。
      await vi.waitFor(() => expect(wait).toHaveBeenCalled(), { timeout: 5_000 })
      // 卡在 wait 上:第一次 detail 已经发生(拿到 version:4,没超过 since),第二次还没有。
      expect(detail).toHaveBeenCalledTimes(1)
      expect(wait).toHaveBeenCalledWith('deadbeef', 4, 20000)
      resolveWait(6)
      const response = await responsePromise
      expect(response.status).toBe(200)
      expect(detail).toHaveBeenCalledTimes(2)
      expect(detail).toHaveBeenNthCalledWith(1, 'deadbeef', { since: 4 })
      expect(detail).toHaveBeenNthCalledWith(2, 'deadbeef', { since: 4 })
      expect((await response.json()).version).toBe(6)
    })

    it('since_cursor(P1b):游标没超过就挂在 waitCursor 上,醒了按同一个 since_cursor 再取一次;已经超过 / 不等 ⇒ 直接回', async () => {
      let detailCalls = 0
      let resolveWait: (v: number) => void = () => {}
      const waitDone = new Promise<number>(resolve => { resolveWait = resolve })
      const detail = vi.fn((_id: string, _opts?: { sinceCursor?: number }) => { detailCalls++; return { task: TASK, events: [], artifacts: [], version: 1, cursor: detailCalls === 1 ? 10 : 12 } })
      const waitCursor = vi.fn(async () => waitDone)
      const svc = service({ detail, changes: { wait: vi.fn(), waitCursor } })
      const { request } = await start(svc)
      const responsePromise = request('/v1/workbench/task?id=deadbeef&since_cursor=10&wait_ms=99999')
      await vi.waitFor(() => expect(waitCursor).toHaveBeenCalled(), { timeout: 5_000 })
      expect(waitCursor).toHaveBeenCalledWith('deadbeef', 10, 20000)
      resolveWait(12)
      const response = await responsePromise
      expect(detail).toHaveBeenNthCalledWith(1, 'deadbeef', { sinceCursor: 10 })
      expect(detail).toHaveBeenNthCalledWith(2, 'deadbeef', { sinceCursor: 10 })
      expect((await response.json()).cursor).toBe(12)
      detailCalls = 0
      expect((await (await request('/v1/workbench/task?id=deadbeef&since_cursor=3&wait_ms=99999')).json()).cursor).toBe(10)
      detailCalls = 1
      expect((await request('/v1/workbench/task?id=deadbeef&since_cursor=12')).status).toBe(200)
      expect(waitCursor).toHaveBeenCalledTimes(1)
    })

    it('since 和 since_cursor 不能一起给;since_cursor 不是非负整数 / 给了两次 ⇒ 400', async () => {
      const svc = service({ detail: vi.fn(() => ({ task: TASK, events: [], artifacts: [], version: 1, cursor: 1 })), changes: { wait: vi.fn(), waitCursor: vi.fn() } })
      const { request } = await start(svc)
      for (const q of ['since=1&since_cursor=1', 'since_cursor=-1', 'since_cursor=x', 'since_cursor=1&since_cursor=2'])
        expect((await request(`/v1/workbench/task?id=deadbeef&${q}`)).status).toBe(400)
    })

    it('未知 id 带 since+wait_ms ⇒ 404,不等 20 秒(detail 探测就抛 not_found,wait 不被调用)', async () => {
      const detail = vi.fn(() => { throw new Error('not_found') })
      const wait = vi.fn(async () => 0)
      const svc = service({ detail, changes: { wait } })
      const { request } = await start(svc)
      const response = await request('/v1/workbench/task?id=deadbeef&since=4&wait_ms=99999')
      expect(response.status).toBe(404)
      expect(await response.json()).toEqual({ error: 'not_found' })
      expect(wait).not.toHaveBeenCalled()
      expect(detail).toHaveBeenCalledTimes(1)
    })

    it('since 有、wait_ms 缺省 ⇒ 不等待,只做增量返回(桌面首帧用)', async () => {
      const svc = service()
      const { request } = await start(svc)
      const response = await request('/v1/workbench/task?id=deadbeef&since=4')
      expect(response.status).toBe(200)
      expect(svc.changes.wait).not.toHaveBeenCalled()
      expect(svc.detail).toHaveBeenCalledWith('deadbeef', { since: 4 })
    })

    it('wait_ms=0 与 since 都给出 ⇒ 不等待,只做增量返回', async () => {
      const svc = service()
      const { request } = await start(svc)
      const response = await request('/v1/workbench/task?id=deadbeef&since=4&wait_ms=0')
      expect(response.status).toBe(200)
      expect(svc.changes.wait).not.toHaveBeenCalled()
      expect(svc.detail).toHaveBeenCalledWith('deadbeef', { since: 4 })
    })

    it('since / wait_ms 非法或重复 ⇒ 400', async () => {
      const { request } = await start(service())
      const queries = ['since=-1', 'since=abc', 'since=1&wait_ms=x', 'since=1&since=2', 'wait_ms=1&wait_ms=2', 'wait_ms=-1', 'since=1.5', 'since=' + '1'.repeat(13)]
      for (const q of queries) {
        expect((await request(`/v1/workbench/task?id=deadbeef&${q}`)).status).toBe(400)
      }
    })
  })

  describe('POST /v1/workbench/cancel expectedRunId', () => {
    it('透传合法 expectedRunId', async () => {
      const svc = service()
      const { request } = await start(svc)
      const response = await request('/v1/workbench/cancel', { method: 'POST', body: JSON.stringify({ id: 'deadbeef', expectedRunId: 'run-1' }) })
      expect(response.status).toBe(202)
      expect(svc.cancel).toHaveBeenCalledWith('deadbeef', 'run-1')
    })

    it('缺省 expectedRunId ⇒ cancel(id, undefined)', async () => {
      const svc = service()
      const { request } = await start(svc)
      expect((await request('/v1/workbench/cancel', { method: 'POST', body: JSON.stringify({ id: 'deadbeef' }) })).status).toBe(202)
      expect(svc.cancel).toHaveBeenCalledWith('deadbeef', undefined)
    })

    it('非字符串类型 ⇒ 视为缺省,cancel(id, undefined)', async () => {
      const svc = service()
      const { request } = await start(svc)
      const response = await request('/v1/workbench/cancel', { method: 'POST', body: JSON.stringify({ id: 'deadbeef', expectedRunId: 7 }) })
      expect(response.status).toBe(202)
      expect(svc.cancel).toHaveBeenCalledWith('deadbeef', undefined)
    })

    it('非法非空字符串 ⇒ 400,不调用 cancel', async () => {
      const svc = service()
      const { request } = await start(svc)
      for (const expectedRunId of ['', 'bad run id!', 'x'.repeat(129)]) {
        const response = await request('/v1/workbench/cancel', { method: 'POST', body: JSON.stringify({ id: 'deadbeef', expectedRunId }) })
        expect(response.status).toBe(400)
      }
      expect(svc.cancel).not.toHaveBeenCalled()
    })
  })

  describe('逐文件 diff 审阅', () => {
    const validArtifactId = '123e4567-e89b-42d3-a456-426614174000'

    it('GET review 只在合法 id 下读出该任务的审阅轮次,缺省 / 非法 id ⇒ 400', async () => {
      const reviewList = vi.fn(() => [{ artifactId: validArtifactId, status: 'complete' }])
      const { request, trustedToken } = await start(service({ reviewList }))
      const response = await request('/v1/workbench/review?id=deadbeef')
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ reviews: [{ artifactId: validArtifactId, status: 'complete' }] })
      expect(reviewList).toHaveBeenCalledWith('deadbeef')
      for (const suffix of ['', 'id=bad', 'id=deadbeef&id=cafefeed']) {
        expect((await request('/v1/workbench/review?' + suffix)).status).toBe(400)
      }
      expect((await request('/v1/workbench/review?id=deadbeef', {}, trustedToken)).status).toBe(403)
    })

    it('POST review-mark 校验字段并回传标记', async () => {
      const markReviewFile = vi.fn(() => MARK)
      const workbench = service({ markReviewFile })
      const { request, trustedToken } = await start(workbench)
      const body = { id: 'deadbeef', artifactId: validArtifactId, path: 'src/a.ts', mark: 'accepted', comment: '看起来行' }
      const response = await request('/v1/workbench/review-mark', { method: 'POST', body: JSON.stringify(body) })
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ mark: MARK })
      expect(markReviewFile).toHaveBeenCalledWith('deadbeef', { artifactId: validArtifactId, path: 'src/a.ts', mark: 'accepted', comment: '看起来行' })
      // comment 是可选的
      markReviewFile.mockClear()
      expect((await request('/v1/workbench/review-mark', { method: 'POST', body: JSON.stringify({ id: 'deadbeef', artifactId: validArtifactId, path: 'src/a.ts', mark: 'returned' }) })).status).toBe(200)
      expect(markReviewFile).toHaveBeenCalledWith('deadbeef', { artifactId: validArtifactId, path: 'src/a.ts', mark: 'returned' })
      for (const bad of [
        { id: 'bad', artifactId: validArtifactId, path: 'src/a.ts', mark: 'accepted' },
        { id: 'deadbeef', artifactId: 'x', path: 'src/a.ts', mark: 'accepted' },
        { id: 'deadbeef', artifactId: validArtifactId, path: '', mark: 'accepted' },
        { id: 'deadbeef', artifactId: validArtifactId, path: 'x'.repeat(4097), mark: 'accepted' },
        { id: 'deadbeef', artifactId: validArtifactId, path: 'src/a.ts', mark: 'maybe' },
        { id: 'deadbeef', artifactId: validArtifactId, path: 'src/a.ts', mark: 'accepted', comment: '长'.repeat(2001) },
      ]) {
        expect((await request('/v1/workbench/review-mark', { method: 'POST', body: JSON.stringify(bad) })).status).toBe(400)
      }
      expect((await request('/v1/workbench/review-mark', { method: 'POST', body: JSON.stringify({ id: 'deadbeef', artifactId: validArtifactId, path: 'src/a.ts', mark: 'accepted' }) }, trustedToken)).status).toBe(403)
    })

    it('POST review-return 校验字段、传入可选 inputRequestId 并回传续接后的任务', async () => {
      const returnReviewFiles = vi.fn(() => TASK)
      const { request, trustedToken } = await start(service({ returnReviewFiles }))
      const body = { id: 'deadbeef', artifactId: validArtifactId, paths: ['src/a.ts', 'src/b.ts'], comment: '这两处判空漏了' }
      const response = await request('/v1/workbench/review-return', { method: 'POST', body: JSON.stringify(body) })
      expect(response.status).toBe(202)
      expect(await response.json()).toEqual({ task: TASK })
      expect(returnReviewFiles).toHaveBeenCalledWith('deadbeef', { artifactId: validArtifactId, paths: ['src/a.ts', 'src/b.ts'], comment: '这两处判空漏了' })
      const requestId = '123e4567-e89b-42d3-a456-426614174001'
      returnReviewFiles.mockClear()
      expect((await request('/v1/workbench/review-return', { method: 'POST', body: JSON.stringify({ ...body, inputRequestId: requestId }) })).status).toBe(202)
      expect(returnReviewFiles).toHaveBeenCalledWith('deadbeef', { artifactId: validArtifactId, paths: ['src/a.ts', 'src/b.ts'], comment: '这两处判空漏了', inputRequestId: requestId })
      for (const bad of [
        { id: 'bad', artifactId: validArtifactId, paths: ['src/a.ts'], comment: '改' },
        { id: 'deadbeef', artifactId: 'x', paths: ['src/a.ts'], comment: '改' },
        { id: 'deadbeef', artifactId: validArtifactId, paths: [], comment: '改' },
        { id: 'deadbeef', artifactId: validArtifactId, paths: Array.from({ length: 21 }, () => 'src/a.ts'), comment: '改' },
        { id: 'deadbeef', artifactId: validArtifactId, paths: ['src/a.ts', ''], comment: '改' },
        { id: 'deadbeef', artifactId: validArtifactId, paths: ['src/a.ts'], comment: '' },
        { id: 'deadbeef', artifactId: validArtifactId, paths: ['src/a.ts'], comment: '   ' },
        { id: 'deadbeef', artifactId: validArtifactId, paths: ['src/a.ts'], comment: '长'.repeat(2001) },
        { id: 'deadbeef', artifactId: validArtifactId, paths: ['src/a.ts'], comment: '改', inputRequestId: 'not-a-uuid' },
        { id: 'deadbeef', artifactId: validArtifactId, paths: ['src/a.ts'], comment: '改', asLesson: 'yes' },
        { id: 'deadbeef', artifactId: validArtifactId, paths: ['src/a.ts'], comment: '改', asLesson: 1 },
      ]) {
        expect((await request('/v1/workbench/review-return', { method: 'POST', body: JSON.stringify(bad) })).status).toBe(400)
      }
      expect((await request('/v1/workbench/review-return', { method: 'POST', body: JSON.stringify(body) }, trustedToken)).status).toBe(403)
    })

    it('POST review-return 透传 asLesson:true(false 不传);lesson 单独放在响应体上', async () => {
      const returnReviewFiles = vi.fn((_id: string, input: { asLesson?: true }) => input.asLesson ? { ...TASK, lesson: { ok: false, error: 'full' } } : TASK)
      const { request } = await start(service({ returnReviewFiles }))
      const body = { id: 'deadbeef', artifactId: validArtifactId, paths: ['src/a.ts'], comment: '改' }
      const response = await request('/v1/workbench/review-return', { method: 'POST', body: JSON.stringify({ ...body, asLesson: true }) })
      expect(response.status).toBe(202)
      expect(await response.json()).toEqual({ task: TASK, lesson: { ok: false, error: 'full' } })
      expect(returnReviewFiles).toHaveBeenLastCalledWith('deadbeef', { artifactId: validArtifactId, paths: ['src/a.ts'], comment: '改', asLesson: true })
      const off = await request('/v1/workbench/review-return', { method: 'POST', body: JSON.stringify({ ...body, asLesson: false }) })
      expect(await off.json()).toEqual({ task: TASK })
      expect(returnReviewFiles).toHaveBeenLastCalledWith('deadbeef', { artifactId: validArtifactId, paths: ['src/a.ts'], comment: '改' })
      const receipt = { id: '123e4567-e89b-42d3-a456-426614174001', taskId: 'deadbeef', runId: 'run-1', text: '打回', status: 'sending', createdAt: 1, error: null }
      returnReviewFiles.mockImplementationOnce(() => ({ ...receipt, lesson: { ok: true } }) as never)
      const live = await request('/v1/workbench/review-return', { method: 'POST', body: JSON.stringify({ ...body, asLesson: true }) })
      expect(await live.json()).toEqual({ input: receipt, lesson: { ok: true } })
    })

    // 评审 2026-09-21 #7:保留会话还活着时,打回走的是 submitInput,回的是一张投递回执而不是任务视图。
    it('POST review-return 回的是回执时,响应体是 {input} 而不是 {task}', async () => {
      const receipt = { id: '123e4567-e89b-42d3-a456-426614174001', taskId: 'deadbeef', runId: 'run-1', text: '打回以下改动，请按意见修改：', status: 'sending', createdAt: 1, error: null }
      const { request } = await start(service({ returnReviewFiles: vi.fn(async () => receipt) }))
      const response = await request('/v1/workbench/review-return', { method: 'POST', body: JSON.stringify({ id: 'deadbeef', artifactId: validArtifactId, paths: ['src/a.ts'], comment: '改' }) })
      expect(response.status).toBe(202)
      expect(await response.json()).toEqual({ input: receipt })
    })

    // 终审(2026-09-17):原会话不能恢复时,打回也要能带着重开令牌再来一次 —— 校验跟 continue 那道门一模一样。
    it('POST review-return 透传 restartToken;不是 64 位十六进制就 400', async () => {
      const returnReviewFiles = vi.fn(() => TASK)
      const { request } = await start(service({ returnReviewFiles }))
      const body = { id: 'deadbeef', artifactId: validArtifactId, paths: ['src/a.ts'], comment: '改' }
      const restartToken = 'a'.repeat(64)
      expect((await request('/v1/workbench/review-return', { method: 'POST', body: JSON.stringify({ ...body, restartToken }) })).status).toBe(202)
      expect(returnReviewFiles).toHaveBeenCalledWith('deadbeef', { artifactId: validArtifactId, paths: ['src/a.ts'], comment: '改', restartToken })
      for (const bad of ['', 'A'.repeat(64), 'a'.repeat(63), 'a'.repeat(65), 'z'.repeat(64), 123]) {
        expect((await request('/v1/workbench/review-return', { method: 'POST', body: JSON.stringify({ ...body, restartToken: bad }) })).status).toBe(400)
      }
    })

    it('service 抛出 restart_confirmation_required / stale ⇒ 409', async () => {
      for (const code of ['restart_confirmation_required', 'restart_confirmation_stale']) {
        const { request } = await start(service({ returnReviewFiles: vi.fn(() => { throw new Error(code) }) }))
        const response = await request('/v1/workbench/review-return', { method: 'POST', body: JSON.stringify({ id: 'deadbeef', artifactId: validArtifactId, paths: ['src/a.ts'], comment: '改' }) })
        expect(response.status).toBe(409)
        expect(await response.json()).toEqual({ error: code })
      }
    })

    it('service 抛出 review_file_unmarkable / invalid_review_reference ⇒ 400,workbench_busy ⇒ 409', async () => {
      const unmarkable = vi.fn(() => { throw new Error('review_file_unmarkable') })
      const invalidRef = vi.fn(() => { throw new Error('invalid_review_reference') })
      const busy = vi.fn(() => { throw new Error('workbench_busy') })
      const body = { id: 'deadbeef', artifactId: validArtifactId, path: 'src/a.ts', mark: 'accepted' }
      {
        const { request } = await start(service({ markReviewFile: unmarkable }))
        const response = await request('/v1/workbench/review-mark', { method: 'POST', body: JSON.stringify(body) })
        expect(response.status).toBe(400)
        expect(await response.json()).toEqual({ error: 'review_file_unmarkable' })
      }
      {
        const { request } = await start(service({ markReviewFile: invalidRef }))
        const response = await request('/v1/workbench/review-mark', { method: 'POST', body: JSON.stringify(body) })
        expect(response.status).toBe(400)
        expect(await response.json()).toEqual({ error: 'invalid_review_reference' })
      }
      {
        const { request } = await start(service({ returnReviewFiles: busy }))
        const response = await request('/v1/workbench/review-return', { method: 'POST', body: JSON.stringify({ id: 'deadbeef', artifactId: validArtifactId, paths: ['src/a.ts'], comment: '改' }) })
        expect(response.status).toBe(409)
        expect(await response.json()).toEqual({ error: 'workbench_busy' })
      }
    })

    // 终审 M7:打回改走 submitInput 之后,这条路由也能吐 submitInput 的整套错误码 ——
    // 存不下补充是「这会儿没法办」,不是 internal。
    it('service 抛出 input_storage_unavailable ⇒ 503;input_stale ⇒ 409', async () => {
      for (const [code, status] of [['input_storage_unavailable', 503], ['input_stale', 409]] as const) {
        const { request } = await start(service({ returnReviewFiles: vi.fn(async () => { throw new Error(code) }) }))
        const response = await request('/v1/workbench/review-return', { method: 'POST', body: JSON.stringify({ id: 'deadbeef', artifactId: validArtifactId, paths: ['src/a.ts'], comment: '改' }) })
        expect(response.status).toBe(status)
        expect(await response.json()).toEqual({ error: code })
      }
    })

    it('三条都是 admin 档', () => {
      expect(minTierFor('GET /v1/workbench/review')).toBe('admin')
      expect(minTierFor('POST /v1/workbench/review-mark')).toBe('admin')
      expect(minTierFor('POST /v1/workbench/review-return')).toBe('admin')
    })
  })

})

it('old workbench list omits goal discovery until explicitly enabled for the operator', async () => {
  let enabled = false
  const tasks = {tasks:[]}
  const list = workbenchRoutes({workbench:{list:()=>tasks} as never,standingGoals:()=>enabled})['GET /v1/workbench']!
  const operator = {tier:'admin',origin:'operator'} as const
  expect(await list(new URLSearchParams(),null,operator)).toEqual({status:200,body:tasks})
  enabled = true
  expect(await list(new URLSearchParams(),null,operator)).toEqual({status:200,body:{...tasks,standingGoals:true}})
  expect(await list(new URLSearchParams(),null,{tier:'admin',origin:'session'})).toEqual({status:200,body:tasks})
})
