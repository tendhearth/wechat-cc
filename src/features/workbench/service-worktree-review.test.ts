import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import {randomUUID} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {mkdirSync,mkdtempSync,realpathSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {openDb,type Db} from '../../lib/db'
import {removeTempDir} from '../../lib/test-temp'
import {createProviderRegistry} from '../../app/provider-registry'
import {makeMatterStore} from '../../adapters/store/matters-store'
import {makeWorkbenchStore} from '../../adapters/store/workbench/store'
import {makeWorkbenchService,type WorkbenchService} from './service'
import {MANAGED_NATIVE_CAPABILITIES} from '../../domain/workbench/executor-capabilities'
import {CHECKPOINT_RETAIN_MS} from './service/checkpoint-retention'
import type {EntryInput} from '../../adapters/workbench/task-entry'
import {saveArtifactSnapshot} from '../../adapters/workbench/artifacts'
import {GIT_REVIEW_MIME,serializeGitReview} from './git-review'

/**
 * 独立工作区里的轮(真临时仓库 + linked worktree),假执行者每轮按脚本改文件:checkpoint ref 的去留、打回记经验。
 * 任务目录是仓库里的子目录 pkg/(monorepo 那种),checkpoint 打的是整个工作区根。
 */
const TEST_TIMEOUT_MS=60_000
vi.setConfig({testTimeout:TEST_TIMEOUT_MS})
let area:string,stateDir:string,repo:string,project:string,db:Db,store:ReturnType<typeof makeWorkbenchStore>,service:WorkbenchService
let turns:Array<(path:string)=>void>,requests:string[]
const context={ownerKey:'owner',surface:'desktop' as const}
const g=(cwd:string,...a:string[])=>execFileSync('git',['-c','core.autocrlf=false',...a],{cwd,stdio:'pipe'}).toString().trim()
const registry=()=>{
  const r=createProviderRegistry()
  r.register('claude',{async spawn(){return{async *dispatch(request:string){requests.push(request);const turn=turns.shift();turn?.(current);yield{kind:'text' as const,text:'完成'};yield{kind:'result' as const,sessionId:'native',numTurns:1,durationMs:1}},async close(){}}}},{displayName:'claude',canResume:()=>true,workbench:MANAGED_NATIVE_CAPABILITIES})
  return r
}
let current=''
const make=(extra:Partial<Parameters<typeof makeWorkbenchService>[0]>={})=>makeWorkbenchService({store,registry:registry(),stateDir,managedWorkspaceRoot:join(area,'Tasks'),ownerChatId:()=>'owner',defaultProvider:'claude',registeredProjects:()=>[{alias:'project',path:project}],matters:makeMatterStore(db),mintSessionToken:()=>'t',checkpointDeadlineMs:120_000,reviewDeadlineMs:120_000,...extra})
beforeEach(()=>{
  area=realpathSync(mkdtempSync(join(tmpdir(),'cc-wt-review-service-')));stateDir=join(area,'state');repo=join(area,'repo');project=join(repo,'pkg')
  mkdirSync(stateDir);mkdirSync(project,{recursive:true})
  g(repo,'init','-q','-b','main');g(repo,'config','user.email','t@t');g(repo,'config','user.name','t')
  writeFileSync(join(repo,'root.txt'),'root\n');writeFileSync(join(project,'a.txt'),'base\n');writeFileSync(join(repo,'.gitignore'),'dist/\n');g(repo,'add','-A');g(repo,'commit','-q','-m','init')
  db=openDb({path:join(stateDir,'state.db')});store=makeWorkbenchStore(db)
  turns=[];requests=[]
  service=make()
})
afterEach(async({task})=>{
  // shutdown 会取消还在收尾的 run;先留下现场,才能区分慢快照和终态写入失败。
  if(task.result?.state==='fail'){
    try {
      console.error('worktree review fixture before shutdown',JSON.stringify({requests:requests.length,tasks:store.list().map(t=>({id:t.id,status:t.status,error:t.error,runId:service.detail(t.id).runId??null,reviews:store.artifacts(t.id).filter(a=>a.mime===GIT_REVIEW_MIME).length}))}))
    } catch(error){console.error('worktree review fixture diagnostics failed',error)}
  }
  await service?.shutdown();db.close();removeTempDir(area)
})

// 这里等的是真 Git 基线 + 执行 + 轮末快照,不是执行者的即时答复。单条 Git 延迟 22s 时,
// 旧 20s poll 会在仍有 runId / 只有一份审阅时误红,随后正常 completed / 两份审阅。
// 共用整条测试原有的 60s 预算(外层仍会掐住挂死),不再给每轮另设更短的墙钟期限。
const settle=(id:string,status='completed')=>expect.poll(()=>store.get(id).status,{timeout:TEST_TIMEOUT_MS}).toBe(status)
async function start(first:(path:string)=>void){
  turns.push(p=>first(p))
  const id=(await service.createEntry({requestId:randomUUID(),text:'改一下',target:{kind:'project',projectId:service.projects()[0]!.id,isolation:'worktree'}} as EntryInput,context)).receipt.taskId
  current=service.detail(id).task.path
  await settle(id)
  return id
}
const rounds=(id:string)=>[...service.reviewList(id)].reverse()

describe('ref 的去留', () => {
  it('pruneRefs: archived for 30 days, or the cc/ branch gone ⇒ refs cleared; otherwise kept', async () => {
    const a=await start(p=>writeFileSync(join(p,'a.txt'),'a\n'))
    const b=await start(p=>writeFileSync(join(p,'a.txt'),'b\n'))
    const refs=(id:string)=>g(repo,'for-each-ref','--format=%(refname)',`refs/tendhearth/checkpoints/${id}/`).split('\n').filter(Boolean).length
    expect(refs(a)).toBeGreaterThan(0);expect(refs(b)).toBeGreaterThan(0)
    expect(await service.pruneCheckpointRefs()).toBe(0)
    service.setArchived(a,true)
    db.query('UPDATE workbench_tasks SET archived_at=? WHERE id=?').run(Date.now()-CHECKPOINT_RETAIN_MS-1000,a)
    const wtB=store.worktrees.get(b)!
    g(repo,'worktree','remove','--force',wtB.root);g(repo,'branch','-D',wtB.branch)
    expect(await service.pruneCheckpointRefs()).toBeGreaterThan(0)
    expect(refs(a)).toBe(0);expect(refs(b)).toBe(0)
  })
})

describe('打回时同时记成经验:记到哪个项目', () => {
  it('独立工作区 ⇒ 记到源项目(不是工作区路径);随手交办 ⇒ no_project,打回照常发出', async () => {
    const added:Array<[string,string]>=[]
    await service.shutdown()
    service=make({addLesson:(p,t)=>{added.push([p,t]);return {ok:true}}})
    const id=await start(p=>writeFileSync(join(p,'a.txt'),'r1\n'))
    expect(service.detail(id).task.path).not.toBe(project)
    const [r1]=rounds(id)
    const view=await service.returnReviewFiles(id,{artifactId:r1!.artifactId,paths:[r1!.files[0]!.path],comment:'改完跑 bun run test',asLesson:true})
    expect(view.lesson).toEqual({ok:true})
    expect(added).toEqual([[project,'改完跑 bun run test']])
    await settle(id)
    const managed=(await service.createEntry({requestId:randomUUID(),text:'整理一下',target:{kind:'managed'}} as EntryInput,context)).receipt.taskId
    await settle(managed)
    saveArtifactSnapshot(store,managed,{name:'代码变更-m.json',mime:GIT_REVIEW_MIME,bytes:serializeGitReview({version:1,scope:'working-tree-before-after',startedAt:1,finishedAt:2,headBefore:null,headAfter:null,status:'complete',preexistingPaths:[],notes:[],files:[{path:'x.md',preexisting:false,kind:'modified',beforeSha256:'a'.repeat(64),afterSha256:'b'.repeat(64),diff:'@@ -1 +1 @@\n-a\n+b'}]})},stateDir)
    const aid=store.artifacts(managed).find(a=>a.name==='代码变更-m.json')!.id
    turns.push(()=>{})
    const m=await service.returnReviewFiles(managed,{artifactId:aid,paths:['x.md'],comment:'再改',asLesson:true})
    expect(m.lesson).toEqual({ok:false,error:'no_project'})
    expect(added).toHaveLength(1)
    expect(service.detail(managed).events.some(e=>e.kind==='user'&&e.text.includes('再改'))).toBe(true)
    await settle(managed)
  })
})
