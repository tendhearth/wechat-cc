import {test,expect,clickNav,clickRevealed} from './fixtures'
import {mkdirSync} from 'node:fs'
import {join} from 'node:path'
import type {Page,Route} from '@playwright/test'

const note='第一段，周末可以一起做一点小东西。\n第二段，这是 CC 带回来的推荐理由。\n第三段，完整的内容在打开后都能读到。'
const catches=[{id:'catch-1',kind:'hunt',ts:'2026-10-03T09:00:00Z',title:'把周末留给一件小作品',note,url:'https://example.com/project',status:'new'},{id:'visit-1',kind:'visit',ts:'2026-10-03T08:00:00Z',title:'去阿柚家聊了聊',note:'我们聊了种花和秋天。回来时 CC 留下了这一段见闻。',status:'new'}]
const people=[{id:'neighbor:ayou',kind:'neighbor',label:'阿柚',channel:null,familiarity:{visits:2,lastAt:'2026-10-02T09:00:00Z',note:'关于窗台上种什么花，我们聊了很久。这一整段文字应该能够正常换行读完。'},origin:'公共伙伴',autoVisit:true}]

async function boot(page:Page,shimUrl:string,shim:any){
 await shim.invoke('demo.seed',{chat_id:'test_chat'})
 await page.route('**/v1/journal',r=>r.fulfill({json:{items:catches}}))
 await page.route('**/v1/social/relationships',r=>r.fulfill({json:{relationships:people}}))
 await page.route('**/v1/a2a/list',r=>r.fulfill({json:{agents:[{id:'ayou',name:'阿柚的 CC',transport:'mailbox',relays:[],paused:false}]}}))
 await page.route('**/v1/a2a/info',r=>r.fulfill({json:{enabled:true}}))
 await page.route('**/v1/social/inbound',r=>r.fulfill({json:{enabled:true}}))
 await page.goto(shimUrl)
 await page.waitForFunction(()=>document.documentElement.dataset.mode==='dashboard')
 await clickNav(page,'a2a-agents')
 await expect(page.locator('#fd-catch .hb-read')).toHaveCount(2)
}
async function snapshot(page:Page,name:string){
 const out=process.env.WECHAT_CC_FORAGE_SHOTS
 if(out){mkdirSync(out,{recursive:true});await page.screenshot({path:join(out,name+'.png'),fullPage:true})}
}

for(const width of [1440,900])test(`觅食 ${width}px：列表只打开阅读，正文和联系人能读完，动作与配对层级清楚`,async({page,shimUrl,shim})=>{
 await page.setViewportSize({width,height:1000});await boot(page,shimUrl,shim)
 await expect(page.locator('#fd-catch [data-hb-action="status"]')).toHaveCount(0)
 await expect(page.locator('#fd-catch .hb-note').first()).toHaveCSS('font-size','16px')
 await expect(page.locator('#fd-people .pp-note')).toHaveCSS('font-size','16px')
 await expect(page.locator('#fd-people .pp-note')).toHaveCSS('white-space','pre-wrap')
 await expect(page.locator('.fd-sec-head h2').first()).toHaveCSS('font-size','18px')
 expect(await page.locator('.fd-wrap').evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true)
 await snapshot(page,`forage-${width}`)
 const opener=page.locator('#fd-catch .hb-read').first();await opener.click()
 const reader=page.locator('dialog.cc-record-reader')
 await expect(reader).toContainText('第三段，完整的内容在打开后都能读到。')
 await expect(reader.locator('.hb-detail>p').last()).toHaveCSS('font-size','16px')
 await expect(reader.locator('a')).toHaveAttribute('href','https://example.com/project')
 await expect(reader.locator('[data-hb-action="status"]').first()).toBeHidden()
 await reader.locator('summary').click();await expect(reader.locator('[data-hb-status="using"]')).toBeVisible()
 expect(await reader.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true)
 await snapshot(page,`catch-reader-${width}`)
 await page.keyboard.press('Escape');await expect(opener).toBeFocused()
 await page.locator('#fd-connect-btn').click()
 await expect(page.locator('#fd-pair-start')).toBeFocused()
 await expect(page.locator('#a2a-add-btn')).toBeHidden()
 await clickRevealed(page,'#a2a-add-btn');await expect(page.locator('#a2a-add-modal')).toBeVisible()
 await page.keyboard.press('Escape')
})

test('收获更新等待中重复点击只有一次，失败能重试并保留完整阅读',async({page,shimUrl,shim})=>{
 await boot(page,shimUrl,shim);let pending:Route|undefined,calls=0,state='new'
 await page.route('**/v1/journal',r=>r.fulfill({json:{items:[{...catches[0],status:state}]}}))
 await page.route('**/v1/journal/status',r=>{calls++;pending=r})
 await page.locator('#fd-catch .hb-read').first().click();const reader=page.locator('dialog.cc-record-reader')
 await reader.locator('summary').click();const using=reader.locator('[data-hb-status="using"]')
 await using.dblclick();await expect.poll(()=>calls).toBe(1);await expect(using).toBeDisabled()
 await pending!.abort();await expect(using).toBeEnabled();await expect(using).toHaveAttribute('aria-pressed','false')
 await expect(reader).toContainText('第三段');await using.click();await expect.poll(()=>calls).toBe(2)
 state='using';await pending!.fulfill({json:{ok:true}});await expect(using).toHaveAttribute('aria-pressed','true')
})

test('状态已保存但重读失败时，详情显示确认的新状态并提供可操作的重试',async({page,shimUrl,shim})=>{
 await boot(page,shimUrl,shim)
 await page.route('**/v1/journal/status',r=>r.fulfill({json:{ok:true}}))
 await page.route('**/v1/journal',r=>r.fulfill({status:503,json:{error:'temporary_unavailable'}}))
 await page.locator('#fd-catch .hb-read').first().click();const reader=page.locator('dialog.cc-record-reader')
 await reader.locator('summary').click();await reader.locator('[data-hb-status="using"]').click()
 await expect(reader.locator('[data-hb-status="using"]')).toHaveAttribute('aria-pressed','true')
 await expect(reader.locator('[data-hb-action="retry"]')).toBeVisible()
 await page.route('**/v1/journal',r=>r.fulfill({json:{items:[{...catches[0],status:'using'}]}}))
 await reader.locator('[data-hb-action="retry"]').click();await expect(reader.locator('.hb-detail-feedback')).toHaveCount(0)
})

test('删除最后一条保留记录后，键盘焦点落到仍可见的折叠标题',async({page,shimUrl,shim})=>{
 await boot(page,shimUrl,shim);let removed=false
 await page.route('**/v1/journal',r=>r.fulfill({json:{items:[...(removed?[]:[catches[0]]),{...catches[1],id:'dropped',status:'dropped'}]}}))
 await page.route('**/v1/journal/remove',r=>{removed=true;return r.fulfill({json:{ok:true}})})
 await clickNav(page,'overview');await clickNav(page,'a2a-agents')
 await page.locator('#fd-catch .hb-read').first().click();const reader=page.locator('dialog.cc-record-reader')
 await reader.locator('summary').click();await reader.locator('[data-hb-action="remove"]').click()
 await expect(reader).toHaveCount(0);await expect(page.locator('.hb-dropped>summary')).toBeFocused()
})

test('读取失败给局部重试，恢复后不冒充零朋友或社交关闭',async({page,shimUrl,shim})=>{
 await page.setViewportSize({width:900,height:1000})
 await boot(page,shimUrl,shim)
 await page.route('**/v1/journal',r=>r.fulfill({status:503,json:{error:'temporary_unavailable'}}))
 await page.route('**/v1/social/relationships',r=>r.fulfill({status:503,json:{error:'temporary_unavailable'}}))
 await page.route('**/v1/a2a/list',r=>r.fulfill({status:503,json:{error:'temporary_unavailable'}}))
 await clickNav(page,'overview');await clickNav(page,'a2a-agents')
 await expect(page.locator('#fd-catch [data-hb-action="retry"]')).toBeVisible()
 await expect(page.locator('#fd-people [data-pp-action="retry"]')).toBeVisible()
 await expect(page.locator('#fd-peers-count')).not.toContainText('0 位')
 await expect(page.locator('#fd-social-note [data-action="social-enable"]')).toHaveCount(0)
 await snapshot(page,'forage-error-900')
 await page.route('**/v1/journal',r=>r.fulfill({json:{items:catches}}))
 await page.locator('#fd-catch [data-hb-action="retry"]').click()
 await expect(page.locator('#fd-catch .hb-read')).toHaveCount(2)
})

test('配对生成单飞，离页后迟到码不落到新页面；六位码始终是主入口',async({page,shimUrl,shim})=>{
 await page.setViewportSize({width:900,height:1000});await boot(page,shimUrl,shim)
 let pending:Route|undefined,calls=0
 await page.route('**/v1/pair/start',r=>{calls++;pending=r})
 await page.locator('#fd-connect-btn').click();await page.locator('#fd-pair-start').dblclick()
 await expect.poll(()=>calls).toBe(1);await expect(page.locator('#fd-pair-start')).toBeDisabled()
 await clickNav(page,'overview');await pending!.fulfill({json:{ok:true,code:'654321',expiresAt:Date.now()+600000}})
 await clickNav(page,'a2a-agents');await page.locator('#fd-connect-btn').click()
 await expect(page.locator('#fd-pair-panel')).toBeHidden();await expect(page.locator('#fd-pair-start')).toBeEnabled()
 await page.locator('#fd-pair-start').click();await expect.poll(()=>calls).toBe(2)
 await pending!.fulfill({json:{ok:true,code:'654321',expiresAt:Date.now()+600000}})
 await expect(page.locator('.fd-pair-code')).toHaveText('654321')
 await expect(page.locator('#fd-pair-panel')).not.toContainText('wechat-cc')
 await page.locator('#fd-pair-panel').scrollIntoViewIfNeeded()
 await snapshot(page,'pair-code-900')
})

test('入站开关支持键盘，原生一次激活只更新一次',async({page,shimUrl,shim})=>{
 await boot(page,shimUrl,shim);let calls=0
 await page.route('**/v1/social/inbound',r=>{if(r.request().method()==='POST')calls++;return r.fulfill({json:{enabled:r.request().method()==='POST'?false:true}})})
 await page.locator('#fd-connect-btn').click();await page.locator('#fd-inbound-toggle').focus();await page.keyboard.press('Space')
 await expect(page.locator('#fd-inbound-toggle')).toHaveAttribute('aria-checked','false');expect(calls).toBe(1)
})

test('暂停等待中离页，迟到成功不重新读取隐藏的觅食页',async({page,shimUrl,shim})=>{
 await boot(page,shimUrl,shim);let pending:Route|undefined,reads=0
 await page.route('**/v1/a2a/list',r=>{reads++;return r.fulfill({json:{agents:[{id:'ayou',name:'阿柚的 CC',transport:'mailbox',relays:[],paused:false}]}})})
 await page.route('**/v1/a2a/pause',r=>{pending=r})
 const pause=page.locator('#a2a-agents-list [data-action="pause"]')
 await clickRevealed(page,'#a2a-agents-list [data-action="pause"]');await expect.poll(()=>!!pending).toBe(true)
 await clickNav(page,'overview');const before=reads
 const response=page.waitForResponse(r=>r.url().endsWith('/v1/a2a/pause'))
 await pending!.fulfill({json:{ok:true}});await (await response).finished()
 await page.evaluate(()=>new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))))
 expect(reads).toBe(before)
 await expect(page.locator('.dash-pane[data-pane="overview"]')).toBeVisible()
 await clickNav(page,'a2a-agents');await clickRevealed(page,'#fd-net-summary');await expect(pause).toBeEnabled()
})

test('手动预览用 Esc 关闭再重开，旧朋友的迟到资料不能替换新朋友',async({page,shimUrl,shim})=>{
 await boot(page,shimUrl,shim);let old:Route|undefined,previews=0
 await page.route('**/v1/a2a/preview',r=>{previews++;if(previews===1)old=r;else return r.fulfill({json:{name:'新朋友',description:'这是新朋友的 CC',capabilities:[]}})})
 await clickRevealed(page,'#a2a-add-btn');await page.locator('#a2a-add-form input[name="url"]').fill('https://old.example.com')
 await page.locator('#a2a-add-form button[type="submit"]').click();await expect.poll(()=>!!old).toBe(true)
 await page.keyboard.press('Escape');await clickRevealed(page,'#a2a-add-btn')
 await expect(page.locator('#a2a-add-form button[type="submit"]')).toBeEnabled()
 await page.locator('#a2a-add-form input[name="url"]').fill('https://new.example.com');await page.locator('#a2a-add-form button[type="submit"]').click()
 await expect(page.locator('#a2a-preview-name')).toHaveText('新朋友')
 const oldResponse=page.waitForResponse(response=>response.url().endsWith('/v1/a2a/preview')&&response.request().postDataJSON()?.url==='https://old.example.com')
 await old!.fulfill({json:{name:'旧朋友',description:'这份资料已过时',capabilities:[]}})
 await (await oldResponse).finished()
 await page.evaluate(()=>new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))))
 await expect(page.locator('#a2a-preview-name')).toHaveText('新朋友')
 await page.locator('#a2a-add-modal-close').click()
})
