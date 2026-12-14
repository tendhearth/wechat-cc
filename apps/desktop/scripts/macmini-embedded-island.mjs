// 屏幕顶上的小岛(island)在真窗口里的验收:embedded-desk 那条道的一段,只在没人用的那台测试机上、由 macmini-embedded-ui.mjs 调起。
// 设计稿 docs/superpowers/specs/2026-12-14-island-design.md §5。
//
// 这里不发任何系统级输入:不移动鼠标、不发键盘事件、不点系统的框。展开是往页面发一条宿主 → 页面的事件(island://pointer),
// 点一行是 WebKit 里的 HTMLElement.click()。所以原生那边的鼠标跟踪(NSTrackingArea、四分之一秒的表)和「真点一下不激活 app」
// 这两样这里验不到,回执里照实写。原生事实一律经 qa_webdriver_native 读(只读),不信驱动自己报的窗口大小。
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const QA_IDENTIFIER = 'com.tendhearth.cc-motion-qa-20261029'
/** NSWindowStyleMaskNonactivatingPanel。 */
export const NONACTIVATING_PANEL = 1 << 7
export const ISLAND_PANEL_CLASS = 'CCIslandPanel'
const WAITING_SESSION = 'qa-island-wait'
const WAITING_PROJECT = 'qa-island-project'
const COMMAND_WORD = 'qa-island-probe'

/** 开关记在哪:QA 包自己的 app 数据目录(island.rs 的 settings_path)。 */
export const islandSettingsPath = (home = homedir()) => join(home, 'Library/Application Support', QA_IDENTIFIER, 'ui/island-v1.json')

/**
 * 页面此刻向宿主要的窗口大小,从页面自己摆出来的数算(和 island-model.js 的 windowSize 同一个算法)。
 * @param {{ expanded: string, cue: string, vars: Record<string, number> }} page
 */
export function askedSize(page) {
  const v = page?.vars
  for (const name of ['notch', 'bar', 'wing', 'panel', 'panelWidth', 'cueWidth', 'cueHeight']) {
    if (typeof v?.[name] !== 'number' || !Number.isFinite(v[name]) || v[name] < 0) throw Error(`island page did not publish ${name}`)
  }
  const bar = v.notch + 2 * v.wing
  if (page.expanded === 'true') return { width: Math.max(bar, v.panelWidth), height: v.bar + v.panel }
  if (page.cue === 'true') return { width: Math.max(bar, v.cueWidth), height: v.bar + v.cueHeight }
  return { width: bar, height: v.bar }
}

/** 小岛该对着哪一点居中:有刘海对着刘海正中,没有就对着屏幕正中(和 island_geometry.rs 同一个判法)。 */
export function expectedCentre(screen) {
  const { frame, safeTop = 0, auxLeft = 0, auxRight = 0 } = screen
  const notch = frame.width - auxLeft - auxRight
  return safeTop > 0 && auxLeft > 0 && auxRight > 0 && notch >= 1 ? frame.x + auxLeft + notch / 2 : frame.x + frame.width / 2
}

/**
 * 小岛开着的时候,除了面板以外新显示出来的窗口。Tauri 自己建的那个窗口只是网页的户口,一直不该显示。
 * @param {{ number: number, visible: boolean }[]} windows 此刻 app 的全部窗口
 * @param {number} islandNumber 面板的窗口号
 * @param {Set<number>} visibleBefore 打开小岛之前就显示着的窗口号
 */
export const strayWindows = (windows, islandNumber, visibleBefore) =>
  (Array.isArray(windows) ? windows : []).filter(window => window.visible && window.number !== islandNumber && !visibleBefore.has(window.number))

/** 观察还登记着,观察用的那层子类却不在了。 @param {any} appkit */
export const observersLostTheirSubclass = appkit => Array.isArray(appkit?.observedKeyPaths) && appkit.observedKeyPaths.length > 0 && appkit.keyValueObserved === false

/**
 * 一个小岛窗口该有的原生事实。返回没对上的那几条(每条一句话);空数组 = 全对上。
 * @param {any} native qa_webdriver_native 的一份回执里的 native
 * @param {{ width: number, height: number }} asked 页面要的大小
 */
export function islandNativeFailures(native, asked) {
  const a = native?.appkit
  if (!a || typeof a !== 'object') return ['no AppKit facts for the island window']
  if (a.error) return [`AppKit facts failed: ${a.error}`]
  const failures = []
  const expect = (ok, sentence) => { if (!ok) failures.push(sentence) }
  const chain = Array.isArray(a.classChain) ? a.classChain : []
  expect(a.isPanel === true && chain.includes('NSPanel'), `not an NSPanel: ${JSON.stringify(chain)}`)
  expect(chain.includes(ISLAND_PANEL_CLASS), `class chain ${JSON.stringify(chain)} has no ${ISLAND_PANEL_CLASS}`)
  // 显示着的窗口都被系统键值观察着(装着网页的还多 WebKit 的两样),系统给它套一层观察用的子类:那一层得在面板类外面。
  // 观察还登记着、那一层却没了,就是有人直接给窗口对象换了类 —— 对方注销观察时会出错。
  expect(!observersLostTheirSubclass(a), `key-value observers ${JSON.stringify(a.observedKeyPaths)} are registered but the observing subclass is gone: ${JSON.stringify(chain)}`)
  expect(a.nonactivatingPanel === true && (a.styleMask & NONACTIVATING_PANEL) !== 0, `style mask ${a.styleMask} lacks the non-activating bit`)
  // 页面自己画那块黑底圆角:窗口没有标题栏、不是不透明的、底色全透明。
  expect(a.borderless === true, `style mask ${a.styleMask} has a title bar`)
  expect(a.opaque === false && a.backgroundAlpha === 0, `the island window is not see-through (opaque ${a.opaque}, background alpha ${a.backgroundAlpha})`)
  expect(a.canBecomeKey === false, 'canBecomeKeyWindow is true')
  expect(a.canBecomeMain === false, 'canBecomeMainWindow is true')
  expect(a.key === false && a.main === false, 'the island is the key or main window')
  expect(a.app?.keyWindowNumber !== a.windowNumber, "the island is the app's key window")
  expect(typeof a.level === 'number' && typeof a.levels?.mainMenu === 'number' && a.level > a.levels.mainMenu,
    `level ${a.level} is not above the main menu level ${a.levels?.mainMenu}`)
  expect(a.visible === true, 'the island window is not visible')
  expect(a.canJoinAllSpaces === true && a.fullScreenAuxiliary === true, `collection behaviour ${a.collectionBehavior} lacks all-spaces / full-screen-auxiliary`)
  expect(a.hidesOnDeactivate === false, 'the island hides when the app deactivates')
  expect(a.hasShadow === false && a.movable === false, 'the island has a shadow or can be dragged')
  expect(a.trackingAreas >= 1, 'no tracking area on the island content view')
  const { frame, screen } = a
  if (!frame || !screen) { failures.push('the island is on no screen'); return failures }
  expect(frame.width === asked.width && frame.height === asked.height,
    `frame is ${frame.width}x${frame.height}, the page asked for ${asked.width}x${asked.height}`)
  const top = screen.frame.y + screen.frame.height
  expect(Math.abs(frame.y + frame.height - top) <= 0.5, `top edge ${frame.y + frame.height} is not the screen top ${top}`)
  const centre = expectedCentre(screen)
  expect(Math.abs(frame.x + frame.width / 2 - centre) <= 0.5, `centre ${frame.x + frame.width / 2} is not ${centre}`)
  return failures
}

/** 这一趟里新冒出来的崩溃报告。系统给报告起的文件名以进程名开头。 */
export function newCrashReports(before, after, processName) {
  const known = new Set(before)
  const added = after.filter(name => !known.has(name))
  return { added, ours: added.filter(name => name.startsWith(processName + '-') || name.startsWith(processName + '_')) }
}

const reportsDirectory = () => join(homedir(), 'Library/Logs/DiagnosticReports')
async function listCrashReports() {
  try { return (await readdir(reportsDirectory())).sort() }
  catch (error) { if (error.code === 'ENOENT') return []; throw error }
}

/**
 * 从现在起盯着系统的崩溃报告目录(只读)。collect 等到出现 QA 包的新报告或者等满 waitMs,把报告抄进这一趟的产物目录。
 * 崩溃报告是系统另一个进程写的,进程没了以后晚几秒才落盘。
 */
export async function watchCrashReports(processName, output) {
  const before = await listCrashReports()
  return {
    async collect(waitMs) {
      const deadline = Date.now() + waitMs
      let reports
      do {
        await new Promise(resolve => setTimeout(resolve, 1000))
        reports = newCrashReports(before, await listCrashReports(), processName)
      } while (!reports.ours.length && Date.now() < deadline)
      for (const [index, name] of reports.ours.entries()) {
        const text = await readFile(join(reportsDirectory(), name), 'utf8').catch(error => `unreadable: ${error.message}`)
        await writeFile(join(output, `island-crash-${index}.ips`), text)
      }
      return reports
    },
  }
}

/** QA 包自己的输出里和小岛有关的话(island.rs / island_native.m 出错时写一行 "island: …")、以及崩溃前的最后几句。 */
export async function islandLogLines(output) {
  const log = await readFile(join(output, 'qa-app.log'), 'utf8').catch(() => '')
  return log.split('\n').filter(line => /island|panic|abort|exception|terminating/i.test(line)).slice(-40)
}

async function readSettings(path = islandSettingsPath()) {
  try { return JSON.parse(await readFile(path, 'utf8')) }
  catch (error) { if (error.code === 'ENOENT') return null; throw error }
}

/**
 * 起 QA 包之前、验完之后都调:QA 包自己记下的那个开关回到「关」,下一趟(不管是哪条道的)不会带着一个开着的小岛启动。
 * 只改 QA 包自己写出来的那一个文件;它还没写过就什么都不建。
 */
export async function resetIslandSetting(path = islandSettingsPath()) {
  if (!path.endsWith(join(QA_IDENTIFIER, 'ui/island-v1.json'))) throw Error('Only the isolated QA application setting may be reset')
  if (await readSettings(path).catch(() => ({ unreadable: true })) === null) return false
  await writeFile(path, JSON.stringify({ enabled: false }))
  return true
}

// 在页面里跑的几段。除了 EMIT(发一条事件)和 CLICK(点页面里的一个元素),都只读。
// PAGE_STATE、CLICK 导出来是给守卫测试用的:拿真的小岛页面跑一遍,看这两段读到的和页面向宿主要的是不是一回事。
export const PAGE_STATE = `
  const root = document.getElementById('island');
  if (!root) return null;
  const px = name => Number.parseFloat(root.style.getPropertyValue(name));
  const qa = window.__ccDeskQAIsland;
  return {
    tone: root.dataset.tone, expanded: root.dataset.expanded, cue: root.dataset.cue,
    count: root.querySelector('.island-count')?.textContent ?? null,
    barLabel: document.getElementById('island-bar')?.getAttribute('aria-label') ?? null,
    panelHidden: document.getElementById('island-panel')?.hidden ?? null,
    showsCommand: Boolean(qa) && (root.innerHTML.includes(qa.command) || root.textContent.includes(qa.command)),
    text: root.textContent.slice(0, 600),
    groups: [...root.querySelectorAll('.island-group')].map(node => node.textContent),
    rows: [...root.querySelectorAll('.island-row')].map(node => ({ tone: node.dataset.tone,
      session: node.querySelector('[data-session]')?.getAttribute('data-session') ?? null, text: node.textContent,
      note: node.querySelector('.island-row-note')?.textContent ?? null,
      hover: node.querySelector('.island-row-main')?.getAttribute('data-hover') ?? null })),
    footer: root.querySelector('.island-footer-count')?.textContent ?? null,
    // 第一行实际画出来有多不透明:从它一路乘到最外层。字在页面里、画出来却是透明的,这里是 0。
    painted: (() => {
      const row = root.querySelector('.island-row-main');
      if (!row) return null;
      let opacity = 1;
      for (let node = row; node && node !== document.documentElement; node = node.parentElement) {
        const own = Number.parseFloat(getComputedStyle(node).opacity);
        if (Number.isFinite(own)) opacity *= own;
      }
      return { opacity, pageVisibility: document.visibilityState };
    })(),
    vars: { notch: px('--island-notch'), bar: px('--island-bar'), wing: px('--island-wing'), panel: px('--island-panel'),
      panelWidth: px('--island-panel-width'), cueWidth: px('--island-cue-width'), cueHeight: px('--island-cue') },
    viewport: { width: innerWidth, height: innerHeight },
    visibility: document.visibilityState, focused: document.hasFocus(),
    command: qa?.command ?? null, fake: qa?.receipt() ?? null,
  };`
const EMIT = 'const done=arguments[arguments.length-1];window.__TAURI__.event.emit(arguments[0],arguments[1]).then(()=>done({ok:true})).catch(error=>done({ok:false,error:String(error)}));'
const NATIVE_READ = 'const nonce=arguments[0],label=arguments[1],done=arguments[arguments.length-1];let stop;'
  + 'window.__TAURI__.event.listen("cc-motion-qa-native-read-result",({payload})=>{if(payload.nonce===nonce){stop?.();done(payload)}})'
  + '.then(unlisten=>{stop=unlisten;return window.__TAURI__.event.emit("cc-motion-qa-native-read",{label,nonce})})'
  + '.catch(error=>done({ok:false,error:String(error)}));'
export const CLICK = 'const target=document.querySelector(arguments[0]);if(!target)return false;target.click();return true'
const MAIN_SWITCH = 'const t=document.getElementById("desk-lab-island");return t?{hidden:t.hidden,checked:t.getAttribute("aria-checked")}:null'

/**
 * @typedef {{
 *   command: (path: string, body?: unknown, method?: string) => Promise<any>,
 *   execute: (script: string, args?: unknown[]) => Promise<any>,
 *   invoke: (name: string, args?: Record<string, unknown>) => Promise<{ ok: boolean, value?: any, error?: string }>,
 *   click: (selector: string) => Promise<void>,
 *   switchWindow: (handle: string) => Promise<unknown>,
 *   until: (label: string, callback: () => Promise<any>, timeout?: number) => Promise<any>,
 *   screenshot: (name: string) => Promise<string>,
 *   consoleLocked: boolean,
 * }} IslandDriver
 */

// 原生读数一律从主窗口发起(它有收发事件的权限),读哪个窗口由 label 定。
async function nativeRead({ command, switchWindow }, label) {
  await switchWindow('main')
  return command('/execute/async', { script: NATIVE_READ, args: [randomUUID(), label] })
}

/**
 * @param {IslandDriver} driver
 * @param {Record<string, any>} section 这一趟回执里小岛的那一段;边验边写,中途失败时已经看到的也留得下来
 */
export async function islandAcceptance(driver, section = {}) {
  const { command, execute, invoke, click, switchWindow, until, screenshot } = driver
  const handles = () => command('/window/handles')
  const emit = async (event, payload) => {
    const sent = await command('/execute/async', { script: EMIT, args: [event, payload] })
    assert.equal(sent?.ok, true, `emit ${event}: ${sent?.error}`)
  }
  const read = label => nativeRead(driver, label)
  const readMain = async stage => {
    const receipt = await read('main')
    assert.equal(receipt?.ok, true, `native read of the main window (${stage}): ${receipt?.error}`)
    assert(receipt.native.appkit && !receipt.native.appkit.error, `no AppKit facts for the main window (${stage}): ${JSON.stringify(receipt.native.appkit)}`)
    return receipt.native
  }
  const page = async () => { await switchWindow('island'); return execute(PAGE_STATE) }
  Object.assign(section, { consoleLocked: driver.consoleLocked, failures: [],
    input: 'expansion: a host-to-page island://pointer event emitted from the QA page; row click: HTMLElement.click(). No system pointer or keyboard event was posted.',
    notExercised: [
      'real pointer hover: NSTrackingArea delivery (entered / moved / exited) and the quarter-second watch timer',
      'a real click on a row: that the app is not activated and the frontmost app keeps the keyboard',
      'a screen with a notch: the test machines have none',
      'switching Spaces and full-screen apps; several displays',
    ] })
  const fail = (stage, sentences) => { for (const sentence of sentences) section.failures.push(`${stage}: ${sentence}`) }
  let visibleBefore = new Set()
  // 等到原生窗口变成页面要的大小再判;等不到也把最后读到的那一份留在回执里。
  const settle = async (stage, asked) => {
    let last
    try {
      await until(`Island native frame for ${stage}`, async () => {
        last = await read('island')
        return last?.ok === true && islandNativeFailures(last.native, asked).length === 0
      }, 8000)
    } catch (error) { if (!last) throw error }
    if (last?.ok !== true) { fail(stage, [`native read failed: ${last?.error}`]); return null }
    fail(stage, islandNativeFailures(last.native, asked))
    const strays = strayWindows(last.native.appkit?.app?.windows, last.native.appkit?.windowNumber, visibleBefore)
    if (strays.length) fail(stage, [`windows besides the island became visible: ${JSON.stringify(strays)}`])
    return last.native
  }
  // 主窗口里那个真的开关听宿主的 island://status:两个入口要对得上。
  const mainSwitch = async (stage, checked) => {
    await switchWindow('main')
    let seen
    try { await until(`Main window switch shows ${checked}`, async () => { seen = await execute(MAIN_SWITCH); return seen?.hidden === false && seen.checked === checked }, 5000) }
    catch { fail(stage, [`the main window switch shows ${JSON.stringify(seen)}, expected aria-checked=${checked}`]) }
    return seen
  }

  // —— 开之前 ——
  await switchWindow('main')
  assert(!(await handles()).includes('island'), 'An island window exists before the switch was turned on')
  const statusBefore = await invoke('island_status')
  assert.equal(statusBefore.ok, true, statusBefore.error)
  assert.deepEqual(statusBefore.value, { supported: true, enabled: false })
  const absent = await read('island')
  assert.equal(absent.ok, false, 'The native reader found an island before it was opened')
  const mainBefore = await readMain('before')
  section.before = { status: statusBefore.value, nativeReadError: absent.error, main: mainBefore }
  // 主窗口的页面此刻算不算「看得见」:锁屏时两个页面都是 hidden,拿它和小岛的页面对照。
  section.before.mainPage = await execute('return { visibility: document.visibilityState, focused: document.hasFocus() }')
  visibleBefore = new Set(mainBefore.appkit.app.windows.filter(window => window.visible).map(window => window.number))
  const numbersBefore = new Set(mainBefore.appkit.app.windows.map(window => window.number))
  const keyUnchanged = (stage, now) => {
    if (now.appkit.key !== mainBefore.appkit.key) fail(stage, [`main window key state changed from ${mainBefore.appkit.key} to ${now.appkit.key}`])
    if (now.appkit.app.keyWindowNumber !== mainBefore.appkit.app.keyWindowNumber) {
      fail(stage, [`the app's key window changed from ${mainBefore.appkit.app.keyWindowNumber} to ${now.appkit.app.keyWindowNumber}`])
    }
    return { key: now.appkit.key, main: now.appkit.main, appActive: now.appkit.app.active, appKeyWindow: now.appkit.app.keyWindowNumber,
      frontmost: now.appkit.app.frontmostBundle }
  }

  // —— 打开:和主窗口那个开关同一条命令 ——
  const opened = await invoke('island_set_enabled', { enabled: true })
  section.enable = opened
  if (!opened.ok) throw Error(`island_set_enabled(true) was refused by the host: ${opened.error}`)
  assert.deepEqual(opened.value, { supported: true, enabled: true })
  await until('Island window registered', async () => (await handles()).includes('island'))
  section.settingsAfterEnable = await readSettings()
  assert.deepEqual(section.settingsAfterEnable, { enabled: true })
  section.collapsed = {}
  let collapsed
  try {
    collapsed = await until('Island page shows one waiting session', async () => {
      const state = await page()
      return state?.count === '1' && state.tone === 'waiting' && state.expanded === 'false' && state.cue === 'false' ? state : null
    })
  } catch (error) {
    // 没画出来:把页面和窗口当时的样子留下再报错。
    section.stuck = { page: await page().catch(e => String(e)), native: await read('island').catch(e => String(e)) }
    throw error
  }
  Object.assign(section.collapsed, { page: collapsed, asked: askedSize(collapsed) })
  // 主窗口的页面看得见、小岛的页面却算看不见 ⇒ WebKit 会把小岛的定时器和动画压慢。两边都看不见(锁屏)时这一条验不到。
  if (section.before.mainPage?.visibility === 'visible' && collapsed.visibility !== 'visible') {
    fail('collapsed', [`the island page is ${collapsed.visibility} to WebKit while the main window page is visible`])
  }
  if (section.before.mainPage?.visibility !== 'visible') {
    section.notExercised.push('whether WebKit treats the island page as visible: the console was locked, so the main window page and the island page both report hidden')
  }
  assert.equal(collapsed.barLabel, '1 条终端会话在等你')
  assert.equal(collapsed.panelHidden, true)
  assert.equal(collapsed.showsCommand, false, 'The collapsed island shows command text')
  assert(collapsed.command?.includes(COMMAND_WORD) && !collapsed.text.includes(COMMAND_WORD), 'The collapsed island shows command text')
  assert.deepEqual(collapsed.fake.focus, [])
  assert(collapsed.fake.reads >= 1, 'The island page never asked the offline terminal topic')
  // 页面的数据只可能来自假的那两条路由:宿主这边的后台请求在 QA 包里是关死的。
  await switchWindow('island')
  const daemon = await invoke('daemon_request', { method: 'GET', path: '/v1/subscribe/terminal?wait_ms=0' })
  assert.equal(daemon.ok, false)
  assert.match(daemon.error, /Daemon requests are disabled/)
  const layout = await invoke('island_layout')
  assert.equal(layout.ok, true, layout.error)
  section.layout = layout.value
  assert.equal(layout.value.notch_width, collapsed.vars.notch)
  assert.equal(layout.value.bar_height, collapsed.vars.bar)
  // 命令只认该调它的那个窗口。
  const wrongWindow = await invoke('island_status')
  assert.equal(wrongWindow.ok, false, 'The island window may call the main window switch command')
  await switchWindow('main')
  const wrongLayout = await invoke('island_layout')
  assert.equal(wrongLayout.ok, false, 'The main window may call the island layout command')
  section.commandOwnership = { islandCallingSwitch: wrongWindow.error, mainCallingLayout: wrongLayout.error }

  section.collapsed.native = await settle('collapsed', section.collapsed.asked)
  section.collapsed.mainWindow = keyUnchanged('collapsed', await readMain('island open'))
  section.collapsed.mainSwitch = await mainSwitch('collapsed', 'true')
  await switchWindow('island')
  section.collapsed.screenshot = await screenshot('island-collapsed').catch(error => `not captured: ${error.message}`)

  // —— 展开:发一条宿主 → 页面的鼠标事件(真鼠标没动)——
  await switchWindow('island')
  await emit('island://pointer', { inside: true, x: 8, y: 8 })
  const expanded = await until('Island list expanded', async () => {
    const state = await page()
    return state?.expanded === 'true' && state.rows.length === 2 ? state : null
  })
  section.expanded = { page: expanded, asked: askedSize(expanded) }
  assert.deepEqual(expanded.groups, ['在等你', '在做'])
  assert.equal(expanded.showsCommand, true, 'The expanded list does not show what the session asked')
  assert.equal(expanded.rows[0].session, WAITING_SESSION)
  assert(expanded.rows[0].text.includes(WAITING_PROJECT) && expanded.rows[0].text.includes(COMMAND_WORD), expanded.rows[0].text)
  assert.equal(expanded.footer, '1 条在等你,1 条在做')
  assert(section.expanded.asked.height > section.collapsed.asked.height && section.expanded.asked.width > section.collapsed.asked.width,
    'The expanded size is not larger than the collapsed size')
  section.expanded.native = await settle('expanded', section.expanded.asked)
  // 列表不光要在页面里,还得画得出来。页面被系统当成不可见时动画不走(锁屏下就是这样),从透明开始的动画会让它一直是空的。
  await switchWindow('island')
  const painted = await until('Island list painted', async () => {
    const state = await page()
    return state?.painted?.opacity === 1 ? state.painted : null
  }, 3000).catch(async () => (await page())?.painted ?? null)
  section.expanded.painted = painted
  assert.equal(painted?.opacity, 1, `The expanded list is in the page but not painted: ${JSON.stringify(painted)}`)
  section.expanded.mainWindow = keyUnchanged('expanded', await readMain('island expanded'))
  // 鼠标底下那一行的底色:宿主报位置,页面自己标。这里只记下来,不当成原生鼠标的证据。
  await switchWindow('island')
  const rowCentre = await execute(`
    const root = document.getElementById('island'), row = root.querySelector('.island-row-main[data-session="${WAITING_SESSION}"]');
    const r = row.getBoundingClientRect(), b = root.getBoundingClientRect();
    return { x: Math.round(r.left - b.left + r.width / 2), y: Math.round(r.top - b.top + r.height / 2) };`)
  await emit('island://pointer', { inside: true, ...rowCentre })
  section.expanded.hover = { at: rowCentre, rows: (await page()).rows.map(row => ({ session: row.session, hover: row.hover })) }
  section.expanded.screenshot = await screenshot('island-expanded').catch(error => `not captured: ${error.message}`)

  // —— 点那一行:页面去问(假的)后台跳回终端,然后收起;这一问不再计数 ——
  await switchWindow('island')
  assert.equal(await execute(CLICK, [`.island-row-main[data-session="${WAITING_SESSION}"]`]), true, 'The waiting row is not in the list')
  const afterClick = await until('Island collapsed after the row was clicked', async () => {
    const state = await page()
    return state?.expanded === 'false' && state.tone === 'calm' && state.count === null ? state : null
  })
  section.afterClick = { page: afterClick, asked: askedSize(afterClick) }
  assert.deepEqual(afterClick.fake.focus, [{ session_id: WAITING_SESSION }])
  assert.equal(afterClick.showsCommand, false, 'The island still shows command text after collapsing')
  assert(section.afterClick.asked.width < section.collapsed.asked.width, 'An acknowledged ask still widens the island')
  section.afterClick.native = await settle('collapsed after click', section.afterClick.asked)
  section.afterClick.mainWindow = keyUnchanged('collapsed after click', await readMain('after the row click'))
  await switchWindow('island')
  await emit('island://pointer', { inside: false })

  // —— 关掉:窗口没了,app 还活着,主窗口照常 ——
  await switchWindow('main')
  const closed = await invoke('island_set_enabled', { enabled: false })
  assert.equal(closed.ok, true, closed.error)
  assert.deepEqual(closed.value, { supported: true, enabled: false })
  await until('Island window gone', async () => !(await handles()).includes('island'))
  const gone = await read('island')
  assert.equal(gone.ok, false, 'The native reader still finds an island after it was turned off')
  const mainAfterClose = await readMain('island closed')
  // 面板关掉、网页还给 Tauri 的那个窗口之后才销毁,所以 app 里不该再有面板类的窗口;原来那个窗口号也不该还显示着。
  const islandNumber = section.collapsed.native?.appkit?.windowNumber
  const leftover = mainAfterClose.appkit.app.windows.filter(window => window.class.includes(ISLAND_PANEL_CLASS) || (window.number === islandNumber && window.visible))
  if (leftover.length) fail('closed', [`windows left behind: ${JSON.stringify(leftover)}`])
  if (mainAfterClose.appkit.classChain.includes(ISLAND_PANEL_CLASS)) fail('closed', ['the main window carries the island class'])
  if (observersLostTheirSubclass(mainAfterClose.appkit)) fail('closed', ['the main window lost its key-value observing subclass'])
  if (JSON.stringify(mainAfterClose.appkit.classChain) !== JSON.stringify(mainBefore.appkit.classChain)) {
    fail('closed', [`the main window class chain changed from ${JSON.stringify(mainBefore.appkit.classChain)} to ${JSON.stringify(mainAfterClose.appkit.classChain)}`])
  }
  if (mainAfterClose.appkit.visible !== true) fail('closed', ['the main window is no longer visible'])
  section.settingsAfterDisable = await readSettings()
  assert.deepEqual(section.settingsAfterDisable, { enabled: false })
  const strays = strayWindows(mainAfterClose.appkit.app.windows, -1, visibleBefore)
  if (strays.length) fail('closed', [`windows that were not visible before are visible after the island closed: ${JSON.stringify(strays)}`])
  section.closed = { status: closed.value, nativeReadError: gone.error, mainWindow: keyUnchanged('closed', mainAfterClose),
    appWindows: mainAfterClose.appkit.app.windows, mainSwitch: await mainSwitch('closed', 'false'),
    windowsNotThereBefore: mainAfterClose.appkit.app.windows.filter(window => !numbersBefore.has(window.number)) }
  // 主窗口还能用:真的走一遍「更多 → 设置 → 关上」,和这条道开头走过的是同一条路。
  await switchWindow('main')
  await click('.topbar-more > summary')
  await click('#settings-open')
  await until('Main window opens settings after the island closed', () => execute('return Boolean(document.querySelector("#settings-drawer.is-open"))'))
  await click('#settings-close')
  await until('Main window closes settings after the island closed', () => execute('return !document.querySelector("#settings-drawer.is-open")'))
  const host = await invoke('island_status')
  assert.deepEqual(host, { ok: true, value: { supported: true, enabled: false } })
  section.closed.mainWindowWorks = true
  return section
}

/**
 * 最后一步:再打开小岛,带着它退出(和菜单里的「退出」同一条路:NSApp terminate:),看进程是不是干净地走了。
 * 调完以后 QA 包已经不在,后面不能再发任何驱动命令。
 * @param {IslandDriver & { exited: () => ({ code: number | null, signal: string | null } | undefined), crashes: Awaited<ReturnType<typeof watchCrashReports>> }} driver
 * @param {Record<string, any>} result
 */
export async function islandQuit(driver, result = {}) {
  const { command, invoke, switchWindow, until, exited, crashes } = driver
  result.how = 'NSApp terminate: (what the menu Quit item sends), requested through the QA-only cc-motion-qa-quit event'
  await switchWindow('main')
  const opened = await invoke('island_set_enabled', { enabled: true })
  if (!opened.ok) throw Error(`island_set_enabled(true) was refused before the quit check: ${opened.error}`)
  await until('Island window registered before quitting', async () => (await command('/window/handles')).includes('island'))
  const shown = await until('Island visible before quitting', async () => {
    const receipt = await nativeRead(driver, 'island')
    return receipt?.ok === true && receipt.native.appkit?.visible === true ? receipt.native : null
  })
  result.openAtQuit = { classChain: shown.appkit.classChain, visible: shown.appkit.visible, frame: shown.appkit.frame,
    appWindows: shown.appkit.app.windows }
  // 进程可能在这条请求回来之前就走了:连接断掉不算错,只看进程自己的退出结果。
  await switchWindow('main')
  await command('/execute/async', { script: EMIT, args: ['cc-motion-qa-quit', 'quit-like-the-menu'] }).catch(error => { result.quitRequest = String(error.message) })
  const deadline = Date.now() + 15000
  while (!exited() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 100))
  result.exit = exited() ?? null
  result.settingsAtExit = await readSettings()
  // 不干净的退出多等一会儿,把崩溃报告留下。
  const clean = result.exit?.code === 0 && result.exit.signal === null
  const reports = result.crashReports = await crashes.collect(clean ? 6000 : 30000)
  assert(result.exit, 'The QA application did not exit within 15 seconds of the quit request')
  assert.deepEqual(result.exit, { code: 0, signal: null }, `Quitting with the island open did not exit cleanly: ${JSON.stringify(result.exit)}`)
  assert.deepEqual(reports.ours, [], `Crash report written for the QA application: ${reports.ours.join(', ')}`)
  assert.deepEqual(result.settingsAtExit, { enabled: true }, 'Quitting changed the remembered island setting')
  return result
}
