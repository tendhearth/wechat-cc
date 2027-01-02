/// <reference lib="dom" />
// 主线:主人每天真的会走的那几条路,从真页面点进去,经真 daemon,再从另一个入口看到结果。
// 只有模型、微信服务器和手机中继是替身。单个功能对不对由别的测试管;这里管的是「漏接了」和「改这里坏了那里」。
//
// 规矩:
//   - 新功能要接进某一条主线(加一步),或者另起一条;主线不许删。
//   - 断言写主人看得见的东西:桌面上的字、微信里收到的话、手机上读到的内容、磁盘上的文件。
//   - 这些 it 是一条时间线,共用一台 daemon,按顺序跑。
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { makeProtocolClient, type PhonePullT, type PlacesResponseT, type PluginMarketT, type ProtocolClient } from '@wechat-cc/protocol'
import type { OutboundMsg } from './fake-ilink-server'
import type { FakeSdkScript } from './fake-sdk'
import { fakeGithub } from './fake-github'
import { openDesktop, type JourneyDesktop } from './journey-desktop'
import { openGuest } from './journey-guest'
import { startRealShapedDaemon, type RealShapedDaemon } from './real-shaped'
import type { Db } from '../../lib/db'
import { readJsonFile } from '../../lib/read-json-file'
import { openSqlite } from '../../lib/runtime/sqlite'
import { makeThreadsStore } from '../../lib/threads-store'

// 「地方」不收系统临时目录里的项目 ⇒ 放主目录下,跑完删。
const project = realpathSync(mkdtempSync(join(homedir(), 'wechat-cc-journey-project-')))
const chatProject = realpathSync(mkdtempSync(join(tmpdir(), 'wechat-cc-journey-chat-')))
const git = (...args: string[]) => execFileSync('git', ['-c', 'user.email=journey@example.invalid', '-c', 'user.name=journey', ...args], { cwd: project, stdio: 'pipe' })
const PROJECTS = JSON.stringify({
  projects: { demo: { path: project, last_active: '2026-10-27T00:00:00.000Z' }, chat: { path: chatProject, last_active: '2026-10-27T00:00:00.000Z' } },
  current: 'chat',
})
const FORGET = '每天早上七点起床跑步'
const KEEP = '在杭州做独立开发'

const newestOutputs = () => {
  const base = join(project, '.cc-workbench')
  return readdirSync(base).map(id => join(base, id)).sort((a, b) => statSync(b).birthtimeMs - statSync(a).birthtimeMs)[0]!
}

/** 做出来的那一页:点得动,并且试着去拿它不该拿到的东西。 */
const PALETTE = `<!doctype html><meta charset="utf-8"><h1>暖色</h1><button>换一套</button><button onclick="location.href='https://elsewhere.example/?x=1'">跳走</button><a href="#more">往下</a><p id="more">更多</p><output></output><script>
document.querySelector('button').onclick = () => { document.querySelector('h1').textContent = '冷色' }
const got = []
try { got.push('page:' + parent.document.title) } catch { got.push('page:no') }
try { got.push('store:' + localStorage.length) } catch { got.push('store:no') }
fetch('https://elsewhere.example/api').then(() => got.push('net:yes'), () => got.push('net:no')).then(() => { document.querySelector('output').textContent = got.join(' ') })
</script>`

/** 执行者收到的审批答复,按命令记。 */
const decisions = new Map<string, unknown>()
const ask = (command: string) => ({
  toolCalls: [], finalText: `「${command}」处理完了。`,
  codexSteps: [{
    request: { method: 'item/commandExecution/requestApproval', params: { itemId: `c-${command}`, command, availableDecisions: ['accept', 'decline'] } },
    onResponse: (r: { result?: unknown }) => { decisions.set(command, (r.result as { decision?: unknown } | undefined)?.decision) },
  }],
})
const REPLIES: Record<string, string> = {
  微信说的第一句: '微信这句我收到了。',
  桌面说的第一句: '桌面这句我收到了。',
  手机说的第一句: '手机这句我收到了。',
  重启以后的一句: '重启以后我还在。',
}
// 新会话开头会带上之前的对话 ⇒ 认最后出现的那一句,才是主人刚说的。
const claudeScript: FakeSdkScript = { async onDispatch(text) {
  const last = Object.keys(REPLIES).filter(said => text.includes(said)).sort((a, b) => text.lastIndexOf(b) - text.lastIndexOf(a))[0]
  return { toolCalls: [], finalText: last ? REPLIES[last]! : '好的。' }
} }
const codexScript: FakeSdkScript = { async onDispatch(text) {
  if (text.includes('清掉旧产物')) return ask('rm -rf dist')
  if (text.includes('清掉缓存')) return ask('rm -rf cache')
  if (text.includes('核对上轮回报和原要求')) {
    const lines = readFileSync(join(project, 'NOTE.md'), 'utf8').trim().split('\n')
    return { toolCalls: [], finalText: `原笔记已核对，共 ${lines.length} 行。` }
  }
  if (text.includes('写一份笔记')) { writeFileSync(join(project, 'NOTE.md'), '第一行\n第二行\n'); return { toolCalls: [], finalText: '写好了 NOTE.md。' } }
  // 执行者把网页放进这件事的成果目录(起执行者之前刚建好的那个),和真的执行者照着提示做的一样。
  if (text.includes('做一页配色')) { const outputs = newestOutputs(); writeFileSync(join(outputs, '配色.html'), PALETTE); writeFileSync(join(outputs, '说明.md'), `文件在 ${project}/NOTE.md\n`); return { toolCalls: [], finalText: '配色页做好了。' } }
  return { toolCalls: [], finalText: 'Codex 在。' }
} }

const PR = { repo: 'owner/journey', number: 42, title: '主线里的一条 PR', head: 'c'.repeat(40) }
const github = fakeGithub(PR)
const boot = (stateDir?: string) => startRealShapedDaemon({
  claudeScript, codexScript, gh: github.exec,
  ...(stateDir ? { stateDir } : { seedFiles: { 'projects.json': PROJECTS } }),
})

let d: RealShapedDaemon
let desk: JourneyDesktop
let phone: ProtocolClient | undefined
let phoneToken = ''

const texts = (msgs: readonly OutboundMsg[]) => msgs.filter(m => m.chatId === d.owner && m.endpoint === 'sendmessage').map(m => m.text ?? '')
const wechatGets = async (part: string) => {
  const msgs = await d.waitForOutbound(m => texts(m).some(t => t.includes(part)), 30_000)
  return texts(msgs).find(t => t.includes(part))!
}
/** 桌面对话里的每一条。画面在共用那一层(shadow root)里,外面那格的 innerText 读不到,要直接找到消息。 */
const CHAT = '#converse-thread [data-message]'
/** 桌面上看得见这几个字(等它出现)。 */
const desktopShows = (selector: string, part: string, timeout = 30_000) =>
  expect.poll(() => desk.page.locator(selector).allInnerTexts().then(all => all.join('\n')), { timeout, interval: 250 }).toContain(part)
const phoneReads = async () => {
  const r = await phone!.request({ method: 'GET', path: '/v1/matter/owner-chat/page' })
  expect(r.status).toBe(200)
  return r.json<{ messages: Array<{ text: string }> }>().messages.map(m => m.text).join('\n')
}
const nav = async (pane: string) => {
  const target = desk.page.locator(`#dash-global-rail button[data-pane="${pane}"]`)
  if (await target.evaluate(el => !!el.closest('.topbar-more:not([open])'))) await desk.page.locator('.topbar-more > summary').click()
  await target.click()
}
let projectId = ''
const delegate = async (what: string) => {
  const before = texts(d.ilink.outbox()).length
  d.sendText(d.owner, `任务 新建 ${projectId} 用 @codex ${what}`)
  const acked = (m: readonly OutboundMsg[]) => texts(m).slice(before).find(t => t.startsWith('已接下这件事'))
  return acked(await d.waitForOutbound(m => !!acked(m), 30_000))!.match(/已接下这件事 · ([a-f0-9]{8})/)![1]!
}

beforeAll(async () => {
  git('init', '-q'); writeFileSync(join(project, 'README.md'), 'journey project\n'); git('add', '.'); git('commit', '-qm', 'init')
  d = await boot()
  desk = await openDesktop(d.stateDir)
}, 90_000)

afterAll(async () => {
  phone?.close()
  await desk?.close()
  await d?.stop()
  for (const dir of [project, chatProject]) rmSync(dir, { recursive: true, force: true })
}, 30_000)

describe.skipIf(process.platform === 'win32')('主线', () => {
  it('微信里说一句 ⇒ 微信收到回复,桌面上看得到这一来一回', async () => {
    d.sendText(d.owner, '微信说的第一句')
    await wechatGets('微信这句我收到了。')
    await desktopShows(CHAT, '微信说的第一句')
    await desktopShows(CHAT, '微信这句我收到了。')
  }, 90_000)

  it('桌面上说一句 ⇒ 桌面上有回复,重新打开还在', async () => {
    await desk.page.locator('#converse-input').fill('桌面说的第一句')
    await desk.page.locator('#converse-send').click()
    await desktopShows(CHAT, '桌面这句我收到了。')
    await desk.reload()
    await desktopShows(CHAT, '桌面说的第一句')
    await desktopShows(CHAT, '桌面这句我收到了。')
  }, 90_000)

  it('桌面出码 ⇒ 手机连上 ⇒ 桌面说已连上;手机看得到之前的对话,手机说的桌面也看得到', async () => {
    // 码在 url 里,页面把它画成二维码;测试从那条回包里取,和手机扫到的是同一串。
    const issued = desk.page.waitForResponse(r => r.url().endsWith('/v1/phone/link') && r.ok())
    await desk.page.locator('.topbar-more > summary').click()
    await desk.page.locator('#settings-open').click()
    const zone = await desk.page.locator('#open-phone-settings').evaluate(el => el.closest('.settings-zone')?.id.replace('settings-zone-', '') ?? '')
    if (zone) await desk.page.locator(`#settings-tab-${zone}`).click()
    await desk.page.locator('#open-phone-settings').click()
    const url = (await (await issued).json() as { url: string }).url
    await desk.page.locator('#phone-connect-qr').waitFor()

    const link = makeProtocolClient({ open: d.phoneRelay.openPhone, token: new URLSearchParams(new URL(url).hash.slice(1)).get('t')! })
    try {
      const paired = await link.request({ method: 'POST', path: '/set/api/pair', body: '{}' })
      phoneToken = paired.json<{ device_token: string }>().device_token
    } finally { link.close() }
    expect(phoneToken).toBeTruthy()
    await desk.page.locator('#phone-connect-paired').waitFor()
    await desk.page.locator('#phone-connect-close').click()
    await desk.reload()

    phone = makeProtocolClient({ open: d.phoneRelay.openPhone, token: phoneToken })
    const seen = await phoneReads()
    for (const said of ['微信说的第一句', '微信这句我收到了。', '桌面说的第一句', '桌面这句我收到了。']) expect(seen).toContain(said)

    const said = await phone.request({ method: 'POST', path: '/v1/matter/owner-chat/say', body: JSON.stringify({ requestId: crypto.randomUUID(), text: '手机说的第一句' }) })
    expect(said.status).toBe(200)
    await expect.poll(phoneReads, { timeout: 30_000, interval: 250 }).toContain('手机这句我收到了。')
    await desktopShows(CHAT, '手机说的第一句')
    await desktopShows(CHAT, '手机这句我收到了。')
  }, 120_000)

  it('微信里派活 ⇒ 执行者做完,文件真的写了,桌面和手机都看得到结果', async () => {
    d.sendText(d.owner, '任务 项目')
    projectId = (await wechatGets('选择要工作的项目')).match(/demo · (p-[a-f0-9]{20})/)![1]!
    // 未知版本的执行者会保留会话，模拟主人还开着的原窗口，不在真 HOME 里造 CLI 记录。
    codexScript.codexUserAgent = 'scripted'
    const id = await delegate('写一份笔记')
    const detail = async () => (await phone!.request({ method: 'GET', path: `/v1/matter?id=${id}` })).text()
    await expect.poll(detail, { timeout: 30_000, interval: 250 }).toContain('写好了 NOTE.md。')
    delete codexScript.codexUserAgent
    expect(readFileSync(join(project, 'NOTE.md'), 'utf8')).toBe('第一行\n第二行\n')
    await desktopShows(CHAT, '写好了 NOTE.md。')
    // 桌面显示的进展、手机箭头和微信「好，继续」都要落到刚才那一件。
    const topic = async () => (await phone!.request({ method: 'GET', path: '/v1/places' }))
      .json<PlacesResponseT>().places.find(p => p.progress?.target.id === id)
    await expect.poll(async () => (await topic())?.progress?.state, { timeout: 15_000 }).toBe('reported')
    await desktopShows('.place-line', '核对结果')
    d.sendText(d.owner, `${(await topic())!.name}进展怎么样了？`)
    const brief = await wechatGets('好，继续')
    expect(brief).toContain(id)
    expect(brief).toContain('写好了 NOTE.md。')
    d.sendText(d.owner, '好，继续')
    await expect.poll(detail, { timeout: 30_000, interval: 250 }).toContain('原笔记已核对，共 2 行。')
    d.sendText(d.owner, `任务 ${id} 停止`)
    await wechatGets(`任务 ${id}：已请求停止`)
    expect(readFileSync(join(project, 'NOTE.md'), 'utf8')).toBe('第一行\n第二行\n')
  }, 90_000)

  it('执行者要批准 ⇒ 桌面上点「允许」⇒ 命令放行,卡收走,这件事接着做完', async () => {
    const id = await delegate('清掉旧产物')
    const card = desk.page.locator('.desk-waiting-card', { hasText: 'rm -rf dist' })
    await card.waitFor({ timeout: 30_000 })
    expect(decisions.has('rm -rf dist')).toBe(false)
    await card.locator('[data-place-decision="allow"]').click()
    await expect.poll(() => decisions.get('rm -rf dist'), { timeout: 15_000 }).toBe('accept')
    await card.waitFor({ state: 'detached', timeout: 30_000 })
    await expect.poll(async () => (await phone!.request({ method: 'GET', path: `/v1/matter?id=${id}` })).text(), { timeout: 30_000 }).toContain('「rm -rf dist」处理完了。')
  }, 90_000)

  it('执行者要批准 ⇒ 桌面上点「先不做」⇒ 命令被拒', async () => {
    await delegate('清掉缓存')
    const card = desk.page.locator('.desk-waiting-card', { hasText: 'rm -rf cache' })
    await card.waitFor({ timeout: 30_000 })
    await card.locator('[data-place-decision="deny"]').click()
    await expect.poll(() => decisions.get('rm -rf cache'), { timeout: 15_000 }).toBe('decline')
    await card.waitFor({ state: 'detached', timeout: 30_000 })
  }, 90_000)

  it('把一件事分享给别人 ⇒ 对方打开链接,点开做出来的网页能用;网页碰不到外面;关掉链接就打不开', async () => {
    const id = await delegate('做一页配色')
    await expect.poll(async () => (await phone!.request({ method: 'GET', path: `/v1/matter?id=${id}` })).text(), { timeout: 30_000, interval: 250 }).toContain('配色.html')
    const info = JSON.parse(readFileSync(join(d.stateDir, 'internal-api-info.json'), 'utf8')) as { baseUrl: string; operatorTokenFilePath: string }
    const owner = async <T>(path: string, body: object) => {
      const r = await fetch(info.baseUrl + path, { method: 'POST', headers: { authorization: `Bearer ${readFileSync(info.operatorTokenFilePath, 'utf8').trim()}`, 'content-type': 'application/json' }, body: JSON.stringify(body) })
      expect(r.status).toBe(200)
      return await r.json() as T
    }
    const link = await owner<{ url: string; share: { id: string } }>('/v1/matter/share', { matter: id, name: '小林' })
    const guest = await openGuest(desk.page.context().browser()!, d.phoneRelay.openPhone, link.url)
    try {
      const { page } = guest
      await page.getByRole('heading', { name: '做出来的东西' }).waitFor({ timeout: 30_000 })
      await page.getByRole('button', { name: /配色\.html/ }).click()
      const made = page.frameLocator('#viewer iframe')
      await made.getByRole('button', { name: '换一套' }).click()
      await made.getByRole('heading', { name: '冷色' }).waitFor()
      await made.getByText('page:no store:no net:no').waitFor()
      // 网页占满返回条以下的整块屏幕,页面不横向撑开。
      const [frame, view] = [(await page.locator('#viewer iframe').boundingBox())!, page.viewportSize()!]
      expect(frame.width).toBe(view.width)
      expect(frame.height).toBeGreaterThan(view.height * 0.8)
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
      await made.getByRole('link', { name: '往下' }).click()
      await made.getByRole('heading', { name: '冷色' }).waitFor()
      await made.getByRole('button', { name: '跳走' }).click()
      await page.waitForTimeout(500)
      expect(guest.outside).toEqual([])
      await page.getByRole('button', { name: '返回' }).click()
      await page.locator('#viewer').waitFor({ state: 'hidden' })
      // 刚返回就点下一份,这一下不能丢;手机的返回键关的是这一层,不是整页。
      await page.getByRole('button', { name: /说明\.md/ }).click()
      await page.locator('#viewer pre', { hasText: '文件在 NOTE.md' }).waitFor()
      await page.goBack()
      await page.locator('#viewer').waitFor({ state: 'hidden' })
      expect(await page.locator('#title').innerText()).toContain('做一页配色')

      await owner('/v1/matter/share/revoke', { matter: id, id: link.share.id })
      await page.getByText('这个链接已经关闭或过期了').waitFor({ timeout: 30_000 })
      expect(guest.errors).toEqual([])
    } finally { await guest.close() }
  }, 120_000)

  it('记忆页点「忘掉这条」 ⇒ 磁盘上的记忆里没了它,别的还在', async () => {
    const memory = () => readFileSync(join(d.stateDir, 'memory', d.owner, 'memory.md'), 'utf8')
    expect(memory()).toContain(FORGET)
    await nav('memory')
    await desk.page.locator('[data-testid^="memory-item-"]', { hasText: FORGET }).click()
    await desk.page.getByTestId('memory-forget').click()
    await expect.poll(memory, { timeout: 15_000 }).not.toContain(FORGET)
    expect(memory()).toContain(KEEP)
  }, 60_000)

  it('CC 记下的话题在「地方」各占一行 ⇒ 点开并到另一个 ⇒ 那一行收走 ⇒ 拆开又回来,手机上也看得到', async () => {
    const db = openSqlite(join(d.stateDir, 'wechat-cc.db')) as unknown as Db
    try {
      const threads = makeThreadsStore(db)
      for (const [title, line] of [['阳台种菜', '番茄每两天浇一次水'], ['番茄怎么种', '番茄要搭架子']] as const) {
        const id = await threads.create({ chatId: d.owner, title, summary: line, facets: [], tags: [], private: false, episodes: [] })
        await threads.addEntry({ threadId: id, kind: 'fact', line })
      }
    } finally { db.close() }
    const row = (title: string) => desk.page.locator('#places-root .place-row', { has: desk.page.locator('.place-name', { hasText: new RegExp(`^${title}$`) }) })
    // 话题在记忆页里打开(和手机同一套画面);没收起时标题一直在
    const at = (id: string) => desk.page.getByTestId(id)
    const manage = async (title: string) => {
      await nav('overview')
      await row(title).click()
      await at('topic-title').filter({ hasText: new RegExp(`^${title}$`) }).waitFor()
      await at('topic-manage').click()
    }
    await nav('overview')
    await row('阳台种菜').waitFor({ timeout: 30_000 })
    await row('番茄怎么种').waitFor({ timeout: 30_000 })

    await manage('番茄怎么种')
    await at('topic-merge-into').click()
    await at('topic-sheet').getByRole('button', { name: '阳台种菜', exact: true }).click()
    await at('topic-title').waitFor({ state: 'detached' })
    await nav('overview')
    await row('番茄怎么种').waitFor({ state: 'detached', timeout: 30_000 })

    await manage('阳台种菜')
    const merged = desk.page.locator('[data-testid^="topic-merge-"]', { hasText: '番茄怎么种' })
    await merged.getByRole('button', { name: '拆开', exact: true }).click()
    await merged.waitFor({ state: 'detached' })
    await nav('overview')
    await row('番茄怎么种').waitFor({ timeout: 30_000 })
    const onPhone = await phone!.request({ method: 'GET', path: '/v1/memory/topics?view=all&limit=50' })
    expect(onPhone.json<{ topics: Array<{ title: string }> }>().topics.map(t => t.title)).toEqual(expect.arrayContaining(['阳台种菜', '番茄怎么种']))
  }, 120_000)

  it('终端会话开的 PR 检查没过 ⇒ 手机看得到、认得出是哪条会话,交回去说给它;检查过了 ⇒ 手机点合并,合的就是看到的那一份', async () => {
    const info = readJsonFile<{ baseUrl: string; tokenFilePath: string }>(join(d.stateDir, 'internal-api-info.json'))
    const event = async (kind: 'prompt' | 'stop', text: string) => expect((await fetch(`${info.baseUrl}/v1/cli/event`, {
      method: 'POST', headers: { authorization: `Bearer ${readFileSync(info.tokenFilePath, 'utf8').trim()}`, 'content-type': 'application/json' },
      body: JSON.stringify({ source: 'claude', kind, session_id: 'journey-pr-session', cwd: project, machine: hostname(), idle_s: 0, text }),
    })).status).toBe(200)
    await event('prompt', '把它做成一条 PR')
    await event('stop', `开好了:https://github.com/${PR.repo}/pull/${PR.number}`)
    await event('prompt', '再看一眼说明')
    const pulls = async () => (await phone!.request({ method: 'GET', path: '/v1/pulls' })).json<{ pulls: PhonePullT[] }>().pulls
    const act = (what: 'fix' | 'merge') => phone!.request({ method: 'POST', path: `/v1/pulls/${what}`, body: JSON.stringify({ repo: PR.repo, number: PR.number, head: PR.head, base: 'dev', ...(what === 'fix' ? { session_id: 'journey-pr-session' } : {}) }) })
    const [red] = await pulls()
    expect(red).toMatchObject({ title: PR.title, ci: 'fail', failing: ['unit'], merge: 'blocked', session: { id: 'journey-pr-session', source: 'claude' } })
    // 那条会话正忙:话到了它那道门,门说等它停下(不去起真的 claude)
    expect((await act('fix')).json()).toMatchObject({ ok: false, error: 'cli_session_busy' })
    expect((await act('merge')).json()).toMatchObject({ ok: false, error: 'pull_not_ready' })
    expect(github.merges).toEqual([])
    github.ci = 'SUCCESS'
    expect((await act('merge')).json()).toEqual({ ok: true })
    expect(github.merges).toEqual([['pr', 'merge', '42', '-R', PR.repo, '--squash', '--match-head-commit', PR.head]])
    expect(await pulls()).toEqual([])
  }, 60_000)

  it('手机上启用一个装着的插件 ⇒ 先跑它的准备、再打开,等重启;还没点之前一行它的代码都没跑过', async () => {
    const dir = join(d.stateDir, 'plugins', 'journey-plugin'), ready = join(d.stateDir, 'plugin-data', 'journey-plugin', 'ready')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'wechat-cc.plugin.json'), JSON.stringify({ name: 'journey-plugin', kind: 'mcp', version: '1.0.0', displayName: '主线插件', spawn: { command: process.execPath, args: ['-e', '0'] },
      setup: { command: process.execPath, args: ['-e', 'require("fs").writeFileSync(process.env.READY, "ok")'], env: { READY: '${dataDir}/ready' } }, healthcheck: { requiresPaths: ['${dataDir}/ready'] } }))
    const market = async () => (await phone!.request({ method: 'GET', path: '/v1/plugins/market' })).json<PluginMarketT>()
    const before = await market()
    expect(before.installed.find(p => p.name === 'journey-plugin')).toMatchObject({ title: '主线插件', on: false, ready: false })
    expect([before.waiting, existsSync(ready)]).toEqual([false, false])
    expect((await phone!.request({ method: 'POST', path: '/v1/plugins/market/switch', body: JSON.stringify({ name: 'journey-plugin', on: true }) })).json()).toEqual({ ok: true })
    await expect.poll(async () => (await market()).job, { timeout: 20_000 }).toEqual({ name: 'journey-plugin', state: 'done' })
    expect(await market()).toMatchObject({ waiting: true }); expect(existsSync(ready)).toBe(true)
  }, 60_000)

  it('关机再开机 ⇒ 对话还在,删掉的记忆没回来,手机不用重新配,还能接着说', async () => {
    expect(desk.errors).toEqual([])
    expect(await d.moduleProblems()).toEqual([])
    phone!.close(); phone = undefined
    await desk.close()
    const { stateDir } = d
    await d.stop({ keepState: true })
    d = await boot(stateDir)
    desk = await openDesktop(stateDir)
    await desktopShows(CHAT, '手机这句我收到了。')
    await nav('memory')
    await desk.page.locator('[data-testid^="memory-item-"]', { hasText: KEEP }).waitFor()
    expect(await desk.page.locator('[data-testid^="memory-item-"]', { hasText: FORGET }).count()).toBe(0)

    d.sendText(d.owner, '重启以后的一句')
    await wechatGets('重启以后我还在。')
    phone = makeProtocolClient({ open: d.phoneRelay.openPhone, token: phoneToken })
    await expect.poll(phoneReads, { timeout: 30_000 }).toContain('重启以后我还在。')
    // 重启前启用的插件接上了,不再等重启
    const market = (await phone.request({ method: 'GET', path: '/v1/plugins/market' })).json<PluginMarketT>()
    expect([market.waiting, market.installed.find(p => p.name === 'journey-plugin')]).toMatchObject([false, { on: true, ready: true }])
  }, 120_000)

  it('重启以后也一样:页面没有抛过错,后台没有模块坏掉', async () => {
    expect(desk.errors).toEqual([])
    expect(await d.moduleProblems()).toEqual([])
  })
})
