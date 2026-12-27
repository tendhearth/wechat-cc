import { join } from 'node:path'
import { mkdir } from 'node:fs/promises'
import { test, expect, clickNav, reveal } from './fixtures'
import { askingPlace,placeRow,rosterItem,routePlaces,routeRoster } from './roster-fixture'
import { secondaryFixtures } from './secondary-fixtures'

const task={id:'aabbccdd',title:'检查备份',path:'/offline/backup',providerId:'codex',status:'running',createdAt:1,updatedAt:2,error:null,pendingPermissionCount:1,pendingQuestionCount:0}
const topic=(id:string)=>({id,title:id==='backup'?'服务器':`旧话题 ${id}`,description:'家里的服务与备份',summary:'正在核对备份',bubbleState:'closed',lastRecalledAt:null,lastOpenedByOwnerAt:null,activityRevision:1,activity:id==='backup'?{waiting:1,running:2,unread:1,lastActiveAt:1793923200000}:id==='travel'?{waiting:0,running:1,unread:0,lastActiveAt:1793923100000}:id==='food'?{waiting:0,running:0,unread:1,lastActiveAt:1793923000000}:{waiting:0,running:0,unread:0,lastActiveAt:null},matterSummary:{waiting:1,running:0,total:1}})
test.beforeEach(async({page,shim})=>{
  await routeRoster(page,[rosterItem(task.id,task.title)])
  await routePlaces(page,[askingPlace('backup',task.id,'检查备份要你定')])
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
  await page.route('**/v1/workbench/task?*',r=>r.fulfill({json:{task,runId:'run1',events:[{id:'1',taskId:task.id,kind:'user',text:'请检查这周备份，告诉我哪些文件已经核验。',createdAt:1},{id:'2',taskId:task.id,kind:'tool_call',text:'核对本地文件',runId:'run1',createdAt:2,activity:{id:'read1',type:'read',status:'running',label:'核对本地文件'}},{id:'3',taskId:task.id,kind:'text',text:'正在核对文件，已保存本轮检查记录。',createdAt:3}],artifacts:[],permissions:[],questions:[]}}))
  await page.route('**/v1/memory/topics?*',r=>r.fulfill({json:{topics:['backup','travel','food','books','garden','letters'].map(topic),nextCursor:null,revision:'1'}}))
  await page.route('**/v1/memory/topics/open',r=>r.fulfill({json:{id:r.request().postDataJSON().id,bubbleState:'open',revision:'2'}}))
  await page.route('**/v1/memory/topics/detail?*',r=>r.fulfill({json:{topic:topic('backup'),entries:[{id:'e1',line:'每周核验一次',body:'备份留在本地。',source:'主人',updatedTs:'2026-11-06T00:00:00Z',recalled:true,status:'live'}],matters:[{id:task.id,title:task.title,state:'waiting',session:{id:task.id,kind:'task',title:task.title,executor:'codex',displayName:'Codex',activity:'waiting',latestStep:'等你批准 · Read',updatedAt:1793923200000,requestId:'permission-backup'}}],messages:[{id:'source2',speaker:'cc',ts:'2026-11-06T00:00:00Z',excerpt:'正在核对备份。',source:'recall'}],pages:{entries:{total:1,nextCursor:null},matters:{total:1,nextCursor:null},messages:{total:1,nextCursor:null}},revision:'2'}}))
  await page.route('**/v1/subscribe/topics?*',r=>r.fulfill({json:{revision:'2',recentIds:['backup'],openIds:['backup'],hasMoreOpen:false}}))
})

// Shared capture harness: identical for the baseline and candidate product archives.
// Only captures synthetic data; new-contract assertions live in t5-conversation.spec.ts.
test('design unification captures the four owner-approved surfaces', async ({page,shimUrl}) => {
  const out=process.env.WECHAT_CC_DESIGN_SHOTS
  test.skip(!out,'Only the mini browser lab sets the output directory')
  await mkdir(out!,{recursive:true})
  const phase=process.env.CC_UI_CAPTURE_PHASE
  expect(['before','after']).toContain(phase)
  await page.setViewportSize({width:1280,height:900})
  await page.goto(shimUrl)
  await expect(page.locator('#converse-scroll')).toContainText('那台机器后来怎么样了？')
  await page.locator('#converse-input').fill('还没发出的草稿')
  await page.screenshot({path:join(out!,`desktop-conversation-${phase}.png`)})
  await expect(page.locator('#places-root .place[data-waiting="true"]')).toHaveCount(1)
  const row=placeRow(page,'backup')
  await expect(row).toContainText('检查备份要你定')
  await row.screenshot({path:join(out!,`desktop-home-row-${phase}.png`)})
  await clickNav(page,'memory')
  await page.getByTestId('memory-tab-topics').click()
  await page.getByTestId('topic-backup').click()
  const panel=page.getByTestId('topic-sheet')
  await expect(panel).toContainText('这次想起')
  await page.screenshot({path:join(out!,`desktop-topic-${phase}.png`)})
  await page.setViewportSize({width:390,height:844})
  await page.screenshot({path:join(out!,`desktop-topic-narrow-${phase}.png`)})
  await page.setViewportSize({width:1280,height:900})
  await page.getByTestId('topic-session-aabbccdd').click()
  const rosterTitle = page.locator('#roster-dock .roster-direct-heading h2:visible').filter({ hasText: /^检查备份$/ })
  // A matter linked to a place opens that place's thread in the current layout.
  const matterTitle = page.locator('#thing-thread #thing-name:visible').filter({ hasText: /^backup$/ })
  await expect((phase === 'after' ? matterTitle.or(rosterTitle) : rosterTitle).first()).toBeVisible()
  await expect(page.locator('.wb-dialogue')).toContainText('正在核对文件')
  await page.screenshot({path:join(out!,`desktop-matter-${phase}.png`)})
  await expect(page.locator('#converse-input')).toHaveValue('还没发出的草稿')
})

test('design fixes keep toolbar semantics, final identity dimensions and current activity',async({page,shimUrl})=>{
 test.skip(process.env.CC_UI_CAPTURE_PHASE!=='after','Candidate contract only')
 await page.goto(shimUrl)
 const summary=page.locator('.conversation-add > summary')
 await expect(summary).toBeVisible()
 expect(await summary.evaluate(el=>getComputedStyle(el).listStyleType)).toBe('none')
 const more=page.locator('.topbar-more > summary')
 expect(await more.evaluate(el=>getComputedStyle(el).listStyleType)).toBe('none')
 for(const control of [summary,more]){
  await control.focus();await page.keyboard.press('Enter')
  await expect(control.locator('..')).toHaveAttribute('open','')
  expect(await control.evaluate(el=>getComputedStyle(el).outlineStyle)).toBe('solid')
  await page.keyboard.press('Space');await expect(control.locator('..')).not.toHaveAttribute('open','')
 }
 await expect(page.locator('#places-root .place[data-waiting="true"]')).toHaveCount(1)
 await page.evaluate(()=>{document.documentElement.style.setProperty('--th-identity-header-target','53px');document.documentElement.style.setProperty('--th-identity-header-image','37px')})
 const figure=page.locator('#topbar-cc .topbar-figure')
 const size=await figure.evaluate(el=>el.closest('[data-desk-wide]') ? '46px' : '48px')
 await expect(figure).toHaveCSS('width',size)
 await expect(figure).toHaveCSS('height',size)
 await expect(figure.locator('img').first()).toHaveCSS('width',size)
 await expect(figure.locator('img').first()).toHaveCSS('height',size)
 await page.evaluate(()=>{document.documentElement.style.removeProperty('--th-identity-header-target');document.documentElement.style.removeProperty('--th-identity-header-image')})
 await clickNav(page,'memory')
 await page.getByTestId('memory-tab-topics').click()
 await page.getByTestId('topic-backup').click()
 await page.getByTestId('topic-session-aabbccdd').click()
 await expect(page.locator('.wb-dialogue')).toContainText('正在核对文件')
 await expect(page.locator('.wb-activity-now')).toHaveText('核对本地文件')
})


test('B3 captures settings, connections, and the way they fold',async({page,shimUrl})=>{
 const out=process.env.WECHAT_CC_DESIGN_SHOTS
 test.skip(!out,'Only the mini browser lab sets the output directory')
 await mkdir(out!,{recursive:true})
 const phase=process.env.CC_UI_CAPTURE_PHASE
 await secondaryFixtures(page)
 await page.route(/\/v1\/connections(?:\?.*)?$/,r=>r.fulfill({json:{generatedAt:Date.now(),computers:[{id:'home',label:'家里的电脑（合成示例）',online:true,since:null,version:null}],sources:[{id:'knowledge',kind:'knowledge',name:'知识库',state:'ready',latestAt:null,syncedAt:null}],capabilities:[{id:'a',name:'读本机文件',state:'ok',code:'test',reason:'可用'},{id:'b',name:'图片',state:'fallback',code:'test',reason:'暂时用备用方式'},{id:'c',name:'终端会话',state:'needs_you',code:'test',reason:'需要在电脑上接上'},{id:'d',name:'语音',state:'off',code:'test',reason:'没有开启'}],recent:[],outputs:[]}}))
 await page.setViewportSize({width:1280,height:900})
 await page.goto(shimUrl)
 await reveal(page,'#autostart-toggle')
 await expect(page.locator('#hero-headline')).not.toBeEmpty()
 await expect(page.locator('#settings-drawer')).toHaveCSS('transform','matrix(1, 0, 0, 1, 0, 0)')
 await page.screenshot({path:join(out!,`desktop-settings-${phase}.png`)})
 await reveal(page,'#dash-stop')
 await page.locator('#dash-stop').scrollIntoViewIfNeeded()
 if (phase==='after') await expect(page.locator('#dash-connection-options > summary .b3-disclosure-chevron')).toHaveCSS('transform','matrix(0, 1, -1, 0, 0, 0)')
 await page.screenshot({path:join(out!,`desktop-disconnect-confirm-${phase}.png`)})
 if(phase==='after') {
  await page.locator('#dash-stop-cancel').click()
  await expect(page.locator('#dash-connection-options')).not.toHaveAttribute('open','')
 } else await page.locator('#dash-connection-options > summary').click()
 await reveal(page,'#settings-version')
 await page.screenshot({path:join(out!,`desktop-settings-bottom-${phase}.png`)})
 if(phase==='after') {
  await reveal(page,'#autostart-toggle')
  await expect(page.locator('#autostart-toggle').locator('..')).toHaveCSS('min-height','64px')
 }
 await page.locator('#settings-close').click()
 await page.locator('#dash-global-rail .cc-home-details > summary').click()
 await page.locator('#now-connections .nc-needs-you > summary').click()
 await page.locator('#now-connections .nc-diagnostics > summary').click()
 await expect(page.locator('.nc-capability:visible')).toHaveCount(4)
 await expect(page.locator('.nc-needs-you .nc-capability')).toHaveCount(1)
 await expect(page.locator('.nc-diagnostics .nc-source')).toContainText('知识库')
 await page.screenshot({path:join(out!,`desktop-connections-${phase}.png`)})
 await page.locator('#dash-global-rail .cc-home-details > summary').click()
})


test('B3 closeout keeps one full-row disclosure and the group hierarchy', async ({page, shimUrl}) => {
 test.skip(process.env.CC_UI_CAPTURE_PHASE !== 'after', 'Candidate closeout contract only')
 await secondaryFixtures(page)
 await page.setViewportSize({width:1280,height:900})
 await page.goto(shimUrl)
 await reveal(page, '#autostart-toggle')
 // 设置分区后每一行同一套字:「谁能找 CC」和「AI」两行的行名一样大。
 const groups = page.locator('#settings-ai > summary .settings-label')
 const people = page.locator('#settings-people > summary .settings-label')
 for (const property of ['font-size', 'line-height', 'font-weight']) {
  await expect(people).toHaveCSS(property, await groups.first().evaluate((el, name) => getComputedStyle(el).getPropertyValue(name), property))
 }
 const check = page.locator('.connection-checks > summary')
 await expect(check).toHaveCSS('list-style-type', 'none')
 await page.locator('#settings-tab-conn').click()
 await check.focus(); await page.keyboard.press('Enter')
 await expect(check.locator('..')).toHaveAttribute('open', '')
 await expect(check.locator('.b3-disclosure-chevron')).toHaveCSS('transform', 'matrix(0, 1, -1, 0, 0, 0)')
 await page.keyboard.press('Space')
 await expect(check.locator('..')).not.toHaveAttribute('open', '')
 await page.locator('#settings-close').click()
})
