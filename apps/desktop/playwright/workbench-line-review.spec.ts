import {test,expect} from '@playwright/test'
import {readFile} from 'node:fs/promises'
import {fileURLToPath} from 'node:url'

// 按块撤回 + 打回记经验(2026-10-21,切片 3;行评论 2026-12-25 已删):生产模块 + 合成 API,不连 daemon。
// 「撤回这一块」点两下 ⇒ 小签「已撤回」+「恢复这一块」。
// 打回表单勾「同时记成这个项目的经验」⇒ 带 asLesson 发回,收起后说「已记成」。
const source=fileURLToPath(new URL('../src/',import.meta.url))
const fixture=`<!doctype html><html lang="zh"><head><meta charset="utf-8"><link rel="stylesheet" href="/tokens.css"><link rel="stylesheet" href="/styles.css"><link rel="stylesheet" href="/styles/workbench.css"></head><body><div id="workbench-root"></div><script type="module">
import {initWorkbenchPage} from '/modules/workbench.js'
const H0='1'.repeat(64),H1='2'.repeat(64)
const busy=new URLSearchParams(location.search).has('busy')
let reverted=false
const hunks=()=>[
  {index:0,sha256:H0,header:'@@ -1,3 +1,3 @@',oldStart:1,oldCount:3,newStart:1,newCount:3,rows:4},
  {index:1,sha256:H1,header:'@@ -10 +10 @@',oldStart:10,oldCount:1,newStart:10,newCount:1,rows:2,...(reverted?{reverted:{at:5}}:{})},
]
const reviews=()=>[{artifactId:'11111111',sha256:'a'.repeat(64),name:'本轮文件对比.json',createdAt:1,status:'complete',headBefore:null,headAfter:null,preexistingPaths:[],notes:[],
  files:[{path:'src/app.ts',preexisting:false,kind:'modified',diff:'@@ -1,3 +1,3 @@\\n a\\n-b\\n+c\\n d\\n@@ -10 +10 @@\\n-x\\n+y',hunks:hunks()}]}]
const task=()=>({id:'aaaa1111',title:'整理首页',path:'/work/site',workspaceKind:'project',providerId:'codex',status:'completed',createdAt:1,updatedAt:1,error:null})
const calls=[]
const invokeWorkbenchApi=async(method,path,body)=>{
  // Background attention/read receipts are separate from the user mutations asserted below.
  if(method==='GET' && path==='/v1/workbench/attention')return{tasks:[]}
  if(method==='POST' && path==='/v1/matter/seen'){
    if(body.id!=='aaaa1111')throw new Error('Unexpected seen task')
    return{ok:true}
  }
  calls.push({method,path,body})
  if(path==='/v1/workbench/review-hunk'){
    if(busy)throw new Error('HTTP 409: {"error":"workbench_busy"}')
    reverted=body.action==='revert';return{hunk:{path:body.path,hunk:body.hunk,state:reverted?'reverted':'restored'}}
  }
  if(path==='/v1/matter/review-return')return{task:task(),...(body.asLesson?{lesson:{ok:true}}:{})}
  if(path.startsWith('/v1/workbench/task?'))return path.includes('since=')?new Promise(()=>{}):{task:task(),version:1,events:[],artifacts:[],permissions:[]}
  if(path.startsWith('/v1/matter/changes?'))return{reviews:reviews()}
  if(path.startsWith('/v1/matters?'))return{matters:[]}
  return{tasks:[task()],providers:[{id:'codex',displayName:'Codex'}],defaultProvider:'codex',canWechat:false,projects:[{id:'p-0123456789abcdef0123',name:'个人网站',path:'/work/site',providerId:'codex'}]}
}
const controller=initWorkbenchPage({invokeWorkbenchApi,pollMs:60000})
window.qa={controller,calls}
</script></body></html>`

const serve=async(page:import('@playwright/test').Page)=>{
 await page.route('http://localhost:4199/**',async route=>{
  const path=new URL(route.request().url()).pathname
  if(path==='/'){await route.fulfill({contentType:'text/html',body:fixture});return}
  try{const body=await readFile(source+path);await route.fulfill({body,contentType:/\.m?js$/.test(path)?'text/javascript':path.endsWith('.css')?'text/css':'application/octet-stream'})}
  catch{await route.fulfill({status:404,body:'missing fixture asset'})}
 })
}
const posts=(page:import('@playwright/test').Page)=>page.evaluate(()=>(window as any).qa.calls.filter((c:any)=>c.method==='POST').map((c:any)=>[c.path,c.body]))
const openFile=async(page:import('@playwright/test').Page)=>{
 await page.evaluate(()=>(window as any).qa.controller.selectTask('aaaa1111'))
 const panel=page.locator('#wb-review')
 await panel.locator('summary').first().click()
 await panel.locator('.wb-review-file > summary').click()
 await expect(panel.locator('.wb-review-hunk')).toHaveCount(2)
 return panel
}

test('revert a hunk: two clicks, then the badge and a restore button',async({page})=>{
 await serve(page)
 await page.goto('http://localhost:4199')
 const panel=await openFile(page)
 const revert=panel.locator('[data-action="review-hunk"][data-hunk="1"]')
 await expect(revert).toHaveText('撤回这一块')
 await revert.click()
 await expect(revert).toHaveText('再点一次：撤回这一块')
 await revert.click()
 await expect(panel.locator('[data-review-hunk="1"] [data-mark="reverted"]')).toHaveText('已撤回')
 await expect(panel.locator('[data-action="review-hunk"][data-hunk="1"]')).toHaveText('恢复这一块')
 expect((await posts(page)).at(-1)).toEqual(['/v1/workbench/review-hunk',{id:'aaaa1111',artifactId:'11111111',path:'src/app.ts',hunk:1,hunkSha256:'2'.repeat(64),action:'revert'}])
})

test('a busy folder refuses the hunk revert in plain words',async({page})=>{
 await serve(page)
 await page.goto('http://localhost:4199/?busy=1')
 const panel=await openFile(page)
 const revert=panel.locator('[data-action="review-hunk"][data-hunk="0"]')
 await revert.click();await revert.click()
 await expect(page.locator('.wb-error')).toContainText('这个文件夹还有会话或检查在跑，等它停下再撤回。')
 await expect(panel.locator('[data-mark="reverted"]')).toHaveCount(0)
})

test('return form: also record the comment as a project lesson',async({page})=>{
 await serve(page)
 await page.goto('http://localhost:4199')
 const panel=await openFile(page)
 await panel.locator('[data-action="review-return"]').click()
 const form=panel.locator('.wb-review-return-form')
 const lesson=form.getByLabel('同时记成这个项目的经验')
 await expect(lesson).not.toBeChecked()
 await form.locator('textarea[name="comment"]').fill('改完跑 bun run test')
 await lesson.check()
 await form.locator('button[type="submit"]').click()
 await expect(panel.locator('[data-review-return-result]')).toHaveText('已发回。已记成这个项目的经验。')
 await expect(panel.locator('.wb-review-return-form')).toHaveCount(0)
 expect((await posts(page)).filter(([path]:[string])=>path==='/v1/matter/review-return')).toEqual([
  ['/v1/matter/review-return',{id:'aaaa1111',artifactId:'11111111',paths:['src/app.ts'],comment:'改完跑 bun run test',asLesson:true}],
 ])
})
