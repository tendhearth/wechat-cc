// @vitest-environment happy-dom
// 小岛真窗口验收(macmini-embedded-island.mjs)自己的守卫:判原生事实的那几条、读页面的那两段、收尾,和 QA 包里多出来的原生读数。
// 真窗口那一趟只在测试机上跑;这里守的是「那一趟判得对不对」和「QA 这一侧没有多出能动别人东西的口子」。
import { readFileSync } from 'node:fs'
import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test, vi } from 'vitest'
import { mountIsland } from '../src/island/island-app.js'
import { createIslandFeed } from '../src/island/island-feed.js'
import { CUE_HEIGHT, CUE_WIDTH, PANEL_WIDTH, WING_CALM, WING_COUNT, windowSize } from '../src/island/island-model.js'
import { V1, v1 } from '../src/daemon-client.js'
import {
  CLICK, ISLAND_PANEL_CLASS, NONACTIVATING_PANEL, PAGE_STATE, QA_IDENTIFIER,
  askedSize, expectedCentre, islandLogLines, islandNativeFailures, islandSettingsPath, newCrashReports, resetIslandSetting, strayWindows,
} from './macmini-embedded-island.mjs'

const source = path => readFileSync(new URL(path, import.meta.url), 'utf8')
/** 去掉注释再查:说明文字里提到的词不算代码。 */
const code = text => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')

const screen = { frame: { x: 0, y: 0, width: 1920, height: 1080 }, visibleFrame: { x: 0, y: 0, width: 1920, height: 1055 }, backingScale: 1, first: true, safeTop: 0, auxLeft: 0, auxRight: 0 }
/** 一份对得上的回执:136x25 的面板贴着 1920x1080 的屏幕顶边居中。 */
const good = (over = {}) => ({ appkit: {
  classChain: ['NSKVONotifying_CCIslandPanel', ISLAND_PANEL_CLASS, 'NSPanel', 'NSWindow', 'NSResponder', 'NSObject'], isPanel: true,
  keyValueObserved: true, observedKeyPaths: ['contentLayoutRect', 'titlebarAppearsTransparent'],
  styleMask: NONACTIVATING_PANEL, nonactivatingPanel: true, borderless: true, opaque: false, backgroundAlpha: 0,
  canBecomeKey: false, canBecomeMain: false, key: false, main: false,
  level: 26, levels: { normal: 0, floating: 3, mainMenu: 24, status: 25, popUpMenu: 101 }, visible: true, windowNumber: 41,
  frame: { x: 892, y: 1055, width: 136, height: 25 }, screen, collectionBehavior: 337, canJoinAllSpaces: true, fullScreenAuxiliary: true,
  hidesOnDeactivate: false, hasShadow: false, movable: false, trackingAreas: 1, app: { keyWindowNumber: 40 }, ...over,
} })
const asked = { width: 136, height: 25 }

test('a non-activating panel that hugs the screen top, centred, at the asked size passes; every single deviation is named', () => {
  expect(islandNativeFailures(good(), asked)).toEqual([])
  // 没人观察的面板(没有那层子类)也算对上;旧的 QA 包不报观察这两项,也不因此判错。
  expect(islandNativeFailures(good({ classChain: [ISLAND_PANEL_CLASS, 'NSPanel', 'NSWindow'], keyValueObserved: false, observedKeyPaths: [] }), asked)).toEqual([])
  expect(islandNativeFailures(good({ keyValueObserved: undefined, observedKeyPaths: undefined }), asked)).toEqual([])
  const one = (over, sentence) => {
    const failures = islandNativeFailures(good(over), asked)
    expect(failures, JSON.stringify(over)).toHaveLength(1)
    expect(failures[0]).toContain(sentence)
  }
  one({ classChain: ['TaoWindow', 'NSPanel', 'NSWindow'] }, `no ${ISLAND_PANEL_CLASS}`)
  // 有人直接给窗口对象换了类,把观察用的那层子类换掉了:观察还登记着,类链上却没有那一层。
  one({ classChain: [ISLAND_PANEL_CLASS, 'NSPanel', 'NSWindow'], keyValueObserved: false }, 'the observing subclass is gone')
  one({ styleMask: 0 }, 'lacks the non-activating bit')
  one({ nonactivatingPanel: false }, 'lacks the non-activating bit')
  one({ borderless: false }, 'has a title bar')
  one({ opaque: true }, 'not see-through')
  one({ backgroundAlpha: 1 }, 'not see-through')
  one({ backgroundAlpha: undefined }, 'not see-through')
  one({ canBecomeKey: true }, 'canBecomeKeyWindow is true')
  one({ canBecomeMain: true }, 'canBecomeMainWindow is true')
  one({ key: true }, 'is the key or main window')
  one({ app: { keyWindowNumber: 41 } }, "is the app's key window")
  one({ level: 24 }, 'not above the main menu level 24')
  one({ level: 3 }, 'not above the main menu level 24')
  one({ visible: false }, 'not visible')
  one({ fullScreenAuxiliary: false }, 'collection behaviour')
  one({ hidesOnDeactivate: true }, 'hides when the app deactivates')
  one({ movable: true }, 'shadow or can be dragged')
  one({ trackingAreas: 0 }, 'no tracking area')
  one({ frame: { x: 930, y: 1055, width: 60, height: 25 } }, 'frame is 60x25, the page asked for 136x25')
  one({ frame: { x: 892, y: 1030, width: 136, height: 25 } }, 'is not the screen top 1080')
  one({ frame: { x: 890, y: 1055, width: 136, height: 25 } }, 'centre 958 is not 960')
  one({ screen: null }, 'on no screen')
  // 普通窗口(网页没搬进面板)过不了:不是面板、没有面板类。
  expect(islandNativeFailures(good({ classChain: ['TaoWindow', 'NSWindow'], isPanel: false }), asked)).toHaveLength(2)
  expect(islandNativeFailures({ appkit: null }, asked)).toEqual(['no AppKit facts for the island window'])
  expect(islandNativeFailures({ appkit: { error: 'boom' } }, asked)).toEqual(['AppKit facts failed: boom'])
  expect(islandNativeFailures(undefined, asked)).toEqual(['no AppKit facts for the island window'])
})

test('only windows that became visible while the island is open, other than the island itself, are strays', () => {
  const windows = [{ number: 40, visible: true, class: 'NSKVONotifying_TaoWindow' }, { number: 41, visible: true, class: 'NSKVONotifying_CCIslandPanel' },
    { number: 42, visible: false, class: 'NSKVONotifying_TaoWindow' }]
  expect(strayWindows(windows, 41, new Set([40]))).toEqual([])
  // Tauri 给小岛建的那个窗口露了面。
  expect(strayWindows([...windows.slice(0, 2), { ...windows[2], visible: true }], 41, new Set([40]))).toEqual([{ ...windows[2], visible: true }])
  // 关掉以后面板还显示着。
  expect(strayWindows(windows, -1, new Set([40]))).toEqual([windows[1]])
  expect(strayWindows(undefined, 41, new Set())).toEqual([])
})

test('the island centres on the notch when the screen has one, on the screen otherwise', () => {
  expect(expectedCentre(screen)).toBe(960)
  expect(expectedCentre({ frame: { x: 0, y: 0, width: 1512, height: 982 }, safeTop: 32, auxLeft: 650, auxRight: 662 })).toBe(750)
  // 外接屏排在主屏右边:原点不是 0。
  expect(expectedCentre({ frame: { x: 1512, y: 0, width: 2560, height: 1440 } })).toBe(2792)
  // 奇数宽的屏幕上窗口落在整数点,和正中差半个点:算对上。
  expect(islandNativeFailures(good({ screen: { ...screen, frame: { x: 0, y: 0, width: 1921, height: 1080 } } }), asked)).toEqual([])
})

test('the asked size is computed the way the page computes it', () => {
  const vars = (wing, panel = 0) => ({ notch: 200, bar: 32, wing, panel, panelWidth: PANEL_WIDTH, cueWidth: CUE_WIDTH, cueHeight: CUE_HEIGHT })
  const model = (wing, expanded, cue, panel = 0) => windowSize({ notchWidth: 200, barHeight: 32, wing, expanded, cue, panel })
  expect(askedSize({ expanded: 'false', cue: 'false', vars: vars(WING_COUNT) })).toEqual(model(WING_COUNT, false, false))
  expect(askedSize({ expanded: 'false', cue: 'true', vars: vars(WING_CALM) })).toEqual(model(WING_CALM, false, true))
  expect(askedSize({ expanded: 'true', cue: 'false', vars: vars(WING_COUNT, 138) })).toEqual(model(WING_COUNT, true, false, 138))
  // 没有刘海的屏:收起时就是两侧那两块。
  expect(askedSize({ expanded: 'false', cue: 'false', vars: { ...vars(WING_COUNT), notch: 0, bar: 24 } })).toEqual({ width: 136, height: 24 })
  expect(() => askedSize({ expanded: 'false', cue: 'false', vars: { ...vars(WING_COUNT), bar: NaN } })).toThrow('did not publish bar')
  expect(() => askedSize({ expanded: 'false', cue: 'false' })).toThrow('did not publish notch')
})

test('only crash reports that appeared during the run and carry the QA process name count', () => {
  const before = ['Tendhearth CC Motion QA-2026-12-01-101010.ips', 'Other-2026-12-13-090909.ips']
  const after = [...before, 'Tendhearth CC Motion QA-2026-12-14-121212.ips', 'Other-2026-12-14-121213.ips', 'Tendhearth CC-2026-12-14-121214.ips']
  expect(newCrashReports(before, after, 'Tendhearth CC Motion QA')).toEqual({
    added: after.slice(2), ours: ['Tendhearth CC Motion QA-2026-12-14-121212.ips'],
  })
  expect(newCrashReports(before, before, 'Tendhearth CC Motion QA')).toEqual({ added: [], ours: [] })
})

test('the receipt keeps what the QA application said about the island, and its last words', async () => {
  const output = await fs.mkdtemp(join(tmpdir(), 'cc-island-log-'))
  try {
    expect(await islandLogLines(output)).toEqual([])
    await fs.writeFile(join(output, 'qa-app.log'), ['embedded driver ready', 'island: the island window could not become a non-activating panel',
      'unrelated line', "*** Terminating app due to uncaught exception 'NSRangeException'", "thread 'main' panicked at src/lib.rs"].join('\n'))
    expect(await islandLogLines(output)).toEqual(['island: the island window could not become a non-activating panel',
      "*** Terminating app due to uncaught exception 'NSRangeException'", "thread 'main' panicked at src/lib.rs"])
  } finally { await fs.rm(output, { recursive: true, force: true }) }
})

// 2026-12-14 homebot 头两次真窗口验收:island_set_enabled(true) 都回「the island window could not become a non-activating panel」。
// 原来的做法是拿 Tauri 的窗口对象换成面板类,见到键值观察用的那层子类就不换;可那一层永远在 —— 主窗口的类是
// NSKVONotifying_TaoWindow,把网页请出窗口以后也还在(系统自己观察着标题栏和底色那几样)。所以小岛改成自己建一个面板、
// 把网页搬进去。真正的红/绿在测试机那一趟;这里守住写法:不再给任何对象换类,面板建的时候就带着「不激活」,网页有去有回。
test('the island is a panel of its own that borrows the web content, and gives it back before it closes', () => {
  const native = code(source('../src-tauri/src/island_native.m'))
  for (const forbidden of [/object_setClass/, /objc\/runtime\.h/, /class_getInstanceSize/, /_setPreventsActivation/, /methodForSelector/, /NSSelectorFromString/]) {
    expect(native, String(forbidden)).not.toMatch(forbidden)
  }
  const adopt = native.slice(native.indexOf('bool cc_island_adopt('), native.indexOf('void cc_island_release('))
  const release = native.slice(native.indexOf('void cc_island_release('))
  const inOrder = (text, parts) => {
    const at = parts.map(part => text.indexOf(part))
    expect(at.every(index => index > -1), JSON.stringify(parts.filter((_, index) => at[index] < 0))).toBe(true)
    expect(at).toEqual([...at].sort((x, y) => x - y))
  }
  inOrder(adopt, ['NSView *content = host.contentView;', '[[CCIslandPanel alloc] initWithContentRect:host.frame',
    'styleMask:NSWindowStyleMaskBorderless | NSWindowStyleMaskNonactivatingPanel', 'panel.opaque = NO;', 'panel.backgroundColor = NSColor.clearColor;',
    'panel.level = NSMainMenuWindowLevel + 2;', 'host.contentView = [[NSView alloc] initWithFrame:NSZeroRect];', 'panel.contentView = content;',
    'islandWindow = window;', 'addTrackingArea:islandTrackingArea'])
  inOrder(release, ['cc_island_stop_watching();', 'NSView *content = panel.contentView;', 'panel.contentView = [[NSView alloc] initWithFrame:NSZeroRect];',
    'host.contentView = content;', '[panel close];', 'islandWindow = nil;'])
  // Tauri 的那个窗口从头到尾不显示:这个文件里显示窗口只有一处,显示的是面板。
  expect(native.match(/orderFront|makeKeyAndOrderFront|orderOut/g)).toEqual(['orderFront'])
  expect(native).toContain('[islandWindow orderFrontRegardless];')
  expect(native).toMatch(/@interface CCIslandPanel : NSPanel[\s\S]*?- \(BOOL\)canBecomeKeyWindow \{ return NO; \}\s*- \(BOOL\)canBecomeMainWindow \{ return NO; \}/)
})

test('resetting the remembered switch touches only the QA application file, and never creates one', async () => {
  const home = await fs.mkdtemp(join(tmpdir(), 'cc-island-setting-'))
  try {
    const path = islandSettingsPath(home)
    expect(path).toBe(join(home, 'Library/Application Support', QA_IDENTIFIER, 'ui/island-v1.json'))
    // QA 包还没写过:什么都不建。
    expect(await resetIslandSetting(path)).toBe(false)
    expect(await fs.readdir(home)).toEqual([])
    await fs.mkdir(join(path, '..'), { recursive: true })
    for (const left of ['{"enabled":true}', '{"enabled":false}', 'not json']) {
      await fs.writeFile(path, left)
      expect(await resetIslandSetting(path)).toBe(true)
      expect(await fs.readFile(path, 'utf8')).toBe('{"enabled":false}')
    }
    // 正式 app 的那一份、别的文件:不碰。
    const product = join(home, 'Library/Application Support/com.tendhearth.wechat-cc/ui/island-v1.json')
    await fs.mkdir(join(product, '..'), { recursive: true })
    await fs.writeFile(product, '{"enabled":true}')
    await expect(resetIslandSetting(product)).rejects.toThrow('Only the isolated QA application setting')
    await expect(resetIslandSetting(join(home, 'Library/Application Support', QA_IDENTIFIER, 'ui/other.json'))).rejects.toThrow('Only the isolated QA application setting')
    expect(await fs.readFile(product, 'utf8')).toBe('{"enabled":true}')
  } finally { await fs.rm(home, { recursive: true, force: true }) }
})

afterEach(() => { document.body.replaceChildren() })

// 真的小岛页面(island-app / island-feed)接上 QA 包里那份假的后台(desk-ipc.mjs),再用验收脚本读页面的那两段去读:
// 测试机上那一趟看到的数字、要的窗口大小、收起时没有命令,都得先在这里对得上。
test('the offline fake drives the real island page, and the acceptance reads what the page asked its host for', async () => {
  const { invoke } = await import('../art/cc-v1/native-motion-qa/desk-ipc.mjs')
  // 和 api.js 的 invokeWorkbenchApi 同一个形状:页面只经 ipc.js 的 invoke('daemon_request', …) 出去。
  const invokeApi = (method, path, body) => invoke('daemon_request', { method, path, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) })
  const root = document.createElement('main')
  root.id = 'island'
  document.body.replaceChildren(root)
  const sizes = []
  let handlers
  const host = { preview: false, connect: async h => { handlers = h; h.onLayout({ notchWidth: 0, barHeight: 24 }) }, setSize: size => { sizes.push(size) } }
  const island = mountIsland({ root, feed: createIslandFeed({ invokeApi, waitMs: 100 }), host,
    focus: sessionId => v1(invokeApi, V1.cli.focus, { body: { session_id: sessionId } }) })
  const state = () => new Function(PAGE_STATE)()
  try {
    await vi.waitFor(() => expect(state().count).toBe('1'))
    const collapsed = state()
    expect(collapsed).toMatchObject({ tone: 'waiting', expanded: 'false', cue: 'false', barLabel: '1 条终端会话在等你', panelHidden: true, showsCommand: false, rows: [] })
    expect(collapsed.command).toBe('bun run qa-island-probe')
    expect(root.innerHTML).not.toContain('qa-island-probe')
    expect(askedSize(collapsed)).toEqual({ width: 2 * WING_COUNT, height: 24 })
    expect(sizes.at(-1)).toEqual(askedSize(collapsed))
    expect(collapsed.fake.focus).toEqual([])
    expect(collapsed.fake.reads).toBeGreaterThanOrEqual(1)

    handlers.onPointer(true, { x: 8, y: 8 })
    const expanded = state()
    expect(expanded).toMatchObject({ expanded: 'true', panelHidden: false, showsCommand: true, groups: ['在等你', '在做'], footer: '1 条在等你,1 条在做' })
    expect(expanded.rows.map(row => [row.session, row.tone])).toEqual([['qa-island-wait', 'waiting'], ['qa-island-run', 'running']])
    expect(expanded.rows[0].text).toContain('qa-island-project')
    expect(expanded.rows[0].text).toContain('bun run qa-island-probe')
    expect(askedSize(expanded).width).toBe(PANEL_WIDTH)
    expect(askedSize(expanded).height).toBeGreaterThan(24)
    expect(sizes.at(-1)).toEqual(askedSize(expanded))

    expect(new Function(CLICK)('.island-row-main[data-session="qa-island-wait"]')).toBe(true)
    expect(new Function(CLICK)('.island-row-main[data-session="nobody"]')).toBe(false)
    await vi.waitFor(() => expect(state().expanded).toBe('false'))
    const after = state()
    expect(after).toMatchObject({ tone: 'calm', count: null, showsCommand: false })
    expect(after.fake.focus).toEqual([{ session_id: 'qa-island-wait' }])
    expect(askedSize(after)).toEqual({ width: 2 * WING_CALM, height: 24 })
    expect(sizes.at(-1)).toEqual(askedSize(after))
  } finally { island.destroy() }
})

test('the acceptance posts no system input and resets the remembered switch around the QA application', () => {
  const island = code(source('./macmini-embedded-island.mjs'))
  for (const forbidden of ['osascript', 'cliclick', 'CGEvent', 'System Events', '/actions', 'child_process', 'pointerMove', 'keyDown', 'set_focus', 'setFocus']) {
    expect(island, forbidden).not.toContain(forbidden)
  }
  // 发得出去的事件只有三种:页面的鼠标事件(宿主 → 页面的那一条)、原生读数、退出。
  expect([...new Set([...island.matchAll(/\bemit\((['"])([^'"]+)\1/g)].map(match => match[2]))].sort()).toEqual(['cc-motion-qa-native-read', 'island://pointer'])
  expect(island.match(/script: EMIT, args: \[([^\]]*)\]/g)).toEqual(["script: EMIT, args: [event, payload]", "script: EMIT, args: ['cc-motion-qa-quit', 'quit-like-the-menu']"])
  const embedded = source('./macmini-embedded-ui.mjs')
  const at = text => { const index = embedded.indexOf(text); expect(index, text).toBeGreaterThan(-1); return index }
  // 起 QA 包之前开关先回到「关」,收尾时再回一次。
  expect(at('await resetIslandSetting()')).toBeLessThan(at('const child = spawn(executable'))
  expect(embedded.lastIndexOf('resetIslandSetting()')).toBeGreaterThan(at("child.kill('SIGTERM')"))
  // 只在桌面那条道里跑,排在原有检查之后;没对上的原生事实让这一趟失败;带着小岛退出是最后一步。
  expect(at('await islandAcceptance(islandDriver, report.island)')).toBeGreaterThan(at("report.checks.push('native CLI and daemon requests blocked'"))
  expect(at("assert.deepEqual(report.island.failures, [], 'Island native facts did not hold')")).toBeGreaterThan(at('await islandAcceptance(islandDriver, report.island)'))
  expect(at('await islandQuit(')).toBeGreaterThan(at("assert.deepEqual(report.island.failures, [], 'Island native facts did not hold')"))
  expect(embedded.indexOf('report.ok = true', at('await islandQuit('))).toBeLessThan(at("await ready('main')"))
})

test('the QA native reader stays read-only: three labels, AppKit facts, and one way to quit like the menu', () => {
  const rust = code(source('../src-tauri/src/qa_webdriver_native.rs'))
  expect(rust).toContain('const READABLE: [&str; 3] = ["main", "companion", "island"];')
  expect(rust).toContain('if !READABLE.contains(&request.label.as_str())')
  expect([...rust.matchAll(/app\.listen\("([^"]+)"/g)].map(match => match[1])).toEqual(['cc-motion-qa-native-read', 'cc-motion-qa-quit'])
  expect(rust).toContain('is_ok_and(|word| word == "quit-like-the-menu")')
  expect([...rust.matchAll(/fn (cc_qa_\w+)\(/g)].map(match => match[1])).toEqual(['cc_qa_window_facts', 'cc_qa_quit'])
  const native = code(source('../src-tauri/src/qa_webdriver_native.m'))
  // 不发事件、不动窗口、不换类、不调系统没公开的方法。
  for (const forbidden of [/CGEvent/, /postEvent/, /sendEvent/, /setFrame/, /orderFront/, /orderOut/, /makeKey/, /\bactivate/, /setLevel/, /\.level\s*=/, /styleMask\s*[|&]?=/,
    /performClick/, /performSelector/, /methodForSelector/, /object_setClass/, /\bclose\]/, /mouseDown/, /keyDown/, /CGWindowList/, /NSAppleScript/, /AXUIElement/]) {
    expect(native, String(forbidden)).not.toMatch(forbidden)
  }
  expect(native.match(/\[NSApp terminate:nil\]/g)).toHaveLength(1)
  expect([...native.matchAll(/^(?:size_t|void|bool|int) (cc_qa_\w+)\(/gm)].map(match => match[1])).toEqual(['cc_qa_window_facts', 'cc_qa_quit'])
  // 只有 QA 包(feature qa-webdriver)才编进这份原生代码;正式构建里没有。
  const build = source('../src-tauri/build.rs')
  expect(build).toMatch(/if std::env::var_os\("CARGO_FEATURE_QA_WEBDRIVER"\)\.is_some\(\) \{\s*cc::Build::new\(\)\.file\("src\/qa_webdriver_native\.m"\)[^\n]*\n\s*\}/)
  expect(build.match(/\.file\("src\/qa_webdriver_native\.m"\)/g)).toHaveLength(1)
  const cargo = source('../src-tauri/Cargo.toml')
  expect(cargo.match(/^default\s*=.*$/m)?.[0] ?? '').not.toContain('qa-webdriver')
})
