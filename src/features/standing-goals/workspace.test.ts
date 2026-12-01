import {execFileSync} from 'node:child_process'
import {afterEach, describe, expect, it, vi} from 'vitest'
import {existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, symlinkSync, writeFileSync} from 'node:fs'
import {performance} from 'node:perf_hooks'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {removeTempDir} from '../../lib/test-temp'
import type {RulesFile} from '../../domain/permission-rules/types'
import {makeGoalFileAccess, makeGoalTool, prepareGoalWorkspace, type GoalFileDecision} from './workspace'

let temp: string | undefined
afterEach(()=>{if(temp)removeTempDir(temp)})
function fixture() {
  temp=realpathSync(mkdtempSync(join(tmpdir(),'goal-tool-')))
  const file=join(temp,'page.txt')
  writeFileSync(file,'old')
  let rules: RulesFile = {version:1,enabled:true,review:'low_risk',rules:[]}
  let live = true
  const tool=makeGoalTool({root:temp,scope:'.',registeredProject:temp,provider:'claude',requestId:'round',rules:()=>rules,live:()=>live})
  return {file,root:temp,tool,stop:()=>{live=false},allow:(...names:string[])=>{rules={...rules,rules:names.map(name=>({id:name,then:'allow',when:{tool:name}}))}}}
}

// 目标执行器在 Windows 不准入(module.ts 的准入条件排除 win32,文件代理依赖 POSIX 目录 fd / nlink 语义并在 Windows 一律拒绝):
// 这组文件代理用例只在 macOS / Linux 跑。
describe.skipIf(process.platform === 'win32')('POSIX 文件代理', () => {
it('requires an enabled owner allow before reading or writing and rechecks before each action',()=>{
  const f=fixture()
  expect(()=>f.tool({tool:'Read',path:'page.txt'})).toThrow('放行规则')
  expect(()=>f.tool({tool:'Write',path:'page.txt',content:'new'})).toThrow('放行规则')
  expect(readFileSync(f.file,'utf8')).toBe('old')
  f.allow('Read','Write')
  expect(f.tool({tool:'Read',path:'page.txt'})).toBe('old')
  f.tool({tool:'Write',path:'page.txt',content:'new'})
  expect(readFileSync(f.file,'utf8')).toBe('new')
  f.stop()
  expect(()=>f.tool({tool:'Write',path:'page.txt',content:'late'})).toThrow('已停')
  expect(readFileSync(f.file,'utf8')).toBe('new')
})

it('rejects shell, checks, network and deletion even with matching allow rules',()=>{
  const f=fixture()
  const forbidden=['Bash','Check','WebFetch','Delete','Push']
  f.allow(...forbidden)
  for(const tool of forbidden) expect(()=>f.tool({tool,path:'page.txt'})).toThrow('前台处理')
  expect(readFileSync(f.file,'utf8')).toBe('old')
})

it.skipIf(process.platform==='win32')('rejects a link before a matching write rule can touch its target',()=>{
  const f=fixture()
  symlinkSync(f.file,join(f.root,'linked.txt'))
  f.allow('Write')
  expect(()=>f.tool({tool:'Write',path:'linked.txt',content:'new'})).toThrow('核对链接')
  expect(readFileSync(f.file,'utf8')).toBe('old')
})

it.skipIf(process.platform==='win32')('revalidates evidence paths and file contents immediately before disclosure',async()=>{
  const root = realpathSync(mkdtempSync(join(tmpdir(),'goal-evidence-')))
  temp = root
  const repo = join(root,'repo')
  const git = (...args:string[]) => execFileSync('git',['-c','user.name=Sandbox','-c','user.email=sandbox@example.invalid',...args],{cwd:repo})
  mkdirSync(join(repo,'web'),{recursive:true})
  for (const path of ['outside.txt','web/visible.txt','web/revoked.txt','web/raced.txt']) writeFileSync(join(repo,path),'old\n')
  git('init','-q'); git('add','.'); git('commit','-qm','base')
  const workspace = await prepareGoalWorkspace({stateDir:root,projectPath:repo,matterId:'aabbccdd',previous:null,signal:new AbortController().signal})
  for (const path of ['outside.txt','web/visible.txt','web/revoked.txt','web/raced.txt']) writeFileSync(join(workspace.root,path),path+'\n')
  let rules: RulesFile = {version:1,enabled:true,review:'low_risk',rules:[
    {id:'read',then:'allow',when:{tool:'Read'}},{id:'snap',then:'allow',when:{tool:'Snapshot'}},
  ]}
  const {bindSnapshot} = makeGoalFileAccess({root:workspace.root,scope:'web',registeredProject:repo,provider:'claude',requestId:'round',rules:()=>rules,live:()=>true})
  const read = await workspace.evidence(bindSnapshot)
  expect(read()).toContain('+web/revoked.txt')
  rules = {...rules,rules:[{id:'deny',then:'deny',when:{tool:'Read',paths:join(workspace.root,'web/revoked.txt')}},...rules.rules]}
  writeFileSync(join(workspace.root,'web/raced.txt'),'changed during validation\n')
  expect(read()).toContain('+web/visible.txt')
  expect(read()).not.toMatch(/outside|revoked|raced/)
})

function batchFixture(onAudit: (decision: GoalFileDecision) => void) {
  const {root,file} = fixture()
  const dir = join(root,'nested')
  mkdirSync(dir)
  const second = join(dir,'second.txt')
  writeFileSync(second,'second')
  const work = makeGoalFileAccess({root,scope:'.',registeredProject:root,provider:'claude',requestId:'fixture',
    rules:()=>({version:1,enabled:true,review:'off',rules:[{id:'write',then:'allow',when:{tool:'Write'}}]}),
    live:()=>true,audit:onAudit})
  const requests = ['page.txt','nested/second.txt'].map(path=>({tool:'Write',path,content:'after'}))
  return {file,root,dir,second,requests,commit:work.commit}
}

const raceKinds = ['parent directory','regular file','same inode bytes']
if (process.platform !== 'win32') raceKinds.push('symlink')
it.each(raceKinds)('stops the full batch when audit changes the %s', kind => {
  const f = batchFixture(event=>{
    if (event.phase !== 'access' || event.path !== 'nested/second.txt' || event.decision !== 'allow') return
    if (kind === 'parent directory') {
      renameSync(f.dir,f.dir+'.old')
      mkdirSync(f.dir)
      writeFileSync(f.second,'second')
    } else if (kind === 'same inode bytes') {
      writeFileSync(f.second,'racing')
    } else {
      renameSync(f.second,f.second+'.old')
      if (kind === 'symlink') symlinkSync(f.file,f.second)
      else writeFileSync(f.second,'second')
    }
  })
  expect(()=>f.commit(f.requests,Infinity,()=>{})).toThrow()
  expect(readFileSync(f.file,'utf8')).toBe('old')
  expect(readFileSync(f.second,'utf8')).toBe(kind === 'symlink' ? 'old' : kind === 'same inode bytes' ? 'racing' : 'second')
  if (kind === 'parent directory') expect(readFileSync(join(f.dir+'.old','second.txt'),'utf8')).toBe('second')
  if (kind === 'symlink' || kind === 'regular file') expect(readFileSync(f.second+'.old','utf8')).toBe('second')
})

it('stops the full batch when the same file is moved into a replacement directory', () => {
  const f = batchFixture(event => {
    if (event.phase !== 'access' || event.path !== 'nested/second.txt' || event.decision !== 'allow') return
    renameSync(f.dir,f.dir+'.old')
    mkdirSync(f.dir)
    renameSync(join(f.dir+'.old','second.txt'),f.second)
  })
  expect(()=>f.commit(f.requests,Infinity,()=>{})).toThrow()
  expect(readFileSync(f.file,'utf8')).toBe('old')
  expect(readFileSync(f.second,'utf8')).toBe('second')
})

it('rejects a second broker writer during the batch audit', () => {
  const attempts: unknown[] = []
  const f = batchFixture(event=>{
    if (event.phase !== 'access' || attempts.length) return
    try { f.commit(f.requests,Infinity,()=>{}); attempts.push(null) }
    catch (error) { attempts.push(error) }
  })
  f.commit(f.requests,Infinity,()=>{})
  expect(attempts).toEqual([expect.objectContaining({message:expect.stringContaining('正在写入')})])
  expect(readFileSync(f.file,'utf8')).toBe('after')
})

it('leaves the first file intact if the second original file is binary', () => {
  const f = batchFixture(()=>{})
  const binary = Buffer.from([0,255,33])
  writeFileSync(f.second,binary)
  expect(()=>f.commit(f.requests,Infinity,()=>{})).toThrow('文本范围')
  expect(readFileSync(f.file,'utf8')).toBe('old')
  expect(readFileSync(f.second)).toEqual(binary)
})

it('checks the absolute deadline after synchronous access audit and before writing', () => {
  // Use a precomputed deadline and advance the clock in audit without giving the event loop a turn.
  const clock = vi.spyOn(performance,'now').mockReturnValue(100)
  const deadline = 120
  const timed = batchFixture(event=>{
    if (event.phase==='access' && event.path==='nested/second.txt') clock.mockReturnValue(deadline)
  })
  try {
    expect(()=>timed.commit(timed.requests,deadline,()=>{})).toThrow('到时')
    expect(readFileSync(timed.file,'utf8')).toBe('old')
    expect(readFileSync(timed.second,'utf8')).toBe('second')
  } finally { clock.mockRestore() }
})

it('uses the actual disk spelling for scope, deny rules and batch identity', () => {
  const {root,file} = fixture()
  const dir = join(root,'Web')
  mkdirSync(dir)
  const page = join(dir,'Page.txt')
  writeFileSync(page,'old')
  const alias = join(root,'web','page.txt')
  const insensitive = existsSync(alias)
  const opts = {root,scope:insensitive?'web':'Web',registeredProject:root,provider:'claude',requestId:'fixture',live:()=>true}
  const rules: RulesFile = {version:1,enabled:true,review:'off',rules:[
    {id:'read',then:'allow',when:{tool:'Read'}},{id:'write',then:'allow',when:{tool:'Write'}},
  ]}
  const audit: GoalFileDecision[] = []
  const broker = makeGoalFileAccess({...opts,rules:()=>rules,audit:event=>audit.push(event)})
  expect(broker.tool({tool:'Read',path:insensitive?'web/page.txt':'Web/Page.txt'})).toBe('old')
  rules.rules.unshift({id:'specific-deny',then:'deny',when:{tool:'Write',paths:page}})
  const request = {tool:'Write',path:insensitive?'web/page.txt':'Web/Page.txt',content:'after'}
  expect(()=>broker.commit([request],Infinity,()=>{})).toThrow('规则拦下')
  expect(audit.at(-1)).toMatchObject({decision:'deny',rules:['specific-deny']})
  rules.rules.shift()
  expect(()=>broker.commit([request,{...request,path:'Web/Page.txt'}],Infinity,()=>{})).toThrow()
  expect(readFileSync(page,'utf8')).toBe('old')
  expect(readFileSync(file,'utf8')).toBe('old')
})

it('single-read approval cannot bypass a deny, become a write, or satisfy a file check', () => {
  const f = fixture()
  let explicitDeny = false
  let consumed = 0
  const rules = (): RulesFile => ({version:1,enabled:true,review:'low_risk',rules:explicitDeny
    ? [{id:'read-denied',then:'deny',when:{tool:'Read'}}] : []})
  const access = makeGoalFileAccess({
    root:f.root, scope:'.', registeredProject:f.root, provider:'claude', requestId:'next-round',
    live:() => true, rules, consumeRead:() => ++consumed === 1,
  })
  expect(() => access.verify({tool:'Read',path:'page.txt'})).toThrow('放行规则')
  expect(() => access.tool({tool:'Write',path:'page.txt',content:'new'})).toThrow('放行规则')
  explicitDeny = true
  expect(() => access.tool({tool:'Read',path:'page.txt'})).toThrow('规则拦下')
  expect(consumed).toBe(0)
  explicitDeny = false
  expect(access.tool({tool:'Read',path:'page.txt'})).toBe('old')
  expect(() => access.tool({tool:'Read',path:'page.txt'})).toThrow('可以只读一次')
  expect(readFileSync(f.file,'utf8')).toBe('old')
})

})
