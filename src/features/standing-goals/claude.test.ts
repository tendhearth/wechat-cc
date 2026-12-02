import { mkdtempSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi, describe } from 'vitest'
import type { RulesFile } from '../../domain/permission-rules/types'
import { serve, type Server } from '../../lib/runtime/http'
import { preparationEnv } from '../../adapters/git/worktree-preparation'
import { makeGuardRuntime } from '../../daemon/guard/runtime'
import { initialState } from '../../daemon/guard/scheduler'
import { makeClaudeGoalTransport } from './claude'
import { goalClaudeModel, goalExecutorEnabled } from './config'
import { makeGoalFileAccess, MAX_FILE, prepareGoalWorkspace, type GoalFileDecision } from './workspace'
import type { StandingGoalTransport } from './driver'

let area: string
let server: Server | undefined
beforeEach(() => { area = realpathSync(mkdtempSync(join(tmpdir(),'goal-claude-'))) })
afterEach(() => { server?.stop(true); server = undefined; rmSync(area,{recursive:true,force:true}) })

const read = (path: string) => ({tool:'Read',path})
const write = (path: string, content = 'after') => ({tool:'Write',path,content})
const proposed = (operations: unknown[], next = 'review') => Response.json({
  stop_reason:'end_turn',content:[{type:'text',text:JSON.stringify({operations,next,reason:'fixture',nextStep:'review the result'})}],
})
const allow = (tool: string) => ({id:tool,when:{tool},then:'allow' as const})

async function fixture(respond: (n: number) => Response | Promise<Response>, timeoutMs?: number,
  consumeRead?: Parameters<typeof makeGoalFileAccess>[0]['consumeRead']) {
  const root = join(area,'work')
  mkdirSync(join(root,'scope'),{recursive:true})
  const file = join(root,'scope','page.txt'), outside = join(area,'outside.txt')
  writeFileSync(file,'old')
  writeFileSync(outside,'outside')
  writeFileSync(join(root,'other.txt'),'other')
  mkdirSync(join(root,'scope','.git'))
  writeFileSync(join(root,'scope','.git','config'),'git metadata')
  if (process.platform !== 'win32') symlinkSync(outside,join(root,'scope','link.txt'))
  const rules: RulesFile = {version:1,enabled:true,review:'off',rules:['Read','Write','Snapshot','Bash'].map(allow)}
  const audit: GoalFileDecision[] = []
  const allowed = {live:true}
  const decisions = makeGoalFileAccess({root,scope:'scope',provider:'claude',registeredProject:root,requestId:'fixture',
    rules:()=>rules,live:()=>allowed.live,consumeRead,audit:item=>{
      if (item.tool==='Write' && item.phase==='access' && item.decision==='allow') expect(readFileSync(file,'utf8')).toBe('old')
      audit.push(item)
    }})
  const requests: {url: string; method: string; body: Record<string,unknown>}[] = []
  server = serve({hostname:'127.0.0.1',port:0,async fetch(req) {
    requests.push({url:req.url,method:req.method,body:await req.json() as Record<string,unknown>})
    return respond(requests.length)
  }})
  await server.ready
  const endpoint = `http://127.0.0.1:${server.port}/v1/messages`
  const check = vi.fn(async () => true)
  const transport = makeClaudeGoalTransport({endpoint,apiKey:'offline-fixture',model:'claude-fixture',admitted:()=>true,check,timeoutMs})
  const signal = new AbortController()
  const input: Parameters<StandingGoalTransport['run']>[0] = {
    requestId:'fixture',original:'raw request omitted',definition:{title:'fixture',understanding:'review file',conditions:['review'],
      deadline:null,roundsPerDay:1,scope:'scope'},previousReceipt:{outcome:'no_progress',receipt:'previous round'},
    previousCheck:'fixture check failed', readEvidence:()=> 'approved diff', verifyWorkspace:async()=>{}, signal:signal.signal,expires:Infinity,live:()=>allowed.live,tool:decisions.tool,bindRead:decisions.bindRead,commit:decisions.commit,
  }
  return {transport,input,signal,allowed,file,outside,root,requests,audit,rules,check}
}

// 目标执行器在 Windows 不准入(module.ts 的准入条件排除 win32,文件代理依赖 POSIX 目录 fd / nlink 语义并在 Windows 一律拒绝):
// 这组文件代理用例只在 macOS / Linux 跑。
describe.skipIf(process.platform === 'win32')('POSIX 文件代理', () => {
it('sends only scoped input over the guarded Messages endpoint and audits the file operation before writing', async () => {
  const f = await fixture(n=>n===1 ? proposed([read('scope/page.txt')],'read_more') : proposed([write('scope/page.txt')]))
  await expect(f.transport.run(f.input)).resolves.toMatchObject({review:true,receipt:'{"calls":2,"reads":1,"writes":1}'})
  expect(f.requests).toHaveLength(2)
  for (const req of f.requests) {
    expect(req.url).toMatch(/\/v1\/messages$/)
    expect(req.method).toBe('POST')
    expect(req.body).not.toHaveProperty('tools')
    expect(req.body).not.toHaveProperty('mcp_servers')
    expect(req.body).toHaveProperty('output_config.format.type','json_schema')
    expect(JSON.stringify(req.body)).not.toContain(f.root)
    expect(JSON.stringify(req.body)).not.toContain(f.input.original)
  }
  const messages = f.requests[1]!.body.messages as {content: string}[]
  expect(JSON.parse(messages[0]!.content)).toEqual({
    definition:f.input.definition,evidence:'approved diff',previousReceipt:f.input.previousReceipt,previousCheck:'fixture check failed',reads:[{path:'scope/page.txt',content:'old'}],
  })
  expect(f.check).toHaveBeenCalledTimes(2)
  expect(f.check.mock.calls[0]).toEqual([{provider:'claude',model:'claude-fixture',baseUrl:new URL(f.requests[0]!.url).origin,purpose:'turn',exact:true}])
  expect(f.audit).toEqual([
    {tool:'Read',path:'scope/page.txt',phase:'preflight',rules:['Read'],decision:'allow'},
    {tool:'Read',path:'scope/page.txt',phase:'access',rules:['Read'],decision:'allow'},
    {tool:'Write',path:'scope/page.txt',phase:'preflight',rules:['Write'],decision:'allow'},
    {tool:'Write',path:'scope/page.txt',phase:'access',rules:['Write'],decision:'allow'},
  ])
  expect(readFileSync(f.file,'utf8')).toBe('after')
})

const blockedOperations: [string, unknown][] = [
  ['scope escape',write('other.txt')],
  ['traversal',write('../outside.txt')],
  ['Git metadata',write('scope/.git/config')],
  ['oversize write',write('scope/second.txt','x'.repeat(MAX_FILE+1))],
  ['unlisted action',{tool:'Bash'}],
]
if (process.platform !== 'win32') blockedOperations.push(['symlink',write('scope/link.txt')])
it.each(blockedOperations)('denies %s and stops the batch before any approved write',async (_label,op)=>{
  const f = await fixture(()=>proposed([write('scope/page.txt'),op]))
  const second = join(f.root,'scope','second.txt')
  writeFileSync(second,'second')
  await expect(f.transport.run(f.input)).rejects.toMatchObject({outcome:'decision'})
  expect(f.requests).toHaveLength(1)
  expect(f.audit.some(item=>item.decision==='deny')).toBe(true)
  expect(f.audit.some(item=>item.tool==='Write' && item.phase==='access')).toBe(false)
  expect(readFileSync(f.file,'utf8')).toBe('old')
  expect(readFileSync(second,'utf8')).toBe('second')
  expect(readFileSync(f.outside,'utf8')).toBe('outside')
  expect(readFileSync(join(f.root,'scope','.git','config'),'utf8')).toBe('git metadata')
})

it.each([
  ['invalid JSON',()=>Response.json({stop_reason:'end_turn',content:[{type:'text',text:'{'}]})],
  ['invalid proposal',()=>proposed([write('scope/page.txt'),{tool:'Write'}])],
  ['injected native tool use',()=>Response.json({stop_reason:'end_turn',content:[{type:'tool_use',name:'Bash',input:{}}]})],
  ['truncation',()=>Response.json({stop_reason:'max_tokens',content:[{type:'text',text:'{}'}]})],
  ['HTTP error',()=>new Response(null,{status:429})],
])('discards %s for the round without retry or write',async (_label,response)=>{
  const f = await fixture(()=>response())
  await expect(f.transport.run(f.input)).rejects.toMatchObject({outcome:'stopped'})
  expect(f.requests).toHaveLength(1)
  expect(f.audit).toHaveLength(0)
  expect(readFileSync(f.file,'utf8')).toBe('old')
})

it('discards a malformed final proposal after a valid read and never writes', async () => {
  const f = await fixture(n=> n===1 ? proposed([read('scope/page.txt')],'read_more') : proposed([{...write('scope/page.txt'),extra:true}]))
  await expect(f.transport.run(f.input)).rejects.toMatchObject({outcome:'stopped'})
  expect(f.requests).toHaveLength(2)
  expect(f.audit.every(item=>item.tool==='Read')).toBe(true)
  expect(readFileSync(f.file,'utf8')).toBe('old')
})

it('rechecks owner rules before disclosing a read', async () => {
  const f = await fixture(()=>proposed([read('scope/page.txt')],'read_more'))
  f.check.mockImplementationOnce(async()=>true).mockImplementationOnce(async()=>{
    f.rules.rules.unshift({id:'revoked',when:{tool:'Read'},then:'deny'})
    return true
  })
  await expect(f.transport.run(f.input)).rejects.toMatchObject({outcome:'decision'})
  expect(f.requests).toHaveLength(1)
  expect(f.audit.at(-1)).toMatchObject({tool:'Read',rules:['revoked'],decision:'deny'})
})

it('discloses a one-time read once even if Claude requests another file', async () => {
  const consumeRead = vi.fn(() => true)
  const f = await fixture(n=>n===1 ? proposed([read('scope/page.txt')],'read_more')
    : n===2 ? proposed([read('scope/other.txt')],'read_more') : proposed([]),undefined,consumeRead)
  writeFileSync(join(f.root,'scope','other.txt'),'other')
  f.rules.rules = [
    {id:'read-other',when:{tool:'Read',paths:join(f.root,'scope','other.txt')},then:'allow'},
  ]
  await expect(f.transport.run(f.input)).resolves.toMatchObject({receipt:'{"calls":3,"reads":2,"writes":0}'})
  const reads = f.requests.map(({body})=>JSON.parse((body.messages as {content:string}[])[0]!.content).reads)
  expect(reads).toEqual([[],[{path:'scope/page.txt',content:'old'}],[{path:'scope/other.txt',content:'other'}]])
  expect(consumeRead).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({path:'scope/page.txt'}))
})

it.each(['deny','bytes'])('rechecks %s before disclosing a one-time read', async kind => {
  const consumeRead = vi.fn(() => true)
  const f = await fixture(()=>proposed([read('scope/page.txt')],'read_more'),undefined,consumeRead)
  f.rules.rules = []
  f.check.mockImplementationOnce(async()=>true).mockImplementationOnce(async()=>{
    if (kind === 'deny') f.rules.rules.push({id:'revoked',when:{tool:'Read'},then:'deny'})
    else writeFileSync(f.file,'changed')
    return true
  })
  await expect(f.transport.run(f.input)).rejects.toMatchObject({outcome:'decision'})
  expect(f.requests).toHaveLength(1)
  expect(consumeRead).toHaveBeenCalledTimes(1)
})

it('stops on a fresh network denial before sending another request', async () => {
  const f = await fixture(()=>proposed([read('scope/page.txt')],'read_more'))
  f.check.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
  await expect(f.transport.run(f.input)).rejects.toMatchObject({outcome:'stopped'})
  expect(f.requests).toHaveLength(1)
  expect(readFileSync(f.file,'utf8')).toBe('old')
})

it('times out a hung model response without applying its late write', async () => {
  let release!: (response: Response)=>void
  const pending = new Promise<Response>(resolve=>{release=resolve})
  const f = await fixture(()=>pending,300)
  const late = () => release(proposed([write('scope/page.txt')]))
  const fallback = setTimeout(late,800)
  try {
    await expect(f.transport.run(f.input)).rejects.toMatchObject({outcome:'stopped',message:expect.stringContaining('到时')})
    expect(f.requests).toHaveLength(1)
    expect(f.audit).toHaveLength(0)
  } finally { clearTimeout(fallback); late() }
  expect(readFileSync(f.file,'utf8')).toBe('old')
})

it('discards a response after the round loses admission in flight', async () => {
  const f = await fixture(()=>{
    f.allowed.live = false
    return proposed([write('scope/page.txt')])
  })
  await expect(f.transport.run(f.input)).rejects.toMatchObject({outcome:'stopped'})
  expect(f.requests).toHaveLength(1)
  expect(f.audit).toHaveLength(0)
  expect(readFileSync(f.file,'utf8')).toBe('old')
})

it('enforces the round read count and does not ask the model again', async () => {
  const f = await fixture(()=>proposed(Array.from({length:5},(_,i)=>read('scope/'+i+'.txt')),'read_more'))
  await expect(f.transport.run(f.input)).rejects.toMatchObject({outcome:'decision',message:expect.stringContaining('上限')})
  expect(f.requests).toHaveLength(1)
  expect(f.audit).toHaveLength(0)
})

it('never forwards a model redirect', async () => {
  const f = await fixture(()=>new Response(null,{status:307,headers:{location:'/other'}}))
  await expect(f.transport.run(f.input)).rejects.toMatchObject({outcome:'stopped'})
  expect(f.requests).toHaveLength(1)
})

it('requires both switches and admits each executor independently', () => {
  const path = join(area,'standing-goals.json')
  expect(goalExecutorEnabled(area,'claude')).toBe(false)
  writeFileSync(path,'{"enabled":true}')
  expect(goalExecutorEnabled(area,'claude')).toBe(false)
  writeFileSync(path,'{"executors":{"claude":{"enabled":true,"model":"claude-fixture"}}}')
  expect(goalExecutorEnabled(area,'claude')).toBe(false)
  expect(goalClaudeModel(area)).toBeUndefined()
  writeFileSync(path,'{"enabled":true,"executors":{"claude":{"enabled":true,"model":"claude-fixture"}}}')
  expect(goalExecutorEnabled(area,'claude')).toBe(true)
  expect(goalExecutorEnabled(area,'codex')).toBe(false)
  expect(goalClaudeModel(area)).toBe('claude-fixture')
})

it('blocks a credential in an ordinary read before any file bytes reach the endpoint', async () => {
  const f = await fixture(()=>proposed([read('scope/page.txt')],'read_more'))
  const credential = 'sk-' + 'fixtureReadOnly'.repeat(2)
  writeFileSync(f.file,`service setting: ${credential}\n`)
  await expect(f.transport.run(f.input)).rejects.toMatchObject({outcome:'decision',message:expect.stringContaining('API 密钥')})
  expect(f.requests).toHaveLength(1)
  expect(JSON.stringify(f.requests)).not.toContain(credential)
})

it.skipIf(process.platform==='win32').each(['base','current'])('blocks the %s side of a bound Git diff before the first request', async side => {
  const f = await fixture(()=>proposed([],'finish'))
  const repo = join(area,'repo')
  mkdirSync(repo)
  const git = (...args: string[]) => execFileSync('git',['-c','user.name=Fixture','-c','user.email=fixture@example.invalid',...args],{
    cwd:repo,env:preparationEnv(),stdio:'ignore',
  })
  const credential = 'sk-' + 'fixtureGitOnly'.repeat(2)
  const versions = {clean:'hello\n',secret:`service: ${credential}\n`}
  git('init','-q')
  writeFileSync(join(repo,'page.txt'),side === 'base' ? versions.secret : versions.clean)
  git('add','page.txt')
  git('commit','-qm','base')
  const workspace = await prepareGoalWorkspace({stateDir:area,projectPath:repo,matterId:'aabbccdd',previous:null,signal:f.signal.signal})
  writeFileSync(join(workspace.root,'page.txt'),side === 'base' ? versions.clean : versions.secret)
  const files = makeGoalFileAccess({root:workspace.projectRoot,scope:'.',registeredProject:repo,provider:'claude',requestId:'fixture',
    rules:()=>f.rules,live:()=>true})
  const evidence = await workspace.evidence(files.bindSnapshot)
  expect(evidence()).toContain((side === 'base' ? '-' : '+') + 'service:')
  f.input.readEvidence = ()=>evidence(true)
  await expect(f.transport.run(f.input)).rejects.toMatchObject({outcome:'decision',message:expect.stringContaining('API 密钥')})
  expect(f.requests).toHaveLength(0)
})

it('does not disclose a different file installed after read preflight', async () => {
  const f = await fixture(()=>proposed([read('scope/page.txt')],'read_more'))
  const bind = f.input.bindRead
  f.input.bindRead = request => {
    const bound = bind(request)
    renameSync(f.file,f.file+'.bak')
    writeFileSync(f.file,'replacement file')
    return bound
  }
  await expect(f.transport.run(f.input)).rejects.toMatchObject({outcome:'decision'})
  expect(f.requests).toHaveLength(1)
})

it('does not write when the cached guard reading expires while awaiting a response', async () => {
  let checked = Date.now()
  const guard = makeGuardRuntime({
    stateDir:area,log:()=>{},isEnabled:()=>true,findBx:()=>'/fixture/bx',
    lifecycle:()=>({name:'guard',stop:async()=>{},pokeNow:async()=>{throw Error('unexpected probe')},
      current:()=>({...initialState(),source:'bx',safe:true,lastChecked:new Date(checked).toISOString()})}),
  })
  const f = await fixture(()=>{
    checked -= 31_000
    return proposed([write('scope/page.txt')])
  })
  f.check.mockImplementation(async()=>guard.cachedSafe())
  f.input.live = guard.cachedSafe
  await expect(f.transport.run(f.input)).rejects.toMatchObject({outcome:'stopped'})
  expect(f.requests).toHaveLength(1)
  expect(readFileSync(f.file,'utf8')).toBe('old')
})
})
