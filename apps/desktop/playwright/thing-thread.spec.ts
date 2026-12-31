import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Page } from '@playwright/test'
import type { PermissionDisplay } from '../../../packages/protocol/src/permission-display'
import { test, expect } from './fixtures'
import { placeAnswerSurface, placeItem, placeSession, placeRow, rosterItem, routePlaces, routeRoster, terminalPlace } from './roster-fixture'

test.use({viewport:{width:1280,height:820}})
const now = Date.now()
const step = (id:string,kind:'you'|'said'|'step',text:string,extra:Record<string,unknown>={}) => ({id,kind,text,at:now,...extra})
const roster = (id:string,group='back',updatedAt=now) => rosterItem(id,id,{
  id,key:'terminal:'+id,kind:'terminal',group,status:group==='waiting'?'waiting':group==='working'?'working':'replied',
  terminal:{sessionId:id,code:id},waiting:undefined,updatedAt,
})
const session = (id:string,extra:Record<string,unknown>={}) => ({
  session_id:id,source:'codex',displayName:'Codex',status:'idle',pending:null,stale:false,project:id==='solo'?'花园终端':'工作区',...extra,
})
const thread = (page:Page) => page.locator('#thing-thread')
const terminal = (page:Page) => thread(page).locator('.thing-terminal:visible')
const select = (page:Page,name:string) => placeRow(page,name).locator('.place-row').click()
const home = (page:Page) => page.locator('#topbar-cc')
const solo = placeItem('花园',{sessionIds:['solo'],updatedAt:now,sessions:[placeSession('solo','replied',now)]})
const approval = {actionable:true,tool:'Read',summary:'读备份目录？',hash:'a1234'}
type Pending = typeof approval & {display?:PermissionDisplay,cwd?:string}
const backupPlace = (pending:Pending) => terminalPlace('备份','ask',pending.summary,{
  updatedAt:now,sessionIds:['ask','new','run'],
  sessions:[placeSession('ask','waiting',now+1000),placeSession('run','working',now+2000),placeSession('new','replied',now+3000)],
  waiting:{kind:'terminal',itemKey:'terminal:ask',sessionId:'ask',requestId:pending.hash,summary:pending.summary,display:pending.display,cwd:pending.cwd,
    count:1,ccOpinion:'可以读备份目录。',questionReason:'需要访问另一个目录。'},
})
const three = backupPlace(approval)
const entries = [
  step('you','you','把这周的记录整理一下'),
  step('reply','said','这是短摘要',{full:'这是 **完整原话**，包含记录。'}),
  step('one','step','读 records.md',{detail:'这里是工具输出',verb:'read',target:'records.md'}),
  step('two','step','核对目录',{error:true}),
]

async function mockTerminal(page:Page,{withThree=false,waiting=true,long=false,older=false,pending=approval}:
  {withThree?:boolean,waiting?:boolean,long?:boolean,older?:boolean,pending?:Pending}={}) {
  const currentThree = (approved: boolean) => {
    if (waiting && !approved) return backupPlace(pending)
    const run = placeSession('run','working',now+2000)
    const fresh = placeSession('new','replied',now+3000)
    const ask = placeSession('ask',approved?'working':'replied',now+1000)
    return {...three,waiting:null,sessions:approved?[run,ask,fresh]:[run,fresh,ask]}
  }
  const model = {activities:long ? [...Array.from({length:30},(_,index)=>step('fill'+index,'said',`读到第 ${index} 条记录`)),...entries] : [...entries],
    reads:0,approved:false}
  await routePlaces(page,()=>[solo,...(withThree?[currentThree(model.approved)]:[])])
  await routeRoster(page,[roster('solo'),...(withThree?[roster('new','back',now+3000),roster('run','working',now+2000),roster('ask',waiting?'waiting':'back',now+1000)]:[])])
  await page.route('**/v1/cli/sessions**',route=>{
    const all = [session('solo'),session('new'),session('run',{status:'running',live_window:false}),
      session('ask',{status:model.approved?'running':waiting?'waiting':'idle',pending:model.approved||!waiting?null:pending})]
    const wanted = new URL(route.request().url()).searchParams.get('session_id')
    return route.fulfill({json:{ok:true,sessions:wanted?all.filter(item=>item.session_id===wanted):all}})
  })
  await page.route('**/v1/cli/activity**',route=>{
    const query = new URL(route.request().url()).searchParams
    expect(query.get('full')).toBe('1')
    expect(query.get('limit')).toBe('40')
    const id = query.get('session_id')
    if (query.has('before')) {
      expect(query.get('before')).toBe('older')
      return route.fulfill({json:{ok:true,items:[step('older','step','昨天找到的记录',{at:now-86400000})],earlier:null}})
    }
    model.reads++
    return route.fulfill({json:{ok:true,items:id==='solo'?model.activities:[step('reply','said',`${id} 的原话`)],
      earlier:id==='solo'&&older?'older':null}})
  })
  return model
}

test.beforeEach(async ({shim})=>{ await shim.invoke('demo.seed',{daemonAlive:true}) })

test('一次会话直接读原话；重复点击不取消，回 CC 草稿还在；收栏后阅读栏居中',async({page,shimUrl})=>{
  await mockTerminal(page)
  await page.goto(shimUrl)
  await page.locator('#converse-input').fill('CC 的未发送草稿')
  await select(page,'花园')
  await expect(thread(page)).toBeVisible()
  await expect(terminal(page)).toContainText('把这周的记录整理一下')
  await expect(terminal(page).locator('strong')).toHaveText('完整原话')
  const line = terminal(page)
  await expect(line.getByText('做了 2 步')).toBeVisible()
  await expect(line.locator('.desk-speaker:visible')).toHaveCount(0)
  await expect(line.locator('.converse-msg-user .converse-bubble')).toHaveCSS('border-radius', '18px 18px 6px')
  await expect(line.locator('.converse-msg-cc .converse-bubble')).toHaveCSS('line-height', '26.25px')
  // 时间和复制平时不显,指着才出来,不挤动正文
  const said = line.locator('.converse-msg-cc').last(), foot = said.locator('.message-foot')
  await expect(foot).toHaveCSS('opacity', '0')
  const height = await line.locator('.thing-scroll').evaluate(el => el.scrollHeight)
  await said.hover()
  await expect(foot).toHaveCSS('opacity', '1')
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
  await foot.getByRole('button', { name: '复制', exact: true }).click()
  await expect(foot.getByRole('button')).toHaveText('已复制')
  expect(await line.locator('.thing-scroll').evaluate(el => el.scrollHeight)).toBe(height)
  expect(await page.evaluate(() => document.activeElement?.closest('.thing-scroll'))).toBeNull()
  if (process.env.WECHAT_CC_DESIGN_SHOTS) await page.screenshot({ path: join(process.env.WECHAT_CC_DESIGN_SHOTS, 'session-message-hover.png') })
  await expect(line.locator('.thing-compose')).toHaveCSS('border-radius', '20px')
  await expect(line.getByRole('button', {name:'发送', exact:true})).toHaveCSS('background-color', 'rgb(243, 238, 230)')
  await expect(thread(page).locator('.thing-sessions')).toBeHidden()
  await expect(thread(page).locator('.thing-agent')).toHaveText('Codex')
  await expect(thread(page).locator('.thing-state')).toHaveText('停着')
  await expect(page.getByRole('button',{name:'回到全部',exact:true})).toHaveCount(0)
  await expect(terminal(page).locator('.converse-recipient')).toHaveText('对 Codex 说')
  await expect(terminal(page).locator('textarea')).toHaveAttribute('placeholder','接着说…')
  await select(page,'花园')
  await expect(thread(page)).toBeVisible()
  await page.locator('#desk-rail-toggle').click()
  await expect.poll(async()=>{
    const box = (await terminal(page).locator('.thing-scroll').boundingBox())!
    return Math.abs(box.x+box.width/2-640)
  }).toBeLessThanOrEqual(2)
  await page.locator('#desk-rail-toggle').click()
  await expect(placeRow(page,'花园')).toHaveCSS('background-color','rgb(253, 251, 247)')
  await expect(placeRow(page,'花园')).not.toHaveCSS('box-shadow','none')
  await home(page).click()
  await expect(home(page)).toHaveCSS('background-color','rgba(42, 38, 34, 0.04)')
  await page.locator('#converse-input').hover()
  await expect(home(page)).toHaveCSS('background-color','rgba(0, 0, 0, 0)')
  await expect(page.locator('#converse-input')).toHaveValue('CC 的未发送草稿')
})

test('会话里的新交办先看材料、可改执行者，取消后原话仍发给当前会话', async ({page, shimUrl}) => {
  await mockTerminal(page)
  const posts: unknown[] = []
  await page.route('**/v1/workbench/entry-options', route => route.fulfill({json: {
    status:'ready', defaultProviderId:'codex', projects:[],
    providers:[['codex','Codex'],['agy','Agy']].map(([id,displayName])=>({id,displayName,available:true,
      capabilities:{features:{executionSettings:false,modelCatalog:false}}})),
  }}))
  await page.route('**/v1/matter/create', route => {
    posts.push(route.request().postDataJSON())
    return route.fulfill({status:400,json:{error:'invalid_text'}})
  })
  await page.route('**/v1/cli/session-say', route => {
    posts.push(route.request().postDataJSON())
    return route.fulfill({json:{ok:true,accepted:true}})
  })
  await page.goto(shimUrl)
  await select(page,'花园')
  const line = terminal(page)
  const reply = line.locator('textarea')
  await reply.fill('这句话留在原会话')
  const handoff = line.getByRole('button',{name:'新交办…'})
  await handoff.click()
  const dialog = page.getByRole('dialog',{name:'新交办',exact:true})
  const material = dialog.getByRole('textbox',{name:'要求与会话摘录'})
  await expect(material).toHaveValue(/我：把这周的记录整理一下[\s\S]*Codex：这是 \*\*完整原话\*\*/)
  await expect(material).not.toHaveValue(/这里是工具输出|这句话留在原会话/)
  await dialog.locator('[name=project]').selectOption('managed')
  await dialog.getByRole('combobox',{name:'执行者',exact:true}).selectOption('agy')
  await expect(dialog.getByRole('button',{name:'交给 Agy 接着做'})).toBeEnabled()
  await material.fill('只带上这一条')
  await dialog.getByRole('button',{name:'取消',exact:true}).click()
  await expect(dialog).toHaveCount(0)
  expect(posts).toEqual([])
  await expect(handoff).toBeFocused()
  await expect(reply).toHaveValue('这句话留在原会话')
  await line.getByRole('button',{name:'发送',exact:true}).click()
  await expect.poll(()=>posts).toEqual([{session_id:'solo',text:'这句话留在原会话'}])
})

test('三次会话优先等你定，换会话以及回到原处都可后退；运行中没有窗口时可打草稿',async({page,shimUrl})=>{
  await mockTerminal(page,{withThree:true})
  await page.goto(shimUrl)
  await select(page,'花园')
  await select(page,'备份')
  const tabs = thread(page).locator('[data-thread-session]')
  await expect(tabs).toHaveCount(3)
  await expect(tabs.first()).toHaveAttribute('aria-pressed','true')
  await expect(tabs.first()).toHaveCSS('border-bottom-color','rgb(42, 38, 34)')
  await expect(tabs.first()).toHaveCSS('background-color','rgba(0, 0, 0, 0)')
  await expect(tabs.first().locator('.th-agents')).toHaveCSS('--th-agent-size','14px')
  const heading = thread(page).locator('.thing-heading')
  await expect(heading).toHaveCSS('height','52px')
  await expect(heading.locator('.thing-agent')).toHaveText('Codex')
  await expect(heading.locator('.thing-status')).not.toContainText('·')
  const state = heading.locator('.thing-state')
  await expect(state).toHaveText('等你定')
  await expect(state).toHaveAttribute('data-tone','waiting')
  await expect(terminal(page)).toContainText('ask 的原话')
  const card = terminal(page).locator('.desk-waiting-card')
  await expect(card).toHaveCSS('border-radius', '14px')
  await expect(card.locator('.desk-waiting-opinion')).toHaveCSS('font-family', /TH Pen Hand/)
  await expect(card.locator('.desk-waiting-reason')).toHaveCSS('font-size', '13px')
  await tabs.nth(1).click()
  await expect(terminal(page)).toContainText('run 的原话')
  await expect(state).toHaveText('正在做')
  await expect(state).toHaveAttribute('data-tone','working')
  const input=terminal(page).locator('textarea')
  await expect(input).toBeEditable()
  await expect(input).toHaveAttribute('placeholder',/先写草稿/)
  await expect(terminal(page).getByRole('button',{name:'发送',exact:true})).toBeDisabled()
  const back=page.locator('#desk-back')
  await back.click()
  await expect(terminal(page)).toContainText('ask 的原话')
  await back.click()
  await expect(thread(page).getByRole('heading',{name:'花园'})).toBeVisible()
})

test('忙碌时的草稿按会话保存，重载和空闲不会代发，并保留输入法确认',async({page,shimUrl})=>{
  await mockTerminal(page,{withThree:true})
  let idle=false
  const posted:unknown[]=[]
  await page.route('**/v1/cli/sessions**',route=>{
    const id=new URL(route.request().url()).searchParams.get('session_id')??'run'
    return route.fulfill({json:{sessions:[session(id,{status:id==='run'&&!idle?'running':'idle'})]}})
  })
  await page.route('**/v1/cli/session-say',route=>{
    posted.push(route.request().postDataJSON())
    return route.fulfill({json:{ok:true,accepted:true}})
  })
  const openRun=async()=>{
    await select(page,'备份')
    await thread(page).locator('[data-thread-session="terminal:run"]').click()
  }
  await page.goto(shimUrl)
  await openRun()
  const pane=terminal(page),input=pane.locator('textarea')
  const send=pane.getByRole('button',{name:'发送',exact:true})
  const draft='回头核对版本号'
  await input.fill(draft)
  await expect(pane.locator('[data-draft-hint]')).toBeVisible()
  await expect(send).toBeDisabled()
  await input.press('Enter')
  expect(posted).toEqual([])
  await input.fill(draft)
  await thread(page).locator('[data-thread-session="terminal:new"]').click()
  await expect(input).toHaveValue('')
  await input.fill('另一个会话的草稿')
  await page.reload()
  await openRun()
  await expect(input).toHaveValue(draft)
  await expect(send).toBeDisabled()
  await input.focus()
  idle=true
  await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')))
  await expect(send).toBeEnabled()
  await expect(pane.locator('[data-draft-hint]')).toBeHidden()
  await expect(input).toBeFocused()
  await input.dispatchEvent('compositionstart')
  await input.press('Enter')
  await input.dispatchEvent('compositionend')
  expect(posted).toEqual([])
  await input.fill(draft)
  await send.click()
  await expect.poll(()=>posted).toEqual([{session_id:'run',text:draft}])
  await thread(page).locator('[data-thread-session="terminal:new"]').click()
  await expect(input).toHaveValue('另一个会话的草稿')
})

for(const action of ['放回草稿','已送达'])test(`发送途中重载，待确认的原话可手动${action}`,async({page,shimUrl})=>{
  await mockTerminal(page)
  const posted:unknown[]=[]
  let release!:()=>void
  const delivery=new Promise<void>(resolve=>{release=resolve})
  await page.route('**/v1/cli/session-say',async route=>{
    posted.push(route.request().postDataJSON())
    await delivery
    // The old page may already have cancelled this request.
    await route.fulfill({json:{ok:true}}).catch(()=>{})
  })
  try{
    await page.goto(shimUrl)
    await select(page,'花园')
    const pane=terminal(page),input=pane.locator('textarea'),send=pane.getByRole('button',{name:'发送',exact:true})
    await input.fill('送出的原话');await send.click()
    await expect.poll(()=>posted).toHaveLength(1)
    await input.fill('接着写的')
    await page.reload()
    release()
    await select(page,'花园')
    await expect(input).toHaveValue('接着写的')
    await expect(send).toBeDisabled()
    const recovery=pane.locator('.terminal-draft-recovery')
    await recovery.getByText('上次发送结果待确认',{exact:true}).click()
    await expect(recovery.locator('p')).toHaveText('送出的原话')
    await recovery.getByRole('button',{name:action,exact:true}).click()
    await expect(input).toHaveValue(action==='放回草稿'?'送出的原话\n接着写的':'接着写的')
    await expect(recovery).toBeHidden()
    await expect(send).toBeEnabled()
    await expect(input).toBeFocused()
    expect(posted).toEqual([{session_id:'solo',text:'送出的原话'}])
  }finally{release()}
})

test('没有等你定时默认最近，重进地方恢复上次选择',async({page,shimUrl})=>{
  await mockTerminal(page,{withThree:true,waiting:false})
  await page.goto(shimUrl)
  await select(page,'备份')
  const tabs=thread(page).locator('[data-thread-session]')
  // 页签的先后不跟着谁刚动过走；默认打开的是最近动过的那一次（new），不一定是第一个。
  await expect(thread(page).locator('[data-thread-session="terminal:new"]')).toHaveAttribute('aria-pressed','true')
  await expect(terminal(page)).toContainText('new 的原话')
  await tabs.last().click()
  await select(page,'花园')
  await select(page,'备份')
  await expect(tabs.last()).toHaveAttribute('aria-pressed','true')
  await expect(terminal(page)).toContainText('ask 的原话')
})

test('对话里的正在做只点亮状态文字，步骤增加后保留展开和阅读位置', async ({page, shimUrl}) => {
  const model = await mockTerminal(page, {long:true})
  model.activities = model.activities.slice(0, -2)
  await page.route('**/v1/cli/sessions**', route => route.fulfill({json:{sessions:[session('solo',{status:'running'})]}}))
  await page.emulateMedia({reducedMotion:'no-preference'})
  await page.goto(shimUrl)
  await select(page,'花园')
  const scroll = terminal(page).locator('.thing-scroll')
  const working = scroll.getByText('正在做',{exact:true})
  await expect(working).toBeVisible()
  await expect(working).toHaveCSS('background-image', /linear-gradient/)
  await expect(working).not.toHaveCSS('animation-name','none')
  await page.emulateMedia({reducedMotion:'reduce'})
  await expect(working).toHaveCSS('animation-name','none')
  await page.emulateMedia({reducedMotion:'no-preference',forcedColors:'active'})
  await expect(working).toHaveCSS('background-image','none')
  await expect(working).toHaveCSS('animation-name','none')
  await page.emulateMedia({forcedColors:'none'})
  const refresh = () => page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
  model.activities.push(step('first','step','读 records.md'), step('second','step','核对目录'))
  await refresh()
  const group = scroll.locator('.thing-steps > details')
  const summary = group.locator(':scope > summary')
  await expect(summary).toContainText('2 步')
  await expect(summary.getByText('正在做',{exact:true})).toBeVisible()
  await expect(summary).toHaveCSS('animation-name','none')
  await expect(scroll.getByText('核对目录',{exact:true}).last()).toBeVisible()
  await summary.click()
  await expect(scroll.getByText('核对目录',{exact:true}).filter({visible:true})).toHaveCount(1)
  await working.evaluate(node => node.setAttribute('data-test-same-node','yes'))
  await summary.focus()
  await scroll.evaluate(node => { node.scrollTop = 100 })
  const top = await scroll.evaluate(node => node.scrollTop)
  model.activities.push(step('third','step','保存目录'))
  await refresh()
  await expect(summary).toContainText('3 步')
  await expect(working).toHaveAttribute('data-test-same-node','yes')
  await expect(summary).toBeFocused()
  await expect(group).toHaveAttribute('open','')
  expect(await scroll.evaluate(node => node.scrollTop)).toBe(top)
  await expect(terminal(page).locator('.converse-latest')).toBeHidden()
})

test('对话里的正在做只跟随已确认的当前会话状态', async ({page, shimUrl}) => {
  const model = await mockTerminal(page)
  model.activities = []
  let status = 'running', stale = false, failed = false, needsApproval = false
  await page.route('**/v1/cli/sessions**', route => failed
    ? route.fulfill({status:503,json:{error:'offline'}})
    : route.fulfill({json:{sessions:[session('solo',{status,stale,pending:needsApproval ? approval : null})]}}))
  await page.goto(shimUrl)
  await select(page,'花园')
  const scroll = terminal(page).locator('.thing-scroll')
  const working = scroll.getByText('正在做',{exact:true})
  const refresh = () => page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
  await expect(working).toBeVisible()
  needsApproval = true
  await refresh()
  await expect(working).not.toBeVisible()
  needsApproval = false
  model.activities.push(step('call','step','用 js',{verb:'tool',target:'js'}))
  await refresh()
  await expect(working).toBeVisible()
  const summary = scroll.locator('.thing-steps > details > summary')
  await expect(summary).toContainText('1 步')
  await expect(scroll.getByText('用 js',{exact:true}).filter({visible:true})).toHaveCount(0)
  await summary.click()
  await expect(summary.locator('..').getByText('用 js',{exact:true})).toBeVisible()
  await summary.click()
  stale = true
  await refresh()
  await expect(summary).toHaveText('做了 1 步')
  stale = false
  await refresh()
  await expect(working).toBeVisible()
  failed = true
  await refresh()
  await expect(working).not.toBeVisible()
  failed = false
  await refresh()
  await expect(working).toBeVisible()
  await page.evaluate(() => {
    document.documentElement.setAttribute('data-desk-cc-stopped','')
    document.dispatchEvent(new Event('desk-cc-availability'))
  })
  await expect(working).not.toBeVisible()
  status = 'ended'
  await page.evaluate(() => {
    document.documentElement.removeAttribute('data-desk-cc-stopped')
    document.dispatchEvent(new Event('desk-cc-availability'))
  })
  await refresh()
  await expect(terminal(page).getByText('这次会话已经结束了。接着说会把它重新打开。')).toBeVisible()
  await expect(working).not.toBeVisible()
  await expect(summary).toHaveText('做了 1 步')
})

test('对话里的正在做在选中工具输出时仍随断线、恢复和新回复更新', async ({page,shimUrl}) => {
  const model = await mockTerminal(page)
  let failed = false
  await page.route('**/v1/cli/sessions**', route => failed
    ? route.fulfill({status:503,json:{error:'offline'}})
    : route.fulfill({json:{sessions:[session('solo',{status:'running'})]}}))
  await page.emulateMedia({reducedMotion:'no-preference'})
  await page.goto(shimUrl)
  await select(page,'花园')
  const scroll = terminal(page).locator('.thing-scroll')
  const group = scroll.locator('.thing-steps > details')
  const summary = group.locator(':scope > summary')
  const ink = scroll.getByText('正在做',{exact:true})
  await expect(ink).toBeVisible()
  await summary.click()
  await group.locator('li details summary').click()
  const output = group.locator('pre')
  const selected = await output.evaluate(pre => {
    const range = document.createRange()
    range.selectNodeContents(pre)
    const selection = getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)
    return selection.toString()
  })
  expect(selected).toBe('这里是工具输出')
  const refresh = () => page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
  failed = true
  await refresh()
  await expect(thread(page).locator('.thing-state')).toHaveText('尚未同步')
  await expect.soft(summary).toHaveText('做了 2 步')
  failed = false
  await refresh()
  await expect(thread(page).locator('.thing-state')).toHaveText('正在做')
  await expect.soft(ink).not.toHaveCSS('animation-name','none')
  model.activities.push(step('next','said','目录核对完毕，我继续处理。'))
  await refresh()
  await expect(scroll.getByText('目录核对完毕，我继续处理。')).toBeVisible()
  await expect(ink).toHaveCount(1)
  await expect(summary).toHaveText('做了 2 步')
  await expect(output).toBeVisible()
  expect(await page.evaluate(() => getSelection()?.toString())).toBe(selected)
})

test('展开两层后重读保持节点，往上读时新回复提示且位置不动',async({page,shimUrl})=>{
  const model=await mockTerminal(page,{long:true})
  await page.goto(shimUrl)
  await select(page,'花园')
  const scroll=terminal(page).locator('.thing-scroll')
  const group=scroll.locator('.thing-steps > details')
  const detail=group.locator('li details')
  await group.locator(':scope > summary').click()
  await expect(group.locator('ol')).toHaveCSS('border-radius', '10px')
  await expect(detail.locator('summary code')).toHaveText('records.md')
  await expect(detail.locator('summary code')).toHaveCSS('font-size', '12px')
  await detail.locator('summary').click()
  await detail.locator('summary').focus()
  await expect(detail.locator('pre')).toBeVisible()
  await detail.evaluate(node=>node.setAttribute('data-test-same-node','yes'))
  const readCount=model.reads
  model.activities=[...model.activities,step('three','step','整理好了目录')]
  await expect.poll(()=>model.reads,{timeout:9000}).toBeGreaterThanOrEqual(readCount+2)
  await expect(group).toHaveAttribute('open','')
  await expect(group.locator('li')).toHaveCount(3)
  await expect(detail).toHaveAttribute('data-test-same-node','yes')
  await expect(detail).toHaveAttribute('open','')
  await expect(detail.locator('summary')).toBeFocused()
  await scroll.evaluate(node=>{node.scrollTop=110})
  const top=await scroll.evaluate(node=>node.scrollTop)
  model.activities=[...model.activities,step('fresh','said','新回来的原话')]
  await expect(terminal(page).getByRole('button',{name:'有新回复 · 回到最新'})).toBeVisible({timeout:6000})
  expect(await scroll.evaluate(node=>node.scrollTop)).toBe(top)
})

test('拍板卡在输入区前并显示同一请求的意见，允许后消失',async({page,shimUrl})=>{
  const model=await mockTerminal(page,{withThree:true})
  const decisions: unknown[]=[]
  await page.route('**/v1/cli/decide',route=>{
    decisions.push(route.request().postDataJSON())
    model.approved=true
    return route.fulfill({json:{ok:true}})
  })
  await page.goto(shimUrl)
  await select(page,'备份')
  const panel=terminal(page)
  const card=panel.locator('.desk-waiting-card')
  await expect(card.locator('.desk-waiting-question')).toHaveText('Codex 想看一个文件')
  expect(await card.locator('.approval-panel').textContent() === '读备份目录？').toBe(true)
  expect(await card.locator('.desk-waiting-opinion').textContent() === '我只看了这条请求，意见是：可以读备份目录。').toBe(true)
  await expect(card).toContainText('需要访问另一个目录。')
  await expect(page.locator('#desk-waiting .desk-waiting-card')).toHaveCount(0)
  const input=panel.locator('textarea')
  await expect(input).toBeEditable()
  await expect(input).toHaveAttribute('placeholder',/先写草稿.*请求/)
  await input.fill('确认后再说')
  await expect(panel.getByRole('button',{name:'发送',exact:true})).toBeDisabled()
  expect((await card.boundingBox())!.y).toBeLessThan((await input.boundingBox())!.y)
  await card.getByRole('button',{name:'允许这一步',exact:true}).click()
  expect(decisions).toEqual([{session_id:'ask',hash:'a1234',decision:'allow'}])
  await expect(card).toBeHidden()
})

const commandApproval = (command:string, options:{cwd?:string,truncated?:boolean}):Pending => ({
  ...approval, tool:'Bash', summary:'终端命令', cwd:options.cwd,
  display:{body:{kind:'command', command}, truncated:options.truncated},
})
const sampleCwd = '/sample/work'
const needsTerminal = '这里不是全部内容，完整的请回到原程序查看。'

test('会话卡画出短命令和执行目录，允许提交本次请求',async({page,shimUrl})=>{
  const command = 'printf example'
  const model = await mockTerminal(page,{withThree:true,pending:commandApproval(command,{cwd:sampleCwd})})
  await page.route('**/v1/cli/decide',route=>{
    model.approved=true
    return route.fulfill({json:{ok:true}})
  })
  await page.goto(shimUrl)
  await select(page,'备份')
  const card = terminal(page).locator('.thing-waiting')
  await expect(card.locator('.desk-waiting-question')).toHaveText('Codex 想运行一条命令')
  await expect(card.locator('.approval-command .approval-source')).toBeVisible()
  expect(await card.locator('.approval-command .approval-source').textContent() === command).toBe(true)
  const directory = card.locator('.approval-operation > .approval-meta').filter({hasText:/^在 /})
  await expect(directory).toBeVisible()
  expect(await directory.textContent() === `在 ${sampleCwd}`).toBe(true)
  await expect(card.getByText('看完整原文',{exact:true})).toBeVisible()
  const decision = page.waitForRequest('**/v1/cli/decide')
  await expect(page.locator('#thing-thread .thing-waiting-note')).toBeHidden()
  await card.getByRole('button',{name:'允许这一步',exact:true}).click()
  expect((await decision).postDataJSON()).toEqual({session_id:'ask',hash:'a1234',decision:'allow'})
  await expect(card).toBeHidden()
})

for (const {label, options} of [
  {label:'十行命令被截',options:{cwd:sampleCwd,truncated:true}},
  {label:'命令没有执行目录',options:{}},
]) {
  test(`会话卡提示回终端看全并且仍可拒绝（${label}）`,async({page,shimUrl})=>{
    const command = Array.from({length:10},(_,i)=>`printf example-${i}`).join('\n')
    const model = await mockTerminal(page,{withThree:true,pending:commandApproval(command,options)})
    await page.route('**/v1/cli/decide',route=>{
      model.approved=true
      return route.fulfill({json:{ok:true}})
    })
    await page.goto(shimUrl)
    if (options.truncated) {
      await placeAnswerSurface(page,'备份').getByRole('button',{name:'打开看全再定',exact:true}).click()
    } else {
      await select(page,'备份')
    }
    const card = terminal(page).locator('.thing-waiting')
    await expect(card.locator('.approval-command')).toBeVisible()
    await expect(card.locator('.desk-waiting-card')).toBeFocused()
    await expect(card.getByRole('button',{name:'允许这一步',exact:true})).toHaveCount(0)
    await expect(card.getByText(needsTerminal,{exact:true})).toBeVisible()
    // 原因写在「不允许」旁边,不用在卡片里滚就看得见。
    await expect(card.locator('.thing-waiting-note')).toHaveText('这里看不全，请回到原程序看全再定。')
    await expect(card.locator('.thing-waiting-note')).toBeInViewport({ratio:1})
    if (options.truncated) {
      await card.getByText('还有 2 行 · 展开收到的部分',{exact:true}).click()
      expect((await card.locator('.approval-command details .approval-source').textContent()) === command.split('\n').slice(8).join('\n')).toBe(true)
      await expect(card.getByText('看完整原文',{exact:true})).toHaveCount(0)
    } else {
      await expect(card.locator('.approval-meta').filter({hasText:/^在 /})).toHaveCount(0)
    }
    const decision = page.waitForRequest('**/v1/cli/decide')
    await card.getByRole('button',{name:'先不做',exact:true}).click()
    expect((await decision).postDataJSON()).toEqual({session_id:'ask',hash:'a1234',decision:'deny'})
  })
}

test('长会话卡内部滚动，展开前后对话、输入框和拍板按钮仍在视口',async({page,shimUrl})=>{
  await page.setViewportSize({width:1280,height:560})
  const command = Array.from({length:48},(_,i)=>`printf example-${i}`).join('\n')
  await mockTerminal(page,{withThree:true,pending:commandApproval(command,{cwd:sampleCwd})})
  await page.goto(shimUrl)
  await select(page,'备份')
  const panel = terminal(page)
  const card = panel.locator('.thing-waiting')
  const body = card.locator('.thing-waiting-body')
  const inView = [
    panel.locator('.thing-scroll [data-converse-message="reply"]'),
    panel.locator('textarea'),
    card.getByRole('button',{name:'允许这一步',exact:true}),
    card.getByRole('button',{name:'先不做',exact:true}),
  ]
  for (const locator of inView) await expect(locator).toBeInViewport({ratio:1})
  await card.getByText('还有 40 行 · 看全部',{exact:true}).click()
  expect(await body.evaluate(node=>node.scrollHeight > node.clientHeight)).toBe(true)
  await body.evaluate(node=>{ node.scrollTop = node.scrollHeight })
  await expect(card.getByText('看完整原文',{exact:true})).toBeInViewport({ratio:1})
  for (const locator of inView) await expect(locator).toBeInViewport({ratio:1})
})

test('发送先显示在路上，读回后只有原话；失败恢复草稿',async({page,shimUrl})=>{
  const model=await mockTerminal(page)
  const sent:unknown[]=[]
  let reject=false
  await page.route('**/v1/cli/session-say',route=>{
    sent.push(route.request().postDataJSON())
    return route.fulfill(reject?{status:409,json:{ok:false,error:'cli_session_busy'}}:{json:{ok:true,accepted:true}})
  })
  await page.goto(shimUrl)
  await select(page,'花园')
  const panel=terminal(page),input=panel.locator('textarea')
  const text='把目录也列一下'
  await input.fill(text)
  await panel.getByRole('button',{name:'发送'}).click()
  await expect(input).toHaveValue('')
  await expect(panel.locator('[data-sending]')).toHaveText(text)
  expect(sent).toEqual([{session_id:'solo',text}])
  model.activities=[...model.activities,step('received','you',text,{at:Date.now()})]
  await expect(panel.locator('[data-converse-message="received"] .converse-bubble')).toHaveText(text,{timeout:6000})
  await expect(panel.locator('[data-sending]')).toHaveCount(0)
  reject=true
  await input.fill('送不进去的原话')
  await input.press('Enter')
  await expect(input).toHaveValue('送不进去的原话')
  await expect(panel.getByRole('status')).toHaveText('没送成，请重试')
})

test('更早的步前插并锚住首条，翻到头按钮消失',async({page,shimUrl})=>{
  await mockTerminal(page,{older:true,long:true})
  await page.goto(shimUrl)
  await select(page,'花园')
  const scroll=terminal(page).locator('.thing-scroll')
  const anchor=scroll.locator('[data-converse-message="fill0"]')
  await expect(anchor).toBeAttached()
  await scroll.evaluate(node=>{node.scrollTop=0})
  const y=(await anchor.boundingBox())!.y
  const earlier=scroll.getByRole('button',{name:'更早的',exact:true})
  await earlier.click()
  await expect(earlier).toBeHidden()
  const first=scroll.locator('[data-converse-message]').first()
  await expect(first).toHaveAttribute('data-converse-message','older')
  expect(Math.abs((await anchor.boundingBox())!.y-y)).toBeLessThanOrEqual(2)
  await first.locator('summary').click()
  await expect(first).toContainText('昨天找到的记录')
})

test('交办任务复用主区域的工作台详情实例，留在阅读栏内',async({page,shimUrl})=>{
  const task={id:'deadbeef',title:'备份检查',path:'/offline/project',providerId:'codex',status:'running',createdAt:1,updatedAt:2}
  await routePlaces(page,[placeItem('备份',{matterIds:[task.id]})])
  await routeRoster(page,[rosterItem(task.id,task.title,{group:'working',status:'working'})])
  await page.route('**/v1/matter?id=*',r=>r.fulfill({json:{matter:{...task,kind:'task'}}}))
  await page.route(/\/v1\/workbench(?:\?.*)?$/,r=>r.fulfill({json:{tasks:[task],projects:[],providers:[{id:'codex',displayName:'Codex'}]}}))
  await page.route('**/v1/workbench/task?*',r=>r.fulfill({json:{task,runId:'run',events:[{id:1,taskId:task.id,kind:'text',text:'交办任务的原话',createdAt:2}],permissions:[],questions:[],artifacts:[]}}))
  await page.goto(shimUrl)
  await select(page,'备份')
  const detail=thread(page).locator('.thing-detail'),workbench=detail.locator('#conversation-matter-layer')
  await expect(workbench).toContainText('交办任务的原话')
  await expect(workbench.locator('.wb-task-head h2')).toBeHidden()
  expect((await workbench.boundingBox())!.width).toBeLessThanOrEqual((await detail.boundingBox())!.width)
  await expect(page.locator('#conversation-matter-layer')).toHaveCount(1)
})

test('对话里的真实终端引用打开它的地方和会话',async({page,shimUrl})=>{
  await mockTerminal(page,{withThree:true})
  // 引用卡上的「看过程、接着说或停止」只在 daemon 报了共享对话能力时才有。
  await page.route('**/v1/protocol/capabilities',route=>route.fulfill({json:{routes:'v1',topics:'v1'}}))
  await page.route('**/v1/matter/owner-chat/work',route=>route.fulfill({json:{references:[],results:[]}}))
  await page.route('**/v1/matter/owner-chat/events**',route=>route.fulfill({json:{running:null,events:[],cursor:0}}))
  await page.route('**/v1/matter/owner-chat/window**',route=>route.fulfill({json:{messages:[]}}))
  await page.goto(shimUrl)
  await page.locator('.conversation-add summary').click()
  await page.locator('.conversation-add').getByRole('button',{name:'电脑上的会话',exact:true}).click()
  const picker=page.getByRole('dialog',{name:'电脑上的会话',exact:true})
  await picker.getByRole('button',{name:/^花园终端/}).click()
  const reference=page.locator('#converse-scroll [data-terminal-reference="solo"]')
  await reference.locator('summary').click()
  await reference.getByRole('button',{name:'看过程、接着说或停止'}).click()
  await expect(thread(page).getByRole('heading',{name:'花园'})).toBeVisible()
  await expect(terminal(page)).toContainText('把这周的记录整理一下')
})


test('项目记住上次读到的版本，按小结日期定位出处，后退恢复旧草稿', async ({page, shimUrl}) => {
  await mockTerminal(page, { withThree: true, waiting: false })
  const melu = placeItem('melu', {
    updatedAt: now, matterIds: ['review-40'], sessionIds: ['run', 'new', 'ask'],
    sessions: [
      { ...placeSession('new', 'replied', now), matterId: 'review-40', title: '外测送审' },
      { ...placeSession('ask', 'replied', now - 86400000), title: '上一版审核' },
    ],
    recap: { text: 'build 40 等待外测审核', source: 'cc', sessionId: 'new', at: now - 86400000, awayFrom: now - 2 * 86400000 },
  })
  await routePlaces(page, [melu, solo])
  // The matter has two terminals. Its primary binding and its recap intentionally point to different sessions.
  await page.route('**/v1/matter?id=review-40', route => route.fulfill({json:{
    matter:{id:'review-40',kind:'terminal',title:'外测送审（协作记录）'},
    bindings:[{surface:'cli',surfaceKey:'run'},{surface:'cli',surfaceKey:'new'}],
  }}))
  // The aggregate view reads a short feed from its primary CLI binding. The
  // individual source transcript below still exercises the full paged contract.
  await page.route('**/v1/cli/activity?session_id=run', route => route.fulfill({json:{
    ok: true, items: [{kind:'said', text:'协作会话的简短动态', at:now}],
  }}))
  const deliveries: unknown[] = []
  await page.route('**/v1/cli/session-say', route => {
    deliveries.push(route.request().postDataJSON())
    return route.fulfill({ json: { ok: true, accepted: true } })
  })
  await page.goto(shimUrl)
  await select(page, 'melu')
  await expect(thread(page).locator('.thing-detail .wb-history-dialog[aria-label="外测送审（协作记录）"]')).toBeVisible()
  await thread(page).getByRole('button', { name: /上一版审核/ }).click()
  const input = terminal(page).locator('textarea')
  await input.fill('build 37 这次的草稿')
  await select(page, '花园')
  await select(page, 'melu')
  await expect(input).toHaveValue('build 37 这次的草稿')
  const row = placeRow(page, 'melu')
  await row.locator('.place-row').focus()
  await page.keyboard.press('Tab')
  const source = row.getByRole('button', { name: /查看这条小结所在的会话/ })
  await expect(source).toBeFocused()
  await source.press('Enter')
  await expect(terminal(page)).toContainText('new 的原话')
  await expect(input).toHaveValue('')
  await input.fill('看看 build 40')
  await terminal(page).getByRole('button', { name: '发送', exact: true }).click()
  await expect.poll(() => deliveries).toEqual([{ session_id: 'new', text: '看看 build 40' }])
  await page.locator('#desk-back').click()
  await expect(input).toHaveValue('build 37 这次的草稿')
  await page.locator('#desk-forward').click()
  await expect(terminal(page)).toContainText('new 的原话')
  await expect(thread(page).locator('[data-thread-session]')).toHaveCount(2)
  await page.setViewportSize({ width: 820, height: 820 })
  await expect(source).toHaveCount(0)
})

test('小结跟着作者换字体，发话收起便条，偏好关掉后两处都收起', async ({page, shimUrl}) => {
  const cc = { text: '花园的画册排好了。还要选纸。', source: 'cc', at: now, awayFrom: Date.now() - 38 * 60_000 - 15_000 }
  const claude = { text: '备份文件已经清点。等你决定是否读取目录。', source: 'claude', at: now, awayFrom: Date.now() - 38 * 60_000 - 15_000 }
  const photos = placeItem('照片', {updatedAt:now})
  let enabled = true
  let spoke = false
  await mockTerminal(page, {withThree:true})
  await routePlaces(page, () => enabled
    ? [{...solo, ...(!spoke ? {recap:cc} : {})}, {...three, recap:claude}, {...photos, recap:claude}] : [solo, three, photos])
  await page.route('**/v1/settings/recap', route => {
    if (route.request().method() === 'POST') enabled = route.request().postDataJSON().recap
    return route.fulfill({json:{ok:true, recap:enabled}})
  })
  await page.route('**/v1/cli/activity**', route => {
    const id = new URL(route.request().url()).searchParams.get('session_id')
    return route.fulfill({json:{ok:true,items:entries,earlier:null,
      ...(enabled && (id === 'ask' || !spoke) ? {recap: id === 'ask' ? claude : cc} : {})}})
  })
  await page.route('**/v1/cli/session-say', route => {
    spoke = true
    return route.fulfill({json:{ok:true,accepted:true}})
  })
  await page.goto(shimUrl)
  const ccLine = placeRow(page,'花园').locator('.place-line')
  const claudeLine = placeRow(page,'照片').locator('.place-line')
  // 在等你定的那一行先写要你定的事,小结不盖住它(#1316)。
  await expect(placeRow(page,'备份').locator('.place-line')).toHaveText(approval.summary)
  await expect(ccLine).toHaveText(cc.text)
  await expect(claudeLine).toHaveText(claude.text)
  await expect(ccLine).toHaveCSS('font-size','14.5px')
  await expect(claudeLine).toHaveCSS('font-size','12.5px')
  const hand = await ccLine.evaluate(node => getComputedStyle(node).fontFamily)
  expect(await claudeLine.evaluate(node => getComputedStyle(node).fontFamily)).not.toBe(hand)
  await select(page,'花园')
  let memo = terminal(page).locator('.thing-recap')
  await expect(memo).toBeVisible()
  await expect(memo.locator('small')).toHaveText('你 38 分钟没来，CC 留了张条')
  await expect(memo.locator('p')).toHaveCSS('font-family', hand)
  await expect(memo.locator('svg[aria-hidden=true] path')).toHaveCount(2)
  await terminal(page).locator('textarea').fill('用厚一点的纸')
  await terminal(page).getByRole('button',{name:'发送',exact:true}).click()
  await expect(memo).toHaveCount(0)

  await select(page,'备份')
  memo = terminal(page).locator('.thing-recap')
  await expect(memo).toBeVisible()
  await expect(memo.locator('small')).toHaveText('你 38 分钟没来，这是 Claude Code 自己记的')
  await expect(memo.locator('p')).toHaveCSS('font-size','14.5px')
  await expect(memo.locator('svg path')).toHaveCount(2)
  await expect(terminal(page).locator('.desk-waiting-card')).toBeVisible()
  await page.locator('.topbar-more summary').click()
  await page.locator('#settings-open').click()
  await page.locator('#settings-tab-pref').click()
  const toggle = page.getByRole('button',{name:'小结',exact:true})
  await expect(toggle).toBeEnabled()
  await toggle.click()
  await expect(memo).toHaveCount(0)
  await expect(claudeLine).not.toHaveAttribute('data-recap-source')
})

test('停着的会话可输入；八次会话并排四次、收起四次，选更早的存档可翻阅', async ({page,shimUrl}) => {
  let liveWindow = true
  const history = Array.from({length:7}, (_, i) => ({
    ...placeSession('history-' + i, 'done', now - i * 86400000),
    ...(i === 6 ? {title:'核对第三批备份'} : {}),
  }))
  const paused = {...placeSession('paused', 'replied', now - 86400000), title:'把这周的记录整理一下'}
  await routePlaces(page,[placeItem('花园',{updatedAt:now,sessions:[paused,...history]})])
  await routeRoster(page,[])
  await page.route('**/v1/cli/sessions**', route => route.fulfill({json:{sessions:[session('paused',{stale:true,live_window:liveWindow}),session('history-6',{status:'ended'})]}}))
  await page.route('**/v1/cli/activity**',route=>{
    const params = new URL(route.request().url()).searchParams
    const earlier = params.has('before')
    return route.fulfill({json:{ok:true,items:[step(earlier?'earlier':'reply','said',earlier?'存档前一页':params.get('session_id') + ' 的原话')],earlier:earlier?null:'earlier'}})
  })
  await page.goto(shimUrl)
  await select(page,'花园')
  const bar = thread(page).locator('.thing-sessions')
  const visible = bar.locator(':scope > [data-thread-session]')
  const menu = bar.locator('details')
  const trigger = menu.locator('summary')
  await expect(visible).toHaveCount(4)
  const pausedTab = visible.first()
  await expect(pausedTab).toHaveText('把这周的记录整理一下 · 昨天')
  await expect(pausedTab).toHaveAttribute('title','Codex · 把这周的记录整理一下 · 昨天')
  await expect(pausedTab).toHaveAccessibleName('Codex，把这周的记录整理一下，昨天，停着')
  await expect(trigger).toHaveText('其他会话（4）')
  await expect(thread(page).locator('.thing-state')).toHaveText('停着')
  await terminal(page).locator('textarea').fill('接着做')
  await expect(terminal(page).locator('textarea')).toHaveValue('接着做')
  liveWindow = false
  await expect(terminal(page).getByRole('button',{name:'发送',exact:true})).toBeDisabled()
  await expect(terminal(page).locator('textarea')).toBeEditable()
  await expect(terminal(page).locator('textarea')).toHaveAttribute('placeholder','它的窗口不在了，回到原程序接着说')
  await expect(visible.nth(1)).toHaveCSS('opacity','0.75')
  await expect(visible.nth(1).locator('i')).toHaveCount(0)
  await trigger.click()
  await expect(menu).toHaveAttribute('open','')
  await page.keyboard.press('Escape')
  await expect(menu).not.toHaveAttribute('open','')
  await trigger.click()
  await thread(page).locator('.thing-name').click()
  await expect(menu).not.toHaveAttribute('open','')
  await trigger.click()
  const older = menu.locator('[data-thread-session="terminal:history-6"]')
  await expect(older).toHaveText(/核对第三批备份 · .* · 已经结束/)
  await older.click()
  await expect(menu).not.toHaveAttribute('open','')
  await expect(visible).toHaveCount(4)
  await expect(visible.last()).toHaveAttribute('data-thread-session','terminal:history-6')
  await expect(visible.last()).toHaveAccessibleName(/已经结束/)
  await expect(visible.last()).toHaveAttribute('aria-pressed','true')
  await expect(terminal(page)).toContainText('history-6 的原话')
  await expect(terminal(page).getByText('这次会话已经结束了。接着说会把它重新打开。')).toBeVisible()
  await expect(terminal(page).locator('textarea')).toBeEditable()
  await expect(terminal(page).getByText('尚未同步，请重试')).toHaveCount(0)
  await terminal(page).getByRole('button',{name:'更早的',exact:true}).click()
  await expect(terminal(page).getByText('存档前一页')).toBeVisible()
})

for (const initialSource of ['live', 'archive'] as const) {
  test(`选中的会话结束后留在原处，重新从存档最新一页翻阅（之前读 ${initialSource}）`, async ({page,shimUrl}) => {
    let ended = false
    const primary = () => placeSession('primary',ended?'done':'working',now)
    const other = placeSession('other','replied',now-1000)
    await routePlaces(page,()=>[placeItem('花园',{updatedAt:now,sessions:ended?[other,primary()]:[primary(),other]})])
    await routeRoster(page,[])
    await page.route('**/v1/cli/sessions**',route=>route.fulfill({json:{sessions:[session('other'),session('primary',ended?{status:'ended'}:{status:'running',live_window:true})]}}))
    await page.route('**/v1/cli/activity**',route=>{
      const query = new URL(route.request().url()).searchParams
      const reply = step('reply','said',query.get('session_id') + ' 的原话')
      if (!ended) return route.fulfill({json:{ok:true,source:initialSource,items:[step('live','said','实时旧页'),reply],earlier:'live-cursor'}})
      if (query.has('before')) {
        expect(query.get('before')).toBe('archive-cursor')
        return route.fulfill({json:{ok:true,source:'archive',items:[step('older','you','存档里漏掉的一步')],earlier:null}})
      }
      return route.fulfill({json:{ok:true,source:'archive',items:[step('missing','you','存档最新页多出的一步'),reply],earlier:'archive-cursor'}})
    })
    await page.goto(shimUrl)
    await select(page,'花园')
    const tab = thread(page).locator('[data-thread-session="terminal:primary"]')
    await expect(tab).toHaveAttribute('aria-pressed','true')
    await expect(terminal(page)).toContainText('primary 的原话')
    await expect(terminal(page).locator('textarea')).toBeEnabled()
    ended = true
    await expect(terminal(page).getByText('这次会话已经结束了。接着说会把它重新打开。')).toBeVisible({timeout:9000})
    await expect(tab).toHaveAttribute('aria-pressed','true')
    await expect(thread(page).locator('.thing-state')).toHaveText('已经结束')
    await expect(terminal(page)).toContainText('primary 的原话')
    await expect(terminal(page).locator('textarea')).toBeEditable()
    await expect(terminal(page).getByText('实时旧页')).toHaveCount(0)
    await expect(terminal(page).getByText('存档最新页多出的一步')).toBeVisible()
    await terminal(page).getByRole('button',{name:'更早的',exact:true}).click()
    await expect(terminal(page).getByText('存档里漏掉的一步')).toBeVisible()
  })
}

test('名单恢复活会话后，选中的会话恢复输入和审批', async ({page,shimUrl}) => {
  let status: 'running' | 'ended' | 'waiting' = 'running'
  let archived = false
  await routePlaces(page,()=>[placeItem('花园',{updatedAt:now,sessions:[
    placeSession('solo',archived?'done':'working',now),placeSession('other','replied',now-1000),
  ]})])
  await routeRoster(page,[])
  await page.route('**/v1/cli/sessions**',route=>route.fulfill({json:{sessions:[
    session('solo',{status,live_window:true,pending:status==='waiting'?approval:null}),
  ]}}))
  await page.route('**/v1/cli/activity**',route=>route.fulfill({json:{ok:true,items:[],earlier:null}}))
  await page.goto(shimUrl)
  await select(page,'花园')
  const input = terminal(page).locator('textarea')
  const tab = thread(page).locator('[data-thread-session="terminal:solo"]')
  const endedNote = terminal(page).getByText('这次会话已经结束了。接着说会把它重新打开。')
  await expect(input).toBeEnabled()

  // The session endpoint can report the end before the place list catches up.
  status = 'ended'
  await expect(endedNote).toBeVisible({timeout:9000})
  await expect(input).toBeEditable()
  archived = true
  await expect(tab).toHaveAccessibleName(/已经结束/,{timeout:9000})
  archived = false
  status = 'running'
  await expect(input).toBeEnabled({timeout:9000})
  await expect(tab).toHaveAttribute('aria-pressed','true')
  await expect(endedNote).toBeHidden()
  await input.fill('接着整理')
  await expect(input).toHaveValue('接着整理')

  status = 'waiting'
  for (const name of ['允许这一步','先不做']) {
    const button = terminal(page).getByRole('button',{name,exact:true})
    await expect(button).toBeVisible({timeout:9000})
    await expect(button).toBeEnabled()
  }
})

test('会话里贴的图直接显示,快滚到才取,点一下放大;读着旧话时图到了不跳',async({page,shimUrl})=>{
  const errors:string[] = []
  page.on('pageerror',e=>errors.push(String(e)))
  const model = await mockTerminal(page)
  const picture = (path:string) => readFileSync(new URL(`../../../${path}`,import.meta.url))
  const phone = picture('docs/screenshots/chat-detail.png'), small = picture('assets/starter-stickers/cc-ink-v1-happy-light.png')
  model.activities = [step('old','you','上次的样子',{images:1}),...Array.from({length:40},(_,i)=>step('talk'+i,'said',`第 ${i} 条回复。`)),
    step('new','you','[Image #1] [Image #2] 照这两张改',{images:2}),step('only','you','[图片]',{images:1}),step('gone','you','这张找不到了',{images:1}),step('end','said','改好了。')]
  const reads:string[] = []
  let letOld = () => {}
  const oldReady = new Promise<void>(resolve=>{ letOld = resolve })
  await page.route('**/v1/cli/session-image**',async route=>{
    const q = new URL(route.request().url()).searchParams, id = q.get('id')!, offset = Number(q.get('offset'))
    if (!offset) reads.push(`${id}:${q.get('i')}`)
    if (id==='gone') return route.fulfill({status:404,json:{ok:false,error:'not_found'}})
    if (id==='old') await oldReady
    const bytes = q.get('i')==='1' ? small : phone, end = Math.min(bytes.length,offset+128*1024)
    await route.fulfill({json:{ok:true,name:'图片.png',mime:'image/png',size:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex'),offset,nextOffset:end,contentBase64:bytes.subarray(offset,end).toString('base64')}})
  })
  await page.goto(shimUrl)
  await select(page,'花园')
  const scroll = terminal(page).locator('.thing-scroll'), pictures = scroll.locator('.thing-picture')
  await expect(pictures).toHaveCount(3)
  for (const i of [0,1,2]) await expect.poll(()=>pictures.nth(i).locator('img').evaluate((img:HTMLImageElement)=>img.complete&&img.naturalWidth>0)).toBe(true)
  for (const i of [0,1,2]) { const box = (await pictures.nth(i).locator('img').boundingBox())!; expect(box.height).toBeLessThanOrEqual(321); expect(box.width).toBeLessThanOrEqual(361) }
  // 还没滚到的不取;取不到的只留那句话;只贴图的那句不再写「[图片]」
  expect(reads).not.toContain('old:0')
  await expect(scroll.locator('[data-converse-message="gone"] .thing-pictures')).toHaveCount(0)
  await expect(scroll.locator('[data-converse-message="gone"]')).toContainText('这张找不到了')
  await expect(scroll.locator('[data-converse-message="only"]')).not.toContainText('[图片]')
  const caption = scroll.locator('[data-converse-message="new"] .converse-bubble')
  await expect(caption).toHaveText('照这两张改')
  expect((await caption.boundingBox())!.width).toBeLessThan(200)
  await expect.poll(()=>scroll.evaluate(el=>el.scrollHeight-el.clientHeight-el.scrollTop)).toBeLessThanOrEqual(2)
  if (process.env.WECHAT_CC_DESIGN_SHOTS) await page.screenshot({path:join(process.env.WECHAT_CC_DESIGN_SHOTS,'session-pictures.png')})

  await pictures.first().click()
  await expect(page.locator('dialog img')).toBeVisible()
  if (process.env.WECHAT_CC_DESIGN_SHOTS) await page.screenshot({path:join(process.env.WECHAT_CC_DESIGN_SHOTS,'session-picture-open.png')})
  await page.keyboard.press('Escape')
  await expect(page.locator('dialog img')).toHaveCount(0)

  const reading = scroll.locator('[data-converse-message="talk3"]')
  await reading.evaluate(el=>{ const box = el.closest('.thing-scroll')!; box.scrollTop += el.getBoundingClientRect().top-box.getBoundingClientRect().top-4 })
  await expect.poll(()=>reads).toContain('old:0')
  await page.waitForTimeout(300)
  const y = (await reading.boundingBox())!.y
  letOld()
  await expect(pictures).toHaveCount(4)
  expect(Math.abs((await reading.boundingBox())!.y-y)).toBeLessThanOrEqual(1)
  expect(errors).toEqual([])
})
