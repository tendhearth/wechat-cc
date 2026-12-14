import {test,expect} from '@playwright/test'
import {readFile} from 'node:fs/promises'
import {fileURLToPath} from 'node:url'

const source=fileURLToPath(new URL('../src/',import.meta.url))
const origin='http://127.0.0.1:4284'
const fixture=`<!doctype html><html lang="zh"><meta charset="utf-8">
<link rel="stylesheet" href="/tokens.css"><link rel="stylesheet" href="/styles.css"><link rel="stylesheet" href="/styles/workbench.css">
<div id="workbench-root"></div><script type="module">
import {initWorkbenchPage} from '/modules/workbench.js'
const project={id:'fixture-project',name:'样板项目',path:'/fixture',providerId:'claude'}
let goal={id:1,matterId:'abcdef12',original:'交给 CC 一件事',projectId:project.id,source:'wechat',version:1,state:'queued',reason:null,
  remainingToday:2,definition:{title:'整理首页',understanding:'看看首页',conditions:['主人看过'],deadline:null,roundsPerDay:2,scope:'.'}}
let reads=0, timeoutMode='', lostLookup=false
const attempts=[], receipts=new Map()
window.goalFixture={reads:()=>reads,attempts,editExternally(){goal={...goal,version:goal.version+1,definition:{...goal.definition,title:'外部新版'}}},timeout(mode){timeoutMode=mode}}
initWorkbenchPage({pollMs:200,invokeWorkbenchApi:async(method,path,body)=>{
  if(path==='/v1/standing-goals') return {goals:[goal],nextCursor:null}
  if(path.startsWith('/v1/standing-goal?')){
    const id=new URL(path,location.href).searchParams.get('requestId')
    if(id){if(lostLookup){lostLookup=false;throw Error('timeout')}return {goal:receipts.get(id)??null}}
    reads++
    return {goal,receipt:{evidence:JSON.stringify({diff:'+ 首页新文案'})}}
  }
  if(path==='/v1/standing-goal/update'||path==='/v1/standing-goal/control'){
    attempts.push(structuredClone(body))
    if(timeoutMode==='unaccepted'){timeoutMode='';throw Error('timeout')}
    if(body.expectedVersion!==goal.version) throw Error('goal_version_conflict')
    goal={...goal,version:goal.version+1,...(body.patch?{definition:{...goal.definition,...body.patch}}:{state:body.action==='pause'?'paused':'queued'})}
    receipts.set(body.requestId,goal)
    if(timeoutMode==='committed'){timeoutMode='';lostLookup=true;throw Error('timeout')}
    return {goal}
  }
  return {standingGoals:true,tasks:[],projects:[project],providers:[],defaultProvider:'claude',canWechat:false}
}})
</script>`

test.beforeEach(async({page})=>{
  await page.route(origin+'/**',async route=>{
    const path=new URL(route.request().url()).pathname
    if(path==='/'){await route.fulfill({contentType:'text/html',body:fixture});return}
    try{await route.fulfill({body:await readFile(source+path),contentType:/\.m?js$/.test(path)?'text/javascript':path.endsWith('.css')?'text/css':'application/octet-stream'})}
    catch{await route.fulfill({status:404,body:'missing fixture asset'})}
  })
  await page.goto(origin)
})

test('edits and pauses a standing goal in the existing project detail',async({page})=>{
  await expect(page.getByRole('button',{name:/整理首页/})).toBeVisible()
  await page.getByRole('button',{name:/整理首页/}).click()
  await page.getByText('我理解的目标',{exact:true}).click()
  await expect(page.getByText('你的原话　交给 CC 一件事')).toBeVisible()
  await page.getByLabel('CC 的理解').fill('只处理首屏')
  await page.getByRole('button',{name:'保存目标'}).click()
  await expect(page.getByText(/第 2 版/)).toBeVisible()
  await expect(page.getByLabel('CC 的理解')).toHaveValue('只处理首屏')
  await page.getByRole('button',{name:'暂停',exact:true}).click()
  await expect(page.getByRole('status').filter({hasText:'已暂停'})).toBeVisible()
  await page.getByRole('button',{name:'继续',exact:true}).click()
  await expect(page.getByRole('status').filter({hasText:'排队中'})).toBeVisible()
  await page.getByText('看改动',{exact:true}).click()
  await expect(page.getByText('+ 首页新文案',{exact:true})).toBeVisible()
})


type GoalFixture = {
  reads():number
  editExternally():void
  timeout(mode:'committed'|'unaccepted'):void
  attempts: {requestId:string;expectedVersion:number}[]
}
declare global { interface Window {goalFixture:GoalFixture} }

test('polling after a pause preserves the goal draft and exposes an external version conflict',async({page})=>{
  await page.getByRole('button',{name:/整理首页/}).click()
  await page.getByText('我理解的目标',{exact:true}).click()
  await page.getByLabel('完成条件').fill('我先核对手机首页')
  await page.getByLabel('完成条件').blur()
  const before = await page.evaluate(()=>window.goalFixture.reads())
  await page.waitForFunction(n=>window.goalFixture.reads()>n+1,before)
  await expect(page.getByLabel('完成条件')).toHaveValue('我先核对手机首页')
  await page.evaluate(()=>window.goalFixture.editExternally())
  await expect(page.getByRole('status').filter({hasText:'目标已更新到第 2 版'})).toBeVisible()
  await expect(page.getByLabel('完成条件')).toHaveValue('我先核对手机首页')
  await expect(page.getByRole('button',{name:'保存目标'})).toBeDisabled()
  await page.getByRole('button',{name:'保留输入并使用新版'}).click()
  await expect(page.getByLabel('标题')).toHaveValue('外部新版')
  await page.getByRole('button',{name:'保存目标'}).click()
  await expect(page.getByText(/第 3 版/)).toBeVisible()
  await expect(page.getByLabel('完成条件')).toHaveValue('我先核对手机首页')
})

test('a timed-out goal write is reconciled or resent using its original request',async({page})=>{
  await page.getByRole('button',{name:/整理首页/}).click()
  await page.getByText('我理解的目标',{exact:true}).click()
  await page.getByLabel('CC 的理解').fill('只处理首屏')
  await page.evaluate(()=>window.goalFixture.timeout('committed'))
  await page.getByRole('button',{name:'保存目标'}).click()
  await expect(page.getByRole('button',{name:'核对或重试'})).toBeVisible()
  // 回包丢了,页面在核对收据之前还不知道已经写成;核对后才显示第 2 版(CI 11-30:之前断言放在点击前)
  await page.getByRole('button',{name:'核对或重试'}).click()
  await expect(page.getByRole('button',{name:'核对或重试'})).toHaveCount(0)
  await expect(page.getByText(/第 2 版/)).toBeVisible()
  expect(await page.evaluate(()=>window.goalFixture.attempts)).toHaveLength(1)
  await page.getByLabel('CC 的理解').fill('等主人核对标题')
  await page.evaluate(()=>window.goalFixture.timeout('unaccepted'))
  await page.getByRole('button',{name:'保存目标'}).click()
  await page.getByRole('button',{name:'核对或重试'}).click()
  await expect(page.getByText(/第 3 版/)).toBeVisible()
  const attempts=await page.evaluate(()=>window.goalFixture.attempts)
  expect(attempts).toHaveLength(3)
  expect(attempts[2]).toEqual(attempts[1])
  expect(attempts[1]?.expectedVersion).toBe(2)
})
