import {execFileSync} from 'node:child_process'
import {afterEach, expect, it} from 'vitest'
import {mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {removeTempDir} from '../../lib/test-temp'
import type {RulesFile} from '../../domain/permission-rules/types'
import {makeGoalFileAccess, makeGoalTool, prepareGoalWorkspace} from './workspace'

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
  const {authorizeSnapshot} = makeGoalFileAccess({root:workspace.root,scope:'web',registeredProject:repo,provider:'claude',requestId:'round',rules:()=>rules,live:()=>true})
  const read = await workspace.evidence(authorizeSnapshot)
  expect(read()).toContain('+web/revoked.txt')
  rules = {...rules,rules:[{id:'deny',then:'deny',when:{tool:'Read',paths:join(workspace.root,'web/revoked.txt')}},...rules.rules]}
  writeFileSync(join(workspace.root,'web/raced.txt'),'changed during validation\n')
  expect(read()).toContain('+web/visible.txt')
  expect(read()).not.toMatch(/outside|revoked|raced/)
})
