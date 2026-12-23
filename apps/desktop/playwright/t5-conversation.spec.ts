import { join } from 'node:path'
import { test, expect, clickNav } from './fixtures'
import {answerPlace,askingPlace,placeItem,placeRow,routePlaces,routeRoster,rosterItem} from './roster-fixture'
const task={id:'aabbccdd',title:'检查备份',path:'/offline/backup',providerId:'codex',status:'running',createdAt:1,updatedAt:2,error:null,pendingPermissionCount:1,pendingQuestionCount:0}
const topic=(id:string)=>({id,title:id==='backup'?'服务器':`旧话题 ${id}`,description:'家里的服务与备份',summary:'正在核对备份',bubbleState:'closed',lastRecalledAt:null,lastOpenedByOwnerAt:null,activityRevision:1,activity:id==='backup'?{waiting:1,running:2,unread:1,lastActiveAt:1793923200000}:id==='travel'?{waiting:0,running:1,unread:0,lastActiveAt:1793923100000}:id==='food'?{waiting:0,running:0,unread:1,lastActiveAt:1793923000000}:{waiting:0,running:0,unread:0,lastActiveAt:null},matterSummary:{waiting:1,running:0,total:1}})
test.beforeEach(async({page,shim})=>{
  await routeRoster(page,[rosterItem(task.id,task.title)])
  await routePlaces(page,[askingPlace('backup',task.id)])
  await shim.invoke('demo.unseed');await shim.invoke('demo.seed',{})
  await page.route('**/v1/protocol/capabilities',r=>r.fulfill({json:{routes:'v1',topics:'v1'}}))
  await page.route('**/v1/matter/owner-chat/window**',r=>r.fulfill({json:{messages:[{kind:'user',text:'那台机器后来怎么样了？',createdAt:1,messageId:'source1'},{kind:'text',text:'正在核对备份。',createdAt:2,messageId:'source2'}],anchor:null,earlier:null,later:null}}))
  await page.route('**/v1/matter/owner-chat/work',r=>r.fulfill({json:{references:[],results:[]}}))
  await page.route('**/v1/matter/owner-chat/events**',r=>r.fulfill({json:{running:null,events:[],cursor:0}}))
  await page.route('**/v1/matter?id=*',r=>r.fulfill({json:{matter:{...task,kind:'task'},bindings:[],sessions:[],task,events:[],permissions:[],questions:[],artifacts:[]}}))
  await page.route('**/__dev_reload.js',r=>r.fulfill({contentType:'application/javascript',body:''}))
  await page.route('**/v1/matter/owner-chat',r=>r.fulfill({json:{events:[{kind:'user',text:'那台机器后来怎么样了？',createdAt:1,messageId:'source1'},{kind:'text',text:'正在核对备份。',createdAt:2,messageId:'source2'}]}}))
  await page.route('**/v1/workbench/attention',r=>r.fulfill({json:{tasks:[{...task,attentionKey:'["r"]',first:{kind:'permission',text:'需要读取备份文件夹'}}]}}))
  await page.route(/\/v1\/workbench(?:\?.*)?$/,r=>r.fulfill({json:{tasks:[task],providers:[{id:'codex',displayName:'Codex'}],defaultProvider:'codex',canWechat:false,projects:[{id:'p',name:'备份',path:'/offline/backup',providerId:'codex'}]}}))
  await page.route('**/v1/workbench/task?*',r=>r.fulfill({json:{task,runId:'run1',events:[{id:'1',taskId:task.id,kind:'text',text:'正在核对文件。',createdAt:2}],artifacts:[],permissions:[],questions:[]}}))
  await page.route('**/v1/memory/topics?*',r=>r.fulfill({json:{topics:['backup','travel','food','books','garden','letters'].map(topic),nextCursor:null,revision:'1'}}))
  await page.route('**/v1/memory/topics/open',r=>r.fulfill({json:{id:r.request().postDataJSON().id,bubbleState:'open',revision:'2'}}))
  await page.route('**/v1/memory/topics/detail?*',r=>r.fulfill({json:{topic:topic('backup'),entries:[{id:'e1',line:'每周核验一次',body:'备份留在本地。',source:'主人',updatedTs:'2026-11-06T00:00:00Z',recalled:true,status:'live'}],matters:[{id:task.id,title:task.title,state:'waiting',session:{id:task.id,kind:'task',title:task.title,executor:'codex',displayName:'Codex',activity:'waiting',latestStep:'等你批准 · Read',updatedAt:1793923200000,requestId:'permission-backup'}},{id:'b0b0cafe',title:'终端会话',state:'open',session:{id:'b0b0cafe',kind:'terminal',title:'终端会话',executor:'claude',displayName:'Claude',activity:'idle',latestStep:'答完了',updatedAt:Date.now()-600000,requestId:null}}],messages:[{id:'source2',speaker:'cc',ts:'2026-11-06T00:00:00Z',excerpt:'正在核对备份。',source:'recall'}],pages:{entries:{total:1,nextCursor:null},matters:{total:2,nextCursor:null},messages:{total:1,nextCursor:null}},revision:'2'}}))
  await page.route('**/v1/subscribe/topics?*',r=>r.fulfill({json:{revision:'2',recentIds:['backup'],openIds:['backup'],hasMoreOpen:false}}))
})
test('one conversation and memory topics preserve drafts when a wide place opens its task',async({page,shimUrl},info)=>{
 await page.setViewportSize({width:1440,height:900});await page.goto(shimUrl)
 await expect(page.locator('#converse-scroll')).toContainText('那台机器后来怎么样了？')
 await expect(page.locator('#topbar-cc .topbar-figure')).toHaveCSS('width','46px')
 await expect(page.locator('.converse-avatar')).toHaveCount(0)
 await expect(page.locator('.converse-msg-cc').first()).toHaveAttribute('role','group')
 await expect(page.locator('.converse-msg-cc').first()).toHaveAttribute('aria-label','CC')
 await expect(page.locator('.converse-compose')).toHaveCSS('border-bottom-width','0px')
 await expect(page.locator('.converse-compose')).toHaveCSS('border-radius','20px')
 await expect(page.locator('.converse-compose')).not.toHaveCSS('box-shadow','none')
 await expect(page.locator('.converse-compose')).toHaveCSS('border-top-width','0px')
 await page.locator('#converse-input').fill('还没发出的草稿')
 await expect(page.locator('#now-waiting')).toHaveCount(0)
 await expect(page.locator('#converse-root .conversation-topics')).toHaveCount(0)
 await clickNav(page,'memory');await expect(page.locator('#memory-topics .conversation-topics button')).toHaveCount(7)
 await page.locator('#memory-topics .conversation-topics').getByRole('button',{name:/^服务器(?:，|$)/}).click()
 const panel=page.locator('.conversation-topic-panel')
 await expect(panel).toContainText('这次想起')
 await expect(page.locator('.conversation-topics button[aria-pressed="true"]')).toHaveCSS('border-top-color','rgb(42, 38, 34)')
 await panel.getByText('每周核验一次',{exact:false}).click();await expect(panel).toContainText('备份留在本地。')
 await page.screenshot({path:join(info.outputDir,'wide-topic.png')})
 await panel.locator('[data-project-session="aabbccdd"]').click()
 await expect(page.locator('#thing-thread .workbench-pane')).toBeVisible()
 await expect(page.locator('.wb-sidebar')).toBeHidden()
 await page.locator('#desk-back').click()
 await expect(page.locator('article[data-pane="memory"]')).toBeVisible()
 await expect(panel).toBeVisible();await panel.getByRole('button',{name:'收起',exact:true}).click()
 await clickNav(page,'overview');await expect(page.locator('#converse-input')).toHaveValue('还没发出的草稿')
 await page.locator('#topbar-search').click()
 await expect(page.locator('#wb-filter-project')).toBeVisible();await expect(page.locator('#wb-filter-status')).toBeVisible()
 await expect(page.locator('#workbench-home')).toBeHidden()
 await page.locator('#topbar-cc').click()
 await page.setViewportSize({width:900,height:844});await clickNav(page,'memory')
 await page.locator('.conversation-topics').getByRole('button',{name:/^服务器(?:，|$)/}).click();await expect(panel).toBeVisible()
 await page.screenshot({path:join(info.outputDir,'narrow-topic.png')})
 await panel.getByRole('button',{name:/CC · .*正在核对备份/}).click()
 await expect(page.locator('#converse-input')).toBeVisible()
 await expect(page.locator('#converse-scroll')).toContainText('正在核对备份。')
 await expect(page.locator('.converse-compose')).toHaveCSS('border-radius','20px')
 await expect(page.locator('#converse-input')).toHaveValue('还没发出的草稿')
})
test('confirming an input method candidate keeps the unsent CC draft', async ({ page, shimUrl }) => {
  const sent: string[] = []
  await page.route('**/__invoke', route => {
    const request = route.request().postDataJSON()
    if (request.command !== 'agent_converse') return route.fallback()
    sent.push(request.args.text)
    return route.fulfill({ json: { result: { reply: '已收到。' } } })
  })
  await page.route('**/v1/matter/owner-chat/window**', route => route.fulfill({ json: {
    messages: sent.length ? [
      { kind: 'user', text: sent[0], createdAt: 2, messageId: 'typed' },
      { kind: 'text', text: '已收到。', createdAt: 3, messageId: 'reply' },
    ] : [{ kind: 'text', text: '正在核对备份。', createdAt: 1, messageId: 'history' }],
    anchor: null, earlier: null, later: null,
  } }))
  await page.goto(shimUrl)
  await expect(page.locator('#converse-scroll')).toContainText('正在核对备份。')
  const input = page.locator('#converse-input')
  await input.fill('等选好字再发')
  const candidateCanCommit = await input.evaluate(element => {
    element.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
    const defaultAllowed = element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    element.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }))
    return defaultAllowed
  })
  expect(candidateCanCommit).toBe(true)
  await expect(input).toHaveValue('等选好字再发')
  expect(sent).toEqual([])
  await input.press('Enter')
  await expect.poll(() => sent).toEqual(['等选好字再发'])
  await expect(input).toHaveValue('')
  await expect(page.locator('#converse-scroll')).toContainText('已收到。')
})

test('older daemon hides topics and preserves the owner composer',async({page,shimUrl})=>{
  await page.route('**/v1/protocol/capabilities',r=>r.fulfill({status:404,json:{error:'not_found'}}))
  await page.route('**/v1/memory/topics?*',r=>r.fulfill({status:404,json:{error:'not_found'}}))
  await page.goto(shimUrl)
  await expect(page.locator('#converse-input')).toBeVisible()
  await expect(page.locator('.conversation-topics')).toBeHidden()
  await expect(page.locator('#converse-scroll')).toContainText('正在核对备份。')
})

test('existing terminal reference exposes shared actions without creating work',async({page,shim,shimUrl})=>{
  await shim.invoke('demo.seed',{cliSessions:[{session_id:'terminal-offline',source:'codex',displayName:'Codex',status:'running',project:'核对备份终端',last_summary:'正在核对文件',last_event_at:1,pending:null}]})
  const dispatched:string[]=[]
  page.on('request',request=>{if(request.url().endsWith('/__invoke')){try{const body=request.postDataJSON();if(body.command==='agent_converse')dispatched.push(body.command)}catch{}}})
  await page.goto(shimUrl,{waitUntil:'domcontentloaded'})
  await expect(page.locator('#converse-input')).toBeVisible()
  await page.locator('.conversation-add summary').click()
  await page.locator('.conversation-add').getByRole('button',{name:'电脑上的会话',exact:true}).click()
  const resources=page.getByRole('dialog',{name:'电脑上的会话',exact:true})
  await expect(resources).toBeVisible()
  await resources.getByRole('button',{name:/核对备份终端/}).click()
  const reference=page.locator('[data-terminal-reference="terminal-offline"]')
  await expect(reference).toBeVisible();await reference.locator('summary').click()
  await expect(reference).toContainText('在做');await expect(reference).toContainText('正在核对文件');await expect(reference).toContainText('看过程、接着说或停止')
  expect(dispatched).toEqual([])
})

test('unavailable native history is visible and preserves the owner draft',async({page,shimUrl})=>{
  const errors:string[]=[];page.on('pageerror',error=>errors.push(error.message))
  await page.route(/\/v1\/workbench(?:\?.*)?$/,route=>route.fulfill({status:503,json:{error:'unavailable'}}))
  await page.goto(shimUrl,{waitUntil:'domcontentloaded'})
  await page.locator('#converse-input').fill('这句还没发送')
  await page.locator('.conversation-add summary').click()
  await page.locator('.conversation-add').getByRole('button',{name:'电脑上的会话',exact:true}).click()
  await page.getByRole('dialog',{name:'电脑上的会话',exact:true}).getByRole('button',{name:'查找、导入或接着做已有会话',exact:true}).click()
  await expect(page.locator('#app-toast')).toContainText('暂时读不到电脑上的会话')
  await expect(page.locator('#converse-input')).toHaveValue('这句还没发送')
  expect(errors).toEqual([])
})

test('shared anchor, durable result and observed owner stop use the daemon contracts',async({page,shimUrl})=>{
  let stopped=false
  const stops:unknown[]=[]
  await page.route('**/v1/matter/owner-chat/window**',r=>{
    const q=new URL(r.request().url()).searchParams
    const old={kind:'text',text:'更早的原消息位置',createdAt:0,messageId:'old-source'}
    return r.fulfill({json:{messages:q.has('anchor')||q.has('q')?[old]:[{kind:'text',text:'正在核对备份。',createdAt:2,messageId:'source2'}],anchor:q.get('anchor'),earlier:null,later:null}})
  })
  await page.route('**/v1/matter/owner-chat/work',r=>r.fulfill({json:{references:[{id:'work:aabbccdd',matterId:'aabbccdd',messageId:'source2',kind:'task',title:'检查备份',createdAt:2,detailRoute:'/v1/matter?id=aabbccdd'}],results:[{id:'result:stage1',matterId:'aabbccdd',turnId:'stage1',messageId:'source2',text:'这一阶段已经核对完毕',createdAt:3}]}}))
  await page.route('**/v1/matter/owner-chat/events**',r=>r.fulfill({json:{running:stopped?null:{turnId:'owner-turn',runId:null},events:stopped?[]:[{id:'item:one',turnId:'owner-turn',cursor:1,kind:'agent_message',text:'正在整理结果',createdAt:4}],cursor:1}}))
  await page.route('**/v1/matter/owner-chat/stop',r=>{stops.push(r.request().postDataJSON());stopped=true;return r.fulfill({json:{stopped:true}})})
  await page.goto(shimUrl,{waitUntil:'domcontentloaded'})
  await expect(page.locator('#converse-scroll')).toContainText('这一阶段已经核对完毕')
  await expect(page.locator('#converse-scroll')).toContainText('正在整理结果')
  await page.locator('#converse-stop').click();expect(stops).toEqual([])
  await page.locator('#converse-stop').click();await expect.poll(()=>stops).toEqual([{turnId:'owner-turn'}])
  await page.locator('.conversation-add summary').click();await page.locator('.conversation-add').getByRole('button',{name:'搜索对话',exact:true}).click();await page.locator('#converse-search-input').fill('更早');await page.locator('#converse-search-input').press('Enter')
  await page.getByRole('button',{name:'回到原消息',exact:true}).click()
  await expect(page.locator('#converse-scroll')).toContainText('更早的原消息位置')
  await expect(page.locator('[data-matter-id="aabbccdd"]')).toHaveCount(1)
  await expect(page.locator('#converse-scroll').getByText('这一阶段已经核对完毕',{exact:true})).toHaveCount(1)
})

test('overlapping historical anchors retain the forward gap until they join the latest window',async({page,shimUrl})=>{
  const row=(id:string,at:number)=>({messageId:id,kind:'text',text:id,createdAt:at})
  const forward:string[]=[]
  await page.route('**/v1/matter/owner-chat/window**',r=>{
    const q=new URL(r.request().url()).searchParams
    if(q.has('after'))forward.push(q.get('after')!)
    return r.fulfill({json:q.has('anchor')||q.has('q')?{messages:[row('old1',1),row('old2',2)],anchor:q.get('anchor'),earlier:null,later:'old2'}:{messages:[row('latest',100)],anchor:null,earlier:null,later:null}})
  })
  await page.goto(shimUrl,{waitUntil:'domcontentloaded'})
  await expect(page.locator('#converse-scroll')).toContainText('latest')
  await page.locator('.conversation-add summary').click();await page.locator('.conversation-add').getByRole('button',{name:'搜索对话',exact:true}).click();await page.locator('#converse-search-input').fill('old');await page.locator('#converse-search-input').press('Enter')
  await page.locator('[data-locate-message="old1"]').click();await expect(page.locator('#converse-later')).toBeVisible()
  await page.locator('.conversation-add summary').click();await page.locator('.conversation-add').getByRole('button',{name:'搜索对话',exact:true}).click();await page.locator('#converse-search-input').fill('old2');await page.locator('#converse-search-input').press('Enter')
  await page.locator('[data-locate-message="old2"]').click();await expect(page.locator('#converse-later')).toBeVisible()
  await page.locator('#converse-later').click();await expect.poll(()=>forward).toEqual(['old2'])
  await expect(page.locator('#converse-later')).toBeHidden()
})

test('T6: owner manages topics and marks a recalled entry wrong inside the existing bubble',async({page,shimUrl})=>{
  const writes:Array<{action:string;body:unknown}>=[]
  let title='服务器',wrong=false
  await page.route('**/v1/memory/topics/detail?*',route=>route.fulfill({json:{topic:{...topic('backup'),title},entries:wrong?[]:[{id:'e1',line:'每周核验一次',body:'备份留在本地。',source:'主人',updatedTs:'2026-11-06T00:00:00Z',recalled:true,status:'live'}],matters:[],messages:[],pages:{entries:{total:wrong?0:1,nextCursor:null},matters:{total:0,nextCursor:null},messages:{total:0,nextCursor:null}},revision:wrong?'3':'2'}}))
  await page.route(/\/v1\/memory\/topics\/(rename|merge|delete|entry\/wrong)$/,async route=>{
    const action=new URL(route.request().url()).pathname.split('/topics/')[1]!,body=route.request().postDataJSON()
    writes.push({action,body})
    if(action==='rename')title=body.title
    if(action==='entry/wrong')wrong=true
    await route.fulfill({json:{ok:true}})
  })
  await page.goto(shimUrl);await clickNav(page,'memory')
  const panel=page.locator('.conversation-topic-panel')
  const open=async()=>{await page.locator('.conversation-topics').getByRole('button',{name:/^服务器(?:，|$)/}).click();await expect(panel).toBeVisible()}
  await open()
  await panel.locator('details[data-entry-id="e1"] summary').click()
  await panel.getByRole('button',{name:'这条不对',exact:true}).click()
  await expect.poll(()=>writes.at(-1)).toEqual({action:'entry/wrong',body:{id:'e1'}})
  await expect(panel.locator('[data-entry-id="e1"]')).toHaveCount(0)
  await panel.getByText('管理话题',{exact:true}).click()
  await panel.getByRole('textbox',{name:'话题名称'}).fill('家中备份')
  await panel.getByRole('button',{name:'改名',exact:true}).click()
  await expect.poll(()=>writes.at(-1)).toEqual({action:'rename',body:{id:'backup',title:'家中备份'}})
  await expect(panel.getByRole('heading',{level:2})).toHaveText('家中备份')
  // 改名后「管理话题」保持展开，可以接着并到别的话题
  await expect(panel.locator('details[data-topic-manage]')).toHaveAttribute('open','')
  await panel.getByRole('combobox',{name:'并到哪个话题'}).selectOption('travel')
  await panel.getByRole('button',{name:'并到…',exact:true}).click()
  await expect.poll(()=>writes.at(-1)).toEqual({action:'merge',body:{id:'backup',into:'travel'}})
  await expect(panel).toBeHidden()
  await open()
  await panel.getByText('管理话题',{exact:true}).click()
  await panel.getByText('删话题',{exact:true}).click()
  await expect(panel.getByText('删除这个话题和记下的内容？',{exact:true})).toBeVisible()
  await panel.getByRole('button',{name:'确认删除',exact:true}).click()
  await expect.poll(()=>writes.at(-1)).toEqual({action:'delete',body:{id:'backup'}})
  await expect(panel).toBeHidden()
  await clickNav(page,'overview');await expect(page.locator('#converse-input')).toBeVisible()
})


test('project topics show one priority mark, complete reader counts, and original session details',async({page,shimUrl})=>{
 let allowed=false
 await page.route('**/v1/workbench/task?*',r=>r.fulfill({json:{task,runId:'run1',events:[],artifacts:[],permissions:allowed?[]:[{id:'permission-backup',taskId:task.id,tool:'Read',description:'需要读取备份文件夹',createdAt:1}],questions:[]}}))
 await page.route('**/v1/matter/permission',r=>{expect(r.request().postDataJSON()).toMatchObject({id:task.id,requestId:'permission-backup',decision:'allow'});allowed=true;return r.fulfill({json:{ok:true}})})

 await page.goto(shimUrl);await clickNav(page,'memory')
 const topics=page.locator('.conversation-topics')
 const backup=topics.getByRole('button',{name:'服务器，1 个等你，2 个在跑，1 个做完未看',exact:true})
 await expect(backup.locator('[data-topic-activity="waiting"]')).toHaveText('1')
 await expect(topics.locator('[data-topic-id="travel"] [data-topic-activity="running"]')).toHaveText('1')
 await expect(topics.locator('[data-topic-id="food"] [data-topic-activity="unread"]')).toHaveText('1')
 await expect(topics.locator('[data-topic-id="books"] [data-topic-activity]')).toHaveCount(0)
 const waiting=backup.locator('[data-topic-activity] i'),running=topics.locator('[data-topic-id="travel"] i'),unread=topics.locator('[data-topic-id="food"] i')
 await expect(waiting).toHaveCSS('background-color','rgb(79, 107, 79)')
 await expect(waiting).toHaveCSS('width','7px');await expect(waiting).toHaveCSS('height','7px')
 await expect(running).toHaveCSS('background-color','rgb(112, 102, 93)')
 await expect(running).toHaveCSS('width','5px');await expect(running).toHaveCSS('height','5px')
 await expect(unread).toHaveCSS('width','10px');await expect(unread).toHaveCSS('height','1px')

 await backup.click()
 const panel=page.locator('.conversation-topic-panel')
 await expect(panel).toContainText('这个项目的会话')
 await expect(panel.locator('[data-project-session="aabbccdd"]')).toContainText('等你批准 · Read')
 await expect(panel.locator('[data-project-session="aabbccdd"]')).not.toContainText('需要读取备份文件夹')
 await expect(panel.locator('[data-agent="codex"]')).toBeVisible()
 await expect(panel.locator('[data-project-session="aabbccdd"]')).toContainText('Codex')
 await expect(panel).not.toContainText('2026-11-06T00:00:00Z')
 expect(await panel.evaluate(el=>el.textContent!.indexOf('回应')<el.textContent!.indexOf('家里的服务与备份'))).toBe(true)
 await expect(panel.locator('[data-project-respond="aabbccdd"]')).toBeVisible()
 const replied=panel.locator('[data-project-session="b0b0cafe"]')
 await expect(replied).toContainText('答完了')
 await expect(replied).toContainText('10 分钟前')
 await expect(panel.locator('[data-project-respond="b0b0cafe"]')).toHaveCount(0)
 expect(await panel.evaluate(el=>el.textContent!.indexOf('家里的服务与备份')<el.textContent!.indexOf('答完了'))).toBe(true)
 await panel.locator('[data-project-session="aabbccdd"]').click()
 await expect(page.locator('.wb-task-head h2')).toHaveText('检查备份')
 await expect(page.locator('.workbench-pane')).toContainText('需要读取备份文件夹')
 await page.locator('[data-action="allow-permission"][data-request-id="permission-backup"]').click()
 await expect.poll(()=>allowed).toBe(true)
})


test('topic-only subscription failure hides old counts before opening a panel',async({page,shimUrl},info)=>{
  let subscription:import('@playwright/test').Route|undefined
  await page.route('**/v1/subscribe/topics?*',route=>{subscription=route})
  await page.goto(shimUrl);await clickNav(page,'memory')
  const row=page.locator('[data-topic-id="backup"]')
  await expect(row).toHaveAttribute('aria-label',/1 个等你，2 个在跑/)
  await expect.poll(()=>!!subscription).toBe(true)
  await subscription!.fulfill({status:503,json:{error:'topics_unavailable'}})
  await expect(row).toContainText('未同步')
  await expect(row).toHaveAttribute('aria-label','服务器，尚未同步')
  await expect(page.locator('.conversation-topics [data-topic-activity]')).toHaveCount(0)
  await expect(page.locator('.conversation-topic-panel')).toBeHidden()
  await clickNav(page,'overview');await expect(page.locator('#converse-input')).toBeVisible()
  await page.screenshot({path:join(info.outputDir,'topics-unsynced.png')})
})

test('six replied terminal sessions leave the project quiet and remain ordinary recent steps',async({page,shimUrl},info)=>{
 const ranu={...topic('books'),id:'ranu',title:'ranu',matterSummary:{waiting:0,running:0,total:6}}
 const matters=Array.from({length:6},(_,i)=>({id:`terminal-${i}`,title:`终端 ${i+1}`,state:'open',session:{id:`terminal-${i}`,kind:'terminal',title:`终端 ${i+1}`,executor:'claude',displayName:'Claude',activity:'idle',latestStep:'答完了',updatedAt:Date.now()-600000-i*86400000,requestId:null}}))
 await page.route('**/v1/memory/topics?*',r=>r.fulfill({json:{topics:[ranu],nextCursor:null,revision:'quiet'}}))
 await page.route('**/v1/memory/topics/detail?*',r=>r.fulfill({json:{topic:ranu,entries:[],matters,messages:[],pages:{entries:{total:0,nextCursor:null},matters:{total:6,nextCursor:null},messages:{total:0,nextCursor:null}},revision:'quiet'}}))
 await page.goto(shimUrl);await clickNav(page,'memory')
 const button=page.locator('.conversation-topics').getByRole('button',{name:'ranu',exact:true})
 await expect(button.locator('[data-topic-activity]')).toHaveCount(0)
 await button.click()
 const panel=page.locator('.conversation-topic-panel')
 await expect(panel.locator('[data-project-session]')).toHaveCount(6)
 await expect(panel.locator('[data-project-respond]')).toHaveCount(0)
 await expect(panel.locator('[data-project-session="terminal-0"]')).toContainText('答完了')
 await expect(panel.locator('[data-project-session="terminal-0"]')).toContainText('10 分钟前')
 expect(await panel.evaluate(el=>el.textContent!.indexOf('家里的服务与备份')<el.textContent!.indexOf('答完了'))).toBe(true)
 await page.screenshot({path:join(info.outputDir,'topics-waiting-ranu-quiet.png')})
})

// Phone page renders who answered per reply: executor glyph for agent replies, plain CC otherwise.
test('PWA shows the answering executor per reply and keeps CC replies unmarked', async ({ page, shimUrl }) => {
  const { readJsonFile } = await import('../../../src/lib/read-json-file')
  const { fillMobileTemplate, inlineScriptJson } = await import('../../../src/features/phone/mobile-page-template')
  const { fileURLToPath } = await import('node:url')
  const errors: string[] = []; page.on('pageerror', e => errors.push(e.message))
  const art = readJsonFile<{ lit: { base64: string }; unlit: { base64: string } }>(fileURLToPath(new URL('../../../src/features/phone/mobile-presence-art.json', import.meta.url)))
  const mobilePage = readJsonFile<{ phone: string }>(fileURLToPath(new URL('../../../src/features/phone/mobile-page.generated.json', import.meta.url)))
  const messages = [
    { id: 'me1', role: 'me', text: '让 Codex 回答：备份几点跑？', at: 1 },
    { id: 'codex1', role: 'cc', text: '每天凌晨三点。', at: 2, speaker: 'agent', provider: 'codex' },
    { id: 'claude1', role: 'cc', text: '我这边看到的也是三点。', at: 3, speaker: 'agent', provider: 'claude' },
    { id: 'svc1', role: 'cc', text: '自定义服务的回答。', at: 4, speaker: 'agent', provider: 'openai' },
    { id: 'cc1', role: 'cc', text: '好的，记下了。', at: 5, speaker: 'cc', provider: 'claude' },
    { id: 'notice1', role: 'cc', text: '已切回 CC。', at: 6, speaker: 'notice', provider: 'codex' },
  ]
  await page.route(`${shimUrl}/**`, route => {
    const path = new URL(route.request().url()).pathname
    if (path === '/m') return route.fulfill({ contentType: 'text/html', body: fillMobileTemplate(mobilePage.phone, { TOKEN_JSON: inlineScriptJson('dDEVICE'), REMOTE_JSON: inlineScriptJson(null) }) })
    if (path === '/m/sw.js') return route.fulfill({ contentType: 'application/javascript', body: '' })
    if (path === '/v1/home') return route.fulfill({ json: { ok: true, synced_at: new Date().toISOString(), presence: { presence: 'ok', activity: { kind: 'idle', label: '' } }, work: { focus: null, partial: false } } })
    if (path === '/v1/phone/art/presence') return route.fulfill({ json: { ok: true, mime: 'image/png', lit: art.lit.base64, unlit: art.unlit.base64 } })
    if (path === '/v1/matters') return route.fulfill({ json: { matters: [], nextCursor: null } })
    if (path === '/v1/matter/owner-chat/page') return route.fulfill({ json: { ok: true, conversation: 'v1', matterId: 'owner', messages, hasMore: false, pending: null } })
    if (path === '/v1/matter/owner-chat/model') return route.fulfill({ json: { ok: true, providers: [{ id: 'claude', name: 'Claude' }, { id: 'codex', name: 'Codex' }, { id: 'openai', name: '自定义 AI 服务' }], provider: 'claude', model: 'm' } })
    if (path === '/v1/matter/owner-chat/events') return route.fulfill({ json: { running: null, cursor: 1, events: [] } })
    return route.fulfill({ status: 404, json: { ok: false } })
  })
  await page.setViewportSize({ width: 390, height: 844 }); await page.goto(`${shimUrl}/m`)
  await expect(page.locator('#message-codex1')).toBeVisible()
  for (const [id, name, agent] of [['codex1', 'Codex', 'codex'], ['claude1', 'Claude', 'claude']] as const) {
    const mark = page.locator(`#message-${id} .chat-reply-avatar`)
    await expect(mark).toHaveCount(1); await expect(mark).toHaveAttribute('aria-label', name)
    await expect(mark.locator('.th-agent')).toHaveAttribute('data-agent', agent)
    await expect(page.locator(`#message-${id} small`)).not.toContainText('CC')
    const box = await mark.boundingBox(); expect(box && box.width > 8 && box.width <= 28 && box.height <= 28).toBe(true)
  }
  await expect(page.locator('#message-svc1 .chat-reply-avatar')).toHaveAttribute('aria-label', '自定义 AI 服务')
  for (const id of ['me1', 'cc1', 'notice1']) await expect(page.locator(`#message-${id} .chat-reply-avatar`)).toHaveCount(0)
  await expect(page.locator('#message-cc1 small')).toContainText('CC')
  const out = process.env.WECHAT_CC_DESIGN_SHOTS
  if (out) await page.screenshot({ path: join(out, 'pwa-reply-avatars.png') })
  expect(errors).toEqual([])
})

test('reply attribution keeps one named shared avatar per reply at expanded and compact desktop widths',async({page,shimUrl},info)=>{
  let currentProvider='claude'
  const message=(id:string,text:string,meta:Record<string,unknown>={})=>({messageId:id,kind:'text',text,createdAt:1,source:'desktop',...meta})
  const messages=[
    message('claude','Claude 直接答',{speaker:'agent',provider:'claude'}),
    message('codex','Codex 接着答',{speaker:'agent',provider:'codex'}),
    message('gateway','网关直接答',{speaker:'agent',provider:'openai',model:'claude-test'}),
    message('cc','CC 自己组织的回复',{speaker:'cc',provider:'claude'}),
    message('notice','这一轮的通知',{speaker:'notice',provider:'codex'}),
    message('old','没有来源的旧消息'),
  ]
  await page.route('**/v1/matter/owner-chat/window**',r=>r.fulfill({json:{messages,earlier:null,later:null,anchor:null}}))
  await page.route('**/v1/matter/owner-chat/model',r=>r.fulfill({json:{ok:true,provider:currentProvider,model:null,providers:[{id:'claude',name:'Claude'},{id:'codex',name:'Codex'},{id:'openai',name:'我的网关'}]}}))
  await page.route('**/v1/workbench/task?*',r=>r.fulfill({json:{task,events:messages.map((m,i)=>({...m,id:i+1,taskId:task.id})),artifacts:[],permissions:[],questions:[]}}))
  const row=(text:string)=>page.locator('#converse-scroll .converse-msg').filter({hasText:text})
  const checkSources=async()=>{
    for(const [text,id,name] of [['Claude 直接答','claude','Claude'],['Codex 接着答','codex','Codex'],['网关直接答','service','我的网关']]){
      const reply=row(text!),avatar=reply.locator('.th-agents[role="img"]')
      await expect(reply.locator('.th-agent')).toHaveCount(1)
      await expect(avatar).toHaveAttribute('aria-label',name!);await expect(avatar).toHaveAttribute('title',name!)
      await expect(avatar.locator('.th-agent')).toHaveAttribute('data-agent',id!)
      await expect(reply).toHaveAttribute('aria-label',name!)
    }
    await expect(row('网关直接答').locator('.th-agent svg')).toHaveCount(0)
    for(const text of ['CC 自己组织的回复','这一轮的通知','没有来源的旧消息'])await expect(row(text).locator('.th-agent')).toHaveCount(0)
    await expect(row('CC 自己组织的回复')).toHaveAttribute('aria-label','CC')
  }
  for(const width of [1280,760]){
    await page.setViewportSize({width,height:844});await page.goto(shimUrl)
    await checkSources()
    const notice = row('这一轮的通知')
    await expect(notice).toHaveAttribute('aria-label', '通知')
    if (width === 1280) {
      await expect(notice.locator('.converse-bubble')).toHaveCSS('font-size', '12px')
      await expect(notice.locator('.converse-bubble')).toHaveCSS('text-align', 'center')
      await expect(notice.locator('.voice-replay-btn')).toBeHidden()
      const reply = row('Claude 直接答')
      const mark = reply.locator('.th-agent')
      const body = reply.locator('.converse-bubble')
      await expect(mark).toHaveCSS('width', '14px')
      await expect(mark).toHaveCSS('height', '14px')
      const [avatarBox, bodyBox] = await Promise.all([mark.boundingBox(), body.boundingBox()])
      expect(avatarBox!.x + avatarBox!.width).toBeLessThan(bodyBox!.x)
      expect(avatarBox!.y - bodyBox!.y).toBeGreaterThanOrEqual(0)
      expect(avatarBox!.y + avatarBox!.height - bodyBox!.y).toBeLessThan(26.25)
    }
    expect(await page.locator('#converse-scroll').evaluate(root=>{
      const bounds=root.getBoundingClientRect()
      return [...root.querySelectorAll('.converse-msg')].every(row=>{const box=row.getBoundingClientRect();return box.left>=bounds.left-1&&box.right<=bounds.right+1&&row.scrollWidth<=row.clientWidth+1})
    })).toBe(true)
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true)
    await page.screenshot({path:join(info.outputDir,`reply-avatars-${width}.png`)})
    await answerPlace(page,'backup')
    const matter=page.locator('.workbench-pane')
    await expect(matter).toBeVisible()
    for(const [text,id,name] of [['Claude 直接答','claude','Claude'],['Codex 接着答','codex','Codex'],['网关直接答','service','我的网关']]){
      const reply=matter.locator('.wb-message').filter({hasText:text!})
      await expect(reply.locator('.th-agent')).toHaveCount(1)
      await expect(reply.locator('.th-agents')).toHaveAttribute('aria-label',name!)
      await expect(reply.locator('.th-agent')).toHaveAttribute('data-agent',id!)
    }
    expect(await matter.locator('.wb-dialogue').evaluate(root=>[...root.querySelectorAll('.wb-message')].every(row=>row.scrollWidth<=row.clientWidth+1))).toBe(true)
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true)
    if (width === 760) await page.locator('#desk-rail-toggle').click()
    await clickNav(page,'overview')
  }
  currentProvider='codex';await page.reload();await checkSources()
})

// 话题当骨架 3b/3c/行 的设计出图:只有设了 WECHAT_CC_DESIGN_SHOTS 才跑(mini 的浏览器道),CI 跳过。
const SHOTS = process.env.WECHAT_CC_DESIGN_SHOTS
test('出图 · 地方里的问题、话题行和「原来叫」', async ({ page, shimUrl }) => {
  test.skip(!SHOTS, 'set WECHAT_CC_DESIGN_SHOTS=<dir> to capture design screenshots')
  const question = { id: 3, text: '这是 1in8b 吗?', choices: [
    { answer: 'yes_rename', label: '是,以后叫 lifelot' }, { answer: 'yes', label: '是,还叫 1in8b' },
    { answer: 'no', label: '不是' }, { answer: 'later', label: '先不管' }] }
  await routePlaces(page, [
    askingPlace('backup', task.id),
    placeItem('lifelot', { moving: false, status: 'done', question, updatedAt: Date.now() - 3_600_000 }),
    placeItem('melu', { moving: false, status: 'done', formerly: 'melu-app', updatedAt: Date.now() - 3_600_000 }),
    placeItem('NateGu公司', { moving: false, status: 'done', opensTopic: 'backup', line: 'Stripe 真卡退款测试的手续费由公司承担', updatedAt: Date.now() - 7_200_000 }),
    placeItem('AI Meter', { moving: false, status: 'done', opensTopic: 'travel', line: '修好 Gemini 多账号', updatedAt: Date.now() - 86_400_000 }),
  ])
  for (const width of [1280, 640]) {
    await page.setViewportSize({ width, height: 820 })
    await page.goto(shimUrl)
    await expect(page.locator('main.dashboard')).toBeVisible({ timeout: 10_000 })
    if (!(await page.locator('#dash-global-rail button[data-pane="memory"]').isVisible())) await page.locator('#desk-rail-toggle').click()
    if (width === 1280) await expect(placeRow(page, 'lifelot').getByRole('group', { name: '这是 1in8b 吗?' })).toBeVisible()
    await page.waitForTimeout(700)
    await page.screenshot({ path: join(SHOTS!, `topics-places-${width}.png`) })
  }
})

test('出图 · 话题详情里「合并过的」和「文件夹」', async ({ page, shimUrl }) => {
  test.skip(!SHOTS, 'set WECHAT_CC_DESIGN_SHOTS=<dir> to capture design screenshots')
  await page.route('**/v1/memory/topics/detail?*', r => r.fulfill({ json: {
    topic: topic('backup'),
    entries: [{ id: 'e1', line: '每周核验一次', body: '备份留在本地。', source: '主人', updatedTs: '2026-11-06T00:00:00Z', recalled: false, status: 'live' }],
    matters: [], messages: [],
    pages: { entries: { total: 1, nextCursor: null }, matters: { total: 0, nextCursor: null }, messages: { total: 0, nextCursor: null } },
    revision: '2',
    merges: [{ id: 7, title: '家里服务器', at: Date.parse('2026-12-20T08:00:00Z'), how: 'auto' }, { id: 5, title: 'NAS', at: Date.parse('2026-12-18T08:00:00Z'), how: 'owner' }],
    folders: [{ root: '/Users/x/Documents/home-server', name: 'home-server' }, { root: '/Users/x/Documents/client/backup', name: 'backup' }, { root: '/Users/x/Documents/personal/backup', name: 'backup' }],
  } }))
  for (const width of [1440, 640]) {
    await page.setViewportSize({ width, height: 900 })
    await page.goto(shimUrl)
    // 窄窗口左栏收着:先展开(和主人在窄窗口里的路径一样)
    await expect(page.locator('main.dashboard')).toBeVisible({ timeout: 10_000 })
    if (!(await page.locator('#dash-global-rail button[data-pane="memory"]').isVisible())) await page.locator('#desk-rail-toggle').click()
    await clickNav(page, 'memory')
    await page.locator('#memory-topics .conversation-topics').getByRole('button', { name: /^服务器(?:，|$)/ }).click()
    const panel = page.locator('.conversation-topic-panel')
    await panel.getByText('管理话题', { exact: true }).click()
    await expect(panel.locator('[data-topic-merge]')).toHaveCount(2)
    await expect(panel.locator('[data-topic-folder]')).toHaveCount(3)
    await panel.locator('[data-topic-folder]').last().scrollIntoViewIfNeeded()
    await page.waitForTimeout(700)
    await page.screenshot({ path: join(SHOTS!, `topics-corrections-${width}.png`) })
  }
})
