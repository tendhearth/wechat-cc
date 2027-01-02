import {beforeEach, afterEach, it, expect, vi} from 'vitest'
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createWorkbenchProxy} from './workbench-proxy'
let dir:string
beforeEach(()=>{dir=mkdtempSync(join(tmpdir(),'cc-wb-proxy-'));writeFileSync(join(dir,'operator'),'server-only');writeFileSync(join(dir,'internal-api-info.json'),JSON.stringify({baseUrl:'http://127.0.0.1:9001',operatorTokenFilePath:join(dir,'operator')}))})
afterEach(()=>rmSync(dir,{recursive:true,force:true}))
const req=(path='/v1/workbench',method='GET',headers={})=>new Request('http://127.0.0.1:4187'+path,{method,headers,...(method==='POST'?{body:'{"text":"test"}'}:{})})
const bodyLimits=[['/v1/workbench/continue',128*1024],['/v1/workbench/attachment?draft=owned',12*1024*1024]] as const
it.each(bodyLimits)('accepts exactly the UTF-8 byte limit for %s',async(path,limit)=>{
 const body='é'.repeat(limit/2),upstream=vi.fn(async(_url:string,_init?:RequestInit)=>Response.json({ok:true}))
 const proxy=createWorkbenchProxy({stateDir:dir,dryRun:false,allowWrites:true,fetch:upstream})
 const response=await proxy(new Request('http://127.0.0.1:4187'+path,{method:'POST',body}))
 expect(response?.status).toBe(200);expect(upstream.mock.calls[0]?.[1]?.body).toBe(body)
})
it.each(bodyLimits)('stops streamed input above the byte limit for %s before buffering the rest or forwarding',async(path,limit)=>{
 let reads=0;const cancel=vi.fn(),chunks=[new Uint8Array(limit),new Uint8Array(1),new Uint8Array(64)]
 const stream=new ReadableStream<Uint8Array>({pull(controller){const chunk=chunks[reads++];if(chunk)controller.enqueue(chunk);else controller.close()},cancel},{highWaterMark:0})
 const request=new Request('http://127.0.0.1:4187'+path,{method:'POST',body:stream}),upstream=vi.fn(async()=>Response.json({ok:true}))
 const response=await createWorkbenchProxy({stateDir:dir,dryRun:false,allowWrites:true,fetch:upstream})(request)
 expect(response?.status).toBe(413);expect(await response!.json()).toEqual({error:'request_body_too_large'})
 expect(upstream).not.toHaveBeenCalled();expect(reads).toBe(2);expect(cancel).toHaveBeenCalledTimes(1)
})
it('rejects a declared oversized upload without reading its body or accessing daemon discovery',async()=>{
 let reads=0;const cancel=vi.fn(),stream=new ReadableStream<Uint8Array>({pull(controller){reads++;controller.enqueue(new Uint8Array(1));controller.close()},cancel},{highWaterMark:0})
 const request=new Request('http://127.0.0.1:4187/v1/workbench/attachment',{method:'POST',headers:{'content-length':String(12*1024*1024+1)},body:stream}),upstream=vi.fn()
 const response=await createWorkbenchProxy({stateDir:join(dir,'missing'),dryRun:false,allowWrites:true,fetch:upstream})(request)
 expect(response?.status).toBe(413);expect(await response!.json()).toEqual({error:'request_body_too_large'})
 expect(reads).toBe(0);expect(cancel).toHaveBeenCalledTimes(1);expect(upstream).not.toHaveBeenCalled()
})
it('proxies exact reads with a host-only credential and preserves query/status',async()=>{
 const upstream=vi.fn(async(_url:string,_init?:RequestInit)=>Response.json({tasks:[]}, {status:200}))
 const proxy=createWorkbenchProxy({stateDir:dir,dryRun:false,allowWrites:false,fetch:upstream})
 const res=await proxy(req('/v1/workbench/task?id=deadbeef'))
 expect(upstream.mock.calls[0]?.[0]).toBe('http://127.0.0.1:9001/v1/workbench/task?id=deadbeef')
 expect((upstream.mock.calls[0] as any)[1].headers.authorization).toBe('Bearer server-only')
 expect(await res!.text()).toBe('{"tasks":[]}')
})
it('mock mode and default read-only mode never reach a real daemon for mutations',async()=>{
 const upstream=vi.fn()
 for(const flags of [{dryRun:true,allowWrites:true},{dryRun:false,allowWrites:false}]){
 const res=await createWorkbenchProxy({stateDir:dir,fetch:upstream,...flags})(req('/v1/workbench/create','POST'))
 expect(res!.status).toBe(flags.dryRun?503:403)
 }
 expect(upstream).not.toHaveBeenCalled()
})
it('only explicit task writes pass; cross-origin and unknown routes are refused',async()=>{
 const upstream=vi.fn(async()=>Response.json({task:{id:'deadbeef'}},{status:202}))
 const proxy=createWorkbenchProxy({stateDir:dir,dryRun:false,allowWrites:true,fetch:upstream})
 expect((await proxy(req('/v1/workbench/create','POST')))?.status).toBe(202)
 expect((await proxy(req('/v1/matter/permission','POST')))?.status).toBe(202)
 expect((await proxy(req('/v1/workbench/create','POST',{origin:'http://localhost:9999'})))?.status).toBe(403)
 expect((await proxy(req('/v1/workbench/task/extra')))?.status).toBe(405)
 expect(await proxy(req('/v1/memory'))).toBeNull()
 expect(upstream).toHaveBeenCalledTimes(2)
})
it('distinguishes an old upstream from missing local routing',async()=>{
 const proxy=createWorkbenchProxy({stateDir:dir,dryRun:false,allowWrites:false,fetch:vi.fn(async()=>Response.json({error:'not_found'},{status:404}))})
 expect(await (await proxy(req()))!.json()).toEqual({error:'workbench_endpoint_missing'})
})
it('rejects non-loopback Host even with matching same-origin headers',async()=>{
 const upstream=vi.fn(async()=>Response.json({task:{id:'deadbeef'}},{status:202}))
 const proxy=createWorkbenchProxy({stateDir:dir,dryRun:false,allowWrites:true,fetch:upstream})
 const res=await proxy(new Request('http://attacker.example:4187/v1/workbench/create',{
  method:'POST',headers:{origin:'http://attacker.example:4187','sec-fetch-site':'same-origin'},body:'{}',
 }))
 expect(res?.status).toBe(403)
 expect(upstream).not.toHaveBeenCalled()
})

it('keeps archive writes behind explicit host write access while passing literal search queries',async()=>{
 const upstream=vi.fn(async(_url:string,_init?:RequestInit)=>Response.json({task:{id:'deadbeef'}},{status:200}))
 const readonly=createWorkbenchProxy({stateDir:dir,dryRun:false,allowWrites:false,fetch:upstream})
 expect((await readonly(req('/v1/workbench/archive','POST')))?.status).toBe(403)
 expect(upstream).not.toHaveBeenCalled()
 const writable=createWorkbenchProxy({stateDir:dir,dryRun:false,allowWrites:true,fetch:upstream})
 expect((await writable(req('/v1/workbench/archive','POST')))?.status).toBe(200)
 for(const path of ['/v1/workbench/sessions?providerId=claude','/v1/workbench/session?key=opaque'])expect((await readonly(req(path)))?.status).toBe(200)
 expect((await readonly(req('/v1/workbench/session','POST')))?.status).toBe(405)
 expect((await readonly(req('/v1/workbench/session/extra')))?.status).toBe(405)
 expect((await readonly(req('/v1/workbench?q=..&archived=all&limit=10')))?.status).toBe(200)
 expect(upstream.mock.calls.at(-1)?.[0]).toBe('http://127.0.0.1:9001/v1/workbench?q=..&archived=all&limit=10')
 expect((await writable(req('/v1/workbench/archive/extra','POST')))?.status).toBe(405)
 expect((await readonly(req('/v1/workbench/unattended-ack','POST')))?.status).toBe(403)
 expect((await writable(req('/v1/workbench/unattended-ack','POST')))?.status).toBe(200)
 expect((await writable(req('/v1/workbench/unattended-ack')))?.status).toBe(405)
 expect((await readonly(req('/v1/matter/changes?id=deadbeef')))?.status).toBe(200)
 expect((await readonly(req('/v1/matter/review-mark','POST')))?.status).toBe(403)
 expect((await writable(req('/v1/matter/review-mark','POST')))?.status).toBe(200)
 expect((await writable(req('/v1/matter/review-mark')))?.status).toBe(405)
 expect((await readonly(req('/v1/matter/review-return','POST')))?.status).toBe(403)
 expect((await writable(req('/v1/matter/review-return','POST')))?.status).toBe(200)
 expect((await writable(req('/v1/matter/review-return')))?.status).toBe(405)
})

const liveRoutes = [
 ['POST', '/v1/matter/handoff'],
 ['GET', '/v1/workbench/entry-options'],
 ['POST', '/v1/matter/create'],
 ['GET', '/v1/matter/create-receipt'],
 ['POST', '/v1/workbench/prepare-continuation'],
 ['GET', '/v1/workbench/models'],
 ['POST', '/v1/workbench/attachment'],
 ['GET', '/v1/workbench/attachment'],
 ['POST', '/v1/workbench/discard-attachment'],
 ['GET', '/v1/workbench/attention'],
 ['POST', '/v1/workbench/input'],
 ['POST', '/v1/workbench/withdraw-input'],
 ['POST', '/v1/matter/answer'],
] as const

it.each(liveRoutes)('forwards authorized %s %s with the exact method and host credential',async(method,path)=>{
 const upstream=vi.fn(async(_url:string,_init?:RequestInit)=>Response.json({ok:true},{status:202}))
 const proxy=createWorkbenchProxy({stateDir:dir,dryRun:false,allowWrites:method==='POST',fetch:upstream})
 const response=await proxy(req(path,method))
 expect(response?.status).toBe(202)
 expect(await response!.json()).toEqual({ok:true})
 expect(upstream).toHaveBeenCalledTimes(1)
 expect(upstream.mock.calls[0]?.[0]).toBe('http://127.0.0.1:9001'+path)
 expect(upstream.mock.calls[0]?.[1]).toMatchObject({method,headers:{authorization:'Bearer server-only','content-type':'application/json'}})
 expect(upstream.mock.calls[0]?.[1]?.body).toBe(method==='POST'?'{"text":"test"}':undefined)
})

it.each(liveRoutes)('refuses the wrong method and extended paths around %s %s',async(method,path)=>{
 const upstream=vi.fn()
 const proxy=createWorkbenchProxy({stateDir:dir,dryRun:false,allowWrites:true,fetch:upstream})
 for(const [candidateMethod,candidatePath] of [
  ...(path==='/v1/workbench/attachment'?[]:[[method==='GET'?'POST':'GET',path]]),
  ['DELETE',path],
  [method,path+'/extra'],
  [method,path+'-extra'],
  [method,path+'/'],
 ])expect((await proxy(req(candidatePath!,candidateMethod!)))?.status).toBe(405)
 expect(upstream).not.toHaveBeenCalled()
})

it.each(liveRoutes)('keeps %s %s isolated from mock previews and foreign pages',async(method,path)=>{
 const upstream=vi.fn()
 const dry=createWorkbenchProxy({stateDir:dir,dryRun:true,allowWrites:true,fetch:upstream})
 expect((await dry(req(path,method)))?.status).toBe(503)
 const proxy=createWorkbenchProxy({stateDir:dir,dryRun:false,allowWrites:true,fetch:upstream})
 expect((await proxy(req(path,method,{origin:'https://foreign.example'})))?.status).toBe(403)
 expect((await proxy(req(path,method,{'sec-fetch-site':'cross-site'})))?.status).toBe(403)
 if(method==='POST'){
  const readonly=createWorkbenchProxy({stateDir:dir,dryRun:false,allowWrites:false,fetch:upstream})
  expect((await readonly(req(path,method)))?.status).toBe(403)
 }
 expect(upstream).not.toHaveBeenCalled()
})
it('/v1/phone/* 在 live 预览里走真 daemon(POST link / GET devices),mock 模式交给 shim,别的方法一律 405',async()=>{
 const upstream=vi.fn(async(_u:string,_i?:RequestInit)=>new Response('{"ok":true}',{status:200}))
 const live=createWorkbenchProxy({stateDir:dir,dryRun:false,allowWrites:true,fetch:upstream})
 expect((await live(req('/v1/phone/link','POST')))?.status).toBe(200);expect(upstream.mock.calls[0]?.[0]).toBe('http://127.0.0.1:9001/v1/phone/link')
 expect((await live(req('/v1/phone/devices')))?.status).toBe(200)
 expect((await live(req('/v1/phone/link')))?.status).toBe(405)
 expect((await live(req('/v1/phone/devices','POST')))?.status).toBe(405)
 expect((await live(req('/v1/phone/link/extra','POST')))?.status).toBe(405)
 expect((await createWorkbenchProxy({stateDir:dir,dryRun:false,allowWrites:false,fetch:upstream})(req('/v1/phone/link','POST')))?.status).toBe(403)
 const mock=createWorkbenchProxy({stateDir:dir,dryRun:true,allowWrites:true,fetch:upstream})
 expect(await mock(req('/v1/phone/link','POST'))).toBeNull()
 expect(await mock(req('/v1/phone/devices'))).toBeNull()
 expect(await live(req('/v1/phonex','POST'))).toBeNull()
})
it('GET /v1/connections goes to the real daemon in live preview, and is left to the shim\'s demo route in mock mode (M6)',async()=>{
 const upstream=vi.fn(async(_url:string,_init?:RequestInit)=>Response.json({sources:[]}))
 const live=await createWorkbenchProxy({stateDir:dir,dryRun:false,allowWrites:false,fetch:upstream})(req('/v1/connections'))
 expect(live?.status).toBe(200);expect(upstream.mock.calls[0]?.[0]).toBe('http://127.0.0.1:9001/v1/connections')
 expect(await createWorkbenchProxy({stateDir:dir,dryRun:true,allowWrites:false,fetch:upstream})(req('/v1/connections'))).toBeNull()
 expect((await createWorkbenchProxy({stateDir:dir,dryRun:false,allowWrites:true,fetch:upstream})(req('/v1/connections','POST')))?.status).toBe(405)
 expect(await createWorkbenchProxy({stateDir:dir,dryRun:false,allowWrites:true,fetch:upstream})(req('/v1/connectionsx'))).toBeNull()
})
it('GET /v1/cli/sessions(此刻里的终端会话):live 走真 daemon、带 query;mock 交给 shim;POST 与旁路都不放',async()=>{
 const upstream=vi.fn(async(_url:string,_init?:RequestInit)=>Response.json({ok:true,sessions:[]}))
 const live=await createWorkbenchProxy({stateDir:dir,dryRun:false,allowWrites:false,fetch:upstream})(req('/v1/cli/sessions?limit=20'))
 expect(live?.status).toBe(200);expect(upstream.mock.calls[0]?.[0]).toBe('http://127.0.0.1:9001/v1/cli/sessions?limit=20')
 expect(await createWorkbenchProxy({stateDir:dir,dryRun:true,allowWrites:false,fetch:upstream})(req('/v1/cli/sessions'))).toBeNull()
 expect((await createWorkbenchProxy({stateDir:dir,dryRun:false,allowWrites:true,fetch:upstream})(req('/v1/cli/sessions','POST')))?.status).toBe(405)
 expect(await createWorkbenchProxy({stateDir:dir,dryRun:false,allowWrites:true,fetch:upstream})(req('/v1/cli/event','POST'))).toBeNull()
 expect(await createWorkbenchProxy({stateDir:dir,dryRun:false,allowWrites:true,fetch:upstream})(req('/v1/cli/permission','POST'))).toBeNull()
 expect(upstream).toHaveBeenCalledTimes(1)
})
it('POST /v1/cli/hooks/install|uninstall(接上终端 agent):live 带 body 走真 daemon;只读预览挡写;mock 交给 shim;GET 与旁路都不放',async()=>{
 const upstream=vi.fn(async(_url:string,_init?:RequestInit)=>Response.json({ok:true,results:[],status:[]}))
 const live=await createWorkbenchProxy({stateDir:dir,dryRun:false,allowWrites:true,fetch:upstream})(req('/v1/cli/hooks/install','POST'))
 expect(live?.status).toBe(200);expect(upstream.mock.calls[0]?.[0]).toBe('http://127.0.0.1:9001/v1/cli/hooks/install');expect(upstream.mock.calls[0]?.[1]?.method).toBe('POST')
 expect((await createWorkbenchProxy({stateDir:dir,dryRun:false,allowWrites:true,fetch:upstream})(req('/v1/cli/hooks/uninstall','POST')))?.status).toBe(200)
 expect((await createWorkbenchProxy({stateDir:dir,dryRun:false,allowWrites:false,fetch:upstream})(req('/v1/cli/hooks/install','POST')))?.status).toBe(403)
 expect(await createWorkbenchProxy({stateDir:dir,dryRun:true,allowWrites:true,fetch:upstream})(req('/v1/cli/hooks/install','POST'))).toBeNull()
 expect((await createWorkbenchProxy({stateDir:dir,dryRun:false,allowWrites:true,fetch:upstream})(req('/v1/cli/hooks/install')))?.status).toBe(405)
 expect((await createWorkbenchProxy({stateDir:dir,dryRun:false,allowWrites:true,fetch:upstream})(req('/v1/cli/hooks/other','POST')))?.status).toBe(405)
 expect(upstream).toHaveBeenCalledTimes(2)
})
it('名单条件读取保留 ETag 与空的 304 响应',async()=>{
 const upstream=vi.fn(async(_url:string,_init?:RequestInit)=>new Response(null,{status:304,headers:{etag:'"one"'}}))
 const proxy=createWorkbenchProxy({stateDir:dir,dryRun:false,allowWrites:false,fetch:upstream})
 const response=await proxy(req('/v1/roster','GET',{'if-none-match':'"one"'}))
 expect(response?.status).toBe(304);expect(response?.headers.get('etag')).toBe('"one"')
 expect(await response!.text()).toBe('')
 expect(new Headers(upstream.mock.calls[0]?.[1]?.headers).get('if-none-match')).toBe('"one"')
})
it('live route list admits newly generated routes but never the rest of what operator can reach',async()=>{
 const upstream=vi.fn(async(_url:string,_init?:RequestInit)=>Response.json({ok:true}))
 const live=new Set(['GET /v1/brand-new'])
 const proxy=createWorkbenchProxy({stateDir:dir,dryRun:false,allowWrites:true,fetch:upstream,liveRoutes:()=>live})
 expect((await proxy(req('/v1/brand-new')))?.status).toBe(200)
 // 签发配对链接、批准请求、主人工作区:不在 devProxy 名单里 ⇒ 不归这个代理管
 for(const [path,method] of [['/v1/settings/link','GET'],['/v1/permissions/resolve','POST'],['/v1/notebook','GET'],['/v1/notebook/write','POST']] as const)expect(await proxy(req(path,method)),path).toBeNull()
 live.add('GET /v1/later');expect((await proxy(req('/v1/later')))?.status).toBe(200)
 expect(upstream).toHaveBeenCalledTimes(2)
})
