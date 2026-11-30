import {test,expect} from '@playwright/test'
import {readFile} from 'node:fs/promises'
import {fileURLToPath} from 'node:url'

const source=fileURLToPath(new URL('../src/',import.meta.url))
const fixture=`<!doctype html><html lang="zh"><meta charset="utf-8">
<link rel="stylesheet" href="/tokens.css"><link rel="stylesheet" href="/styles.css"><link rel="stylesheet" href="/styles/workbench.css">
<div id="workbench-root"></div><script type="module">
import {initWorkbenchPage} from '/modules/workbench.js'
const project={id:'fixture-project',name:'样板项目',path:'/fixture',providerId:'claude'}
let goal={id:1,matterId:'abcdef12',original:'交给 CC 一件事',projectId:project.id,source:'wechat',version:1,state:'queued',reason:null,
  remainingToday:2,definition:{title:'整理首页',understanding:'看看首页',conditions:['主人看过'],deadline:null,roundsPerDay:2,scope:'.'}}
initWorkbenchPage({pollMs:60000,invokeWorkbenchApi:async(method,path,body)=>{
  if(path==='/v1/standing-goals') return {goals:[goal],nextCursor:null}
  if(path.startsWith('/v1/standing-goal?')) return {goal,receipt:{evidence:JSON.stringify({diff:'+ 首页新文案'})}}
  if(path==='/v1/standing-goal/update'||path==='/v1/standing-goal/control'){
    if(body.expectedVersion!==goal.version) throw Error('goal_version_conflict')
    goal={...goal,version:goal.version+1,...(body.patch?{definition:{...goal.definition,...body.patch}}:{state:body.action==='pause'?'paused':'queued'})}
    return {goal}
  }
  return {standingGoals:true,tasks:[],projects:[project],providers:[],defaultProvider:'claude',canWechat:false}
}})
</script>`

test('edits and pauses a standing goal in the existing project detail',async({page})=>{
  await page.route('http://standing-goals.test/**',async route=>{
    const path=new URL(route.request().url()).pathname
    if(path==='/'){await route.fulfill({contentType:'text/html',body:fixture});return}
    try{await route.fulfill({body:await readFile(source+path),contentType:/\.m?js$/.test(path)?'text/javascript':path.endsWith('.css')?'text/css':'application/octet-stream'})}
    catch{await route.fulfill({status:404,body:'missing fixture asset'})}
  })
  await page.goto('http://standing-goals.test')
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
