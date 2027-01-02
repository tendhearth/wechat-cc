// Runs ONLY inside the mini's isolated process; no system pointer APIs.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdir, readFile, writeFile, realpath } from 'node:fs/promises'
import { createWriteStream } from 'node:fs'
import { homedir } from 'node:os'
import { join, relative } from 'node:path'
import { assertExpectedSource, assertLaneAllowed, isInsideLab, miniConfiguration, assertEmbeddedEndpoint, offlineEnvironment } from './macmini-ui-protocol.mjs'
import { webPickAcceptance } from './macmini-embedded-web-pick.mjs'
import { islandAcceptance, islandLogLines, islandQuit, resetIslandSetting, watchCrashReports } from './macmini-embedded-island.mjs'

const mini = miniConfiguration({ computerName: execFileSync('/usr/sbin/scutil', ['--get', 'ComputerName'], { encoding: 'utf8' }).trim(),
  homeDir: homedir(), platformName: process.platform })
// 这份脚本会开出真实的 QA 窗口:有人在用的那台机器上直接拒绝,不管是谁、从哪条路调起来的。
assertLaneAllowed(mini, 'embedded')
const endpoint = assertEmbeddedEndpoint('http://127.0.0.1:4199')
const lab = await realpath(mini.labHome)
const desk = process.argv[2] === '--desk'
if (desk && (!process.env.CC_UI_DESK_ROOT || !process.env.CC_UI_DESK_SOURCE)) throw Error('Desktop QA snapshot identity is required')
const root = await realpath(desk ? process.env.CC_UI_DESK_ROOT : mini.root)
assert(isInsideLab(lab, root))
const output = await realpath(process.env.CC_UI_ARTIFACT_DIR)
assert(isInsideLab(join(root, 'artifacts'), output))
const app = await realpath(join(root, 'native-target/debug/bundle/macos/Tendhearth CC Motion QA.app'))
assert(isInsideLab(root, app))
const plist = join(app, 'Contents/Info.plist')
const info = key => execFileSync('/usr/libexec/PlistBuddy', ['-c', `Print :${key}`, plist], { encoding: 'utf8' }).trim()
assert.equal(info('CFBundleIdentifier'), 'com.tendhearth.cc-motion-qa-20261029')
const name = info('CFBundleExecutable')
assert(name && !name.includes('/') && name !== '.' && name !== '..')
const executable = await realpath(join(app, 'Contents/MacOS', name))
assert(isInsideLab(join(app, 'Contents/MacOS'), executable))
const snapshot = desk ? JSON.parse(await readFile(join(root, 'snapshot.json'), 'utf8')) : null
if (desk) {
  const receipt = JSON.parse(await readFile(join(root, 'embedded-desk-build.json'), 'utf8'))
  assertExpectedSource(process.env.CC_UI_DESK_SOURCE, snapshot.commit)
  assert.equal(receipt.commit, snapshot.commit)
  assert.equal(receipt.tree, snapshot.sourceTree)
  const binaryHash = execFileSync('/usr/bin/shasum', ['-a', '256', executable], { encoding: 'utf8' }).split(/\s+/)[0]
  assert.equal(receipt.binaryHash, binaryHash)
}
const stateRoot = join(output, 'app-state')
const environment = { ...process.env, ...offlineEnvironment({
  bundleId: info('CFBundleIdentifier'),
  appPath: join(mini.labHome, relative(lab, app)),
  stateRoot: join(mini.labHome, relative(lab, stateRoot)),
}) }
for (const folder of ['daemon', 'workbench']) await mkdir(join(stateRoot, folder), { recursive: true, mode: 0o700 })

async function api(path, body, method = body ? 'POST' : 'GET') {
  const response = await fetch(endpoint + path, { method, redirect: 'error', signal: AbortSignal.timeout(20000),
    ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}) })
  const result = await response.json()
  if (!response.ok) throw Error(result.value?.message ?? `Embedded WebDriver ${response.status}`)
  return result.value
}
try { await api('/status'); throw Error('The embedded port is already in use; refusing to attach to another run') }
catch (error) { if (!error.message.includes('fetch failed')) throw error }

// 小岛的开关记在 QA 包自己的 app 数据目录里,跨次运行留着:起包之前先回到「关」,这一趟不会带着上一趟的小岛启动。
await resetIslandSetting()
const log = createWriteStream(join(output, 'qa-app.log'))
const child = spawn(executable, [], { env: environment, stdio: ['ignore', 'pipe', 'pipe'] })
child.stdout.pipe(log, { end: false }); child.stderr.pipe(log, { end: false })
let exit, spawnError, session
child.once('exit', (code, signal) => { exit = { code, signal } })
child.once('error', error => { spawnError = error })
const report = { sourceCommit: snapshot?.commit ?? execFileSync('/usr/bin/git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
  ...(snapshot ? { sourceTree: snapshot.sourceTree } : { sourceDirty: Boolean(execFileSync('/usr/bin/git', ['status', '--porcelain'], { encoding: 'utf8' }).trim()) }),
  app, identifier: info('CFBundleIdentifier'), pid: child.pid, endpoint,
  input: 'synthetic WebKit DOM events and HTMLElement.click(); no hardware hit testing or global mouse input', checks: [] }

async function until(label, callback, timeout = 20000) {
  const deadline = Date.now() + timeout
  let failure
  while (Date.now() < deadline) {
    if (spawnError) throw spawnError
    if (exit) throw Error(`QA application exited: ${JSON.stringify(exit)}`)
    try { const value = await callback(); if (value) return value } catch (error) { failure = error }
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw Error(`${label} timed out${failure ? ': ' + failure.message : ''}`)
}

async function run() {
  await until('Embedded service', async () => (await api('/status')).ready)
  const created = await api('/session', { capabilities: { alwaysMatch: {
    browserName: 'tauri', 'wdio:tauriServiceOptions': { windowLabel: 'main' },
  } } })
  session = created.sessionId
  assert(session)
  const command = (path, body, method) => api(`/session/${session}${path}`, body, method)
  report.sessionCapabilities = created.capabilities
  // Recovery-aware native WebKit evaluation is safe to redispatch only for
  // these read-only readiness probes. Never retry a gesture or native mutation.
  const ready = label => until(`${label} initialized WebKit`, () => api('/wdio/eval', {
    window_label: label, timeout_ms: 5000,
    script: label === 'main'
      ? 'arguments[arguments.length-1]({ok:true,value:document.readyState==="complete" && Boolean(window.__TAURI__) && document.getElementById("native-state")?.textContent.includes("native QA ready")});'
      : 'arguments[arguments.length-1]({ok:true,value:window.__ccMotionQAReady===true && document.getElementById("pet-sprite")?.naturalWidth>0});',
  }))
  const execute = (script, args = []) => command('/execute/sync', { script, args })
  const invoke = (name, args = {}) => command('/execute/async', {
    script: 'const done=arguments[arguments.length-1]; window.__TAURI__.core.invoke(arguments[0],arguments[1]).then(value=>done({ok:true,value})).catch(error=>done({ok:false,error:String(error)}));', args: [name, args],
  })
  const click = async selector => {
    const element = await command('/element', { using: 'css selector', value: selector })
    const id = element['element-6066-11e4-a52e-4f735466cecf']
    assert(id, `No element for ${selector}`)
    await command(`/element/${id}/click`, {})
  }
  const switchWindow = handle => command('/window', { handle })
  const nativeSequence = () => execute('return window.__ccMotionQACalls?.at(-1)?.sequence ?? 0')
  const nativeSettled = async (name, after) => {
    const receipt = await until(`Native ${name} acknowledgement`, () => execute('return window.__ccMotionQACalls?.find(value=>value.command===arguments[0] && value.sequence>arguments[1]) ?? null', [name, after]))
    assert.equal(receipt.ok, true, receipt.error)
    return receipt
  }
  const nativeClick = async (selector, name) => {
    const sequence = await nativeSequence(); await click(selector); await nativeSettled(name, sequence)
  }
  const screenshot = async name => {
    const path = join(output, name + '.png')
    await writeFile(path, Buffer.from(await command('/screenshot'), 'base64'))
    return path
  }
  if (desk) {
    await until('Desktop running in native WebKit', () => execute(
      'return document.documentElement.dataset.mode==="dashboard" && Boolean(window.__ccDeskQAReceipt) && Boolean(window.__TAURI__)',
    ))
    await execute(`
      const errors = window.__ccDeskQAErrors = [], original = console.error
      const keep = value => { if (errors.length < 20) errors.push(String(value?.stack ?? value).slice(0, 500)) }
      console.error = (...args) => { args.forEach(keep); original(...args) }
      addEventListener('error', event => keep(event.error ?? event.message))
      addEventListener('unhandledrejection', event => keep(event.reason))
      return true
    `)
    const refused = await invoke('wechat_cli_json', { args: ['status'] })
    assert.equal(refused.ok, false)
    assert.match(refused.error, /CLI and daemon execution are disabled/)
    const daemonRefused = await invoke('daemon_request', { method: 'GET', path: '/v1/model' })
    assert.equal(daemonRefused.ok, false)
    assert.match(daemonRefused.error, /Daemon requests are disabled/)
    await click('.topbar-more > summary')
    await click('#settings-open')
    await until('Settings drawer settled', () => execute(`
      const drawer = document.querySelector('#settings-drawer.is-open');
      if (!drawer) return false;
      // A locked console can pause WebKit's compositor clock mid-transition.
      getComputedStyle(drawer).transform;
      for (const animation of drawer.getAnimations()) animation.finish();
      return true;
    `))
    await click('#settings-assignments > summary')
    // 共用画面画在 shadow root 里,从 document 找不到;驱动的元素查找也进不去,所以在里面找、在里面点。
    const shared = (body, args = []) => execute(`const root = document.querySelector('#settings-assignments [data-assignments]')?.shadowRoot; if (!root) return false; ${body}`, args)
    const press = selector => until(`Press ${selector}`, () => shared('const el = root.querySelector(arguments[0]); el?.click(); return Boolean(el)', [selector]))
    const chat = '[data-testid="assignment-chat"]', choice = '[data-testid="assignment-model-gemini-4-hydrogen-medium"]'
    await until('Stored Agy model displayed', () => shared('return root.querySelector(arguments[0])?.textContent.includes("carbon")', [chat]))
    await press('[data-testid="assignment-chat-open"]')
    await press(choice)
    await until('New model confirmed', () => shared(`
      const picked = root.querySelector(arguments[1]);
      if (picked?.getAttribute('aria-checked') !== 'true' || !root.querySelector(arguments[0]).textContent.includes('hydrogen')) return false;
      picked.scrollIntoView({block:'nearest'});
      const rect = picked.getBoundingClientRect();
      return rect.width > 0 && rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight;
    `, [chat, choice]))
    await screenshot('desktop-model')
    await click('#settings-close')

    await click('.conversation-add summary')
    await click('.conversation-add-items button:first-child')
    const retry = '.task-entry-dialog [data-entry-action="retry-options"]'
    await until('Temporary entry outage can be retried', () => execute('return Boolean(document.querySelector(arguments[0]))', [retry]))
    const original = '保留这份交办要求'
    await execute('const input=document.querySelector(".task-entry-dialog textarea");input.value=arguments[0];input.dispatchEvent(new Event("input",{bubbles:true}));return true', [original])
    await screenshot('desktop-entry-recovery')
    await click(retry)
    await until('Options reloaded and submission available', () => execute('const send=document.querySelector(".task-entry-dialog button[type=submit]");return Boolean(send && !send.disabled)'))
    assert.equal(await execute('return document.querySelector(".task-entry-dialog textarea").value'), original)
    assert.equal(await execute('return document.querySelector(".task-entry-dialog select[name=provider]").value'), 'codex')
    await click('.task-entry-form header [data-entry-action="cancel"]')
    await command('/window/rect', { ...await command('/window/rect'), width: 1096, height: 854 })
    // A locked mini keeps WebKit hidden. Exercise the foreground reading flow with
    // synthetic IPC and record the real visibility before simulating that lifecycle.
    report.projectReading = await execute(`
      const originalVisibility = document.visibilityState
      const simulated = originalVisibility === 'hidden'
      if (simulated) {
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
        Object.defineProperty(document, 'hidden', { configurable: true, value: false })
        document.dispatchEvent(new Event('visibilitychange'))
      }
      return { originalVisibility, simulated, width: innerWidth }
    `)
    try {
      const recap = '[data-place-recap="qa-review-40"]'
      await until('Recap source available in the wide desk', () => execute('return Boolean(document.querySelector(arguments[0]))', [recap]))
      await click('[data-place-key="p:0000000000000001"] .place-row')
      await click('[data-thread-session="terminal:qa-review-37"]')
      const context = '.thing-terminal:not([hidden]) .thing-context'
      await until('Historic Claude context folded', () => execute('const d=document.querySelector(arguments[0]);return d && !d.open && d.textContent.includes("测试恢复记录")', [context]))
      await screenshot('desktop-project-history')
      await click(context + ' summary')
      assert.equal(await execute('return document.querySelector(arguments[0]).open', [context]), true)
      await click(recap)
      await until('Recap opened the Codex conversation', () => execute(`
        return document.querySelector('.thing-terminal:not([hidden])')?.textContent.includes('build 40 已提交。')
          && document.querySelector('[data-thread-session][aria-pressed="true"]')?.textContent.includes('提交外测审核')
      `))
      const projectContext = '.thing-terminal:not([hidden]) .thing-context'
      assert(await execute(`
        const info = document.querySelector(arguments[0]);
        return info && !info.open && info.querySelector('summary').textContent === 'Codex 加载了项目说明'
          && info.querySelector('pre').textContent.includes('合成项目约定');
      `, [projectContext]), 'Project instructions must be available as a closed disclosure')
      const compose = '.thing-terminal:not([hidden]) .thing-compose'
      const draft = '请再核对外测状态'
      await execute(`
        const input = document.querySelector(arguments[0] + ' textarea');
        if (input.disabled) throw Error('Busy transcript cannot draft');
        input.value = arguments[1]; input.dispatchEvent(new Event('input',{bubbles:true})); return true;
      `, [compose, draft])
      assert(await execute("return document.querySelector(arguments[0] + ' [type=submit]').disabled", [compose]))
      const group = '.thing-terminal:not([hidden]) .thing-steps'
      const ink = group + ' .thing-working-ink'
      const working = await until('Two live steps in the Codex conversation', () => execute(`
        const el = document.querySelector(arguments[0]), count = el?.closest('summary')?.querySelector('.thing-step-count');
        if (!el?.getClientRects().length || !count?.textContent.includes('2')) return null;
        return { label: el.textContent, countAnimations: count.getAnimations().length,
          animated: el.getAnimations().length, reduced: matchMedia('(prefers-reduced-motion: reduce)').matches,
          forced: matchMedia('(forced-colors: active)').matches };
      `, [ink]))
      assert.equal(working.label, '正在做')
      assert.equal(working.countAnimations, 0)
      assert.equal(working.animated, working.reduced || working.forced ? 0 : 1)
      const focusedAction = '#thing-thread .thing-heading [data-terminal-focus="qa-review-40"]'
      assert(await execute('return Boolean(document.querySelector(arguments[0])?.getClientRects().length)', [focusedAction]),
        'The selected terminal action should appear in the heading')
      report.workingInk = working
      // The locked desktop can suspend the compositor clock. Sample the authored
      // animation at known phases and compare only the pixels inside the label.
      const samples = []
      for (const phase of working.animated ? [0.05, 0.47, 0.64] : [0]) {
        const rect = await execute(`
          const el = document.querySelector(arguments[0]);
          el.scrollIntoView({block:'nearest'});
          const a = el.getAnimations()[0];
          if (a) { a.pause(); a.currentTime = Number(a.effect.getTiming().duration) * arguments[1]; }
          const r = el.getBoundingClientRect();
          return { x:r.x, y:r.y, w:r.width, h:r.height, viewportWidth:innerWidth, viewportHeight:innerHeight,
            position:getComputedStyle(el).backgroundPosition };
        `, [ink, phase])
        const name = 'desktop-working-' + Math.round(100 * phase)
        const frame = await screenshot(name)
        const png = await readFile(frame)
        const sx = png.readUInt32BE(16) / rect.viewportWidth, sy = png.readUInt32BE(20) / rect.viewportHeight
        const crop = join(output, name + '-ink.png')
        execFileSync('/usr/bin/sips', ['-c', String(Math.ceil(rect.h * sy)), String(Math.ceil(rect.w * sx)),
          '--cropOffset', String(Math.floor(rect.y * sy)), String(Math.floor(rect.x * sx)), frame, '--out', crop])
        samples.push({ phase, crop, position: rect.position })
      }
      const images = JSON.parse(execFileSync('/usr/bin/swift',
        [join(process.cwd(), 'apps/desktop/scripts/fixtures/qa-image-proof.swift'), ...samples.map(s => s.crop)],
        { encoding: 'utf8', timeout: 90000 }))
      report.workingInk.samples = samples.map((s, i) => ({ phase: s.phase, position: s.position, ...images[i] }))
      assert(images.every(i => i.sampledColors > 4), 'Running text must be visible in all WebKit captures')
      if (working.animated) assert(new Set(images.map(i => i.pixelSHA256)).size > 1, 'Captured ink never changed')

      await click(group + ' .thing-step-summary')
      assert(await execute(`
        const el = document.querySelector(arguments[0]);
        return el.querySelector('details').open && el.querySelector('ol').getClientRects().length > 0
          && el.querySelector('.thing-step-peek').getClientRects().length === 0;
      `, [group]), 'Expanded steps should show the list once')
      const browserStep = group + ' li details'
      await click(browserStep + ' summary')
      assert(await execute(`
        const detail = document.querySelector(arguments[0]);
        return detail.open && detail.querySelector('pre').textContent === '::browser-complete{title="Opened review settings"}';
      `, [browserStep]), 'Browser completion must keep the original marker inside the step')
      await screenshot('desktop-project-busy-draft')
      await execute('window.__ccDeskQAFinishReview(); document.dispatchEvent(new Event("visibilitychange")); return true')
      await until('Completed steps remain expanded and static', () => execute(`
        const el = document.querySelector(arguments[0]), summary = el?.querySelector('summary');
        return el?.querySelector('details').open && summary?.textContent.includes('做了 2 步')
          && !el.querySelector('.thing-working-ink')?.getClientRects().length;
      `, [group]))
      await until('Draft ready for explicit send', () => execute(`
        const form = document.querySelector(arguments[0]);
        return !form.querySelector('[type=submit]').disabled && form.querySelector('textarea').value === arguments[1];
      `, [compose, draft]))
      assert.deepEqual(await execute('return window.__ccDeskQAReceipt().sayAttempts'), [])
      await click(compose + ' [type=submit]')
      await until('Only the explicit click sent the draft', () => execute('return window.__ccDeskQAReceipt().sayAttempts.length === 1'))
      report.checks.push('project instructions and browser marker folded, busy draft sent once after explicit click')
      report.checks.push('running text painted in native WebKit, count stayed static, expanded steps survived completion')
    } finally {
      if (report.projectReading.simulated) await execute(`
        delete document.visibilityState
        delete document.hidden
        document.dispatchEvent(new Event('visibilitychange'))
        return true
      `)
    }
    report.checks.push('historic context opened inline and recap reached the source session in native WebKit')
    report.desk = await execute('return window.__ccDeskQAReceipt()')
    assert.deepEqual(report.desk, { modelChanges: [{ job: 'chat', provider: 'agy', model: 'gemini-4-hydrogen-medium' }], entryReads: 2,
      sayAttempts: [{session_id:'qa-review-40',text:'请再核对外测状态'}] })
    report.checks.push('native CLI and daemon requests blocked', 'model changed on the real assignments page', 'options recovered with draft and Codex retained')
    // 网页点选:单独的窗口、网页碰不到 app、截图。
    report.webPick = {}
    await webPickAcceptance({ invoke, command, switchWindow, until }, report.webPick, output)
    report.checks.push('the web picker opened only a page on this computer, that page could not call the app or leave, and its screenshot came back')
    // 屏幕顶上的小岛:真窗口里开、读原生事实、展开、点一行、关;最后带着它退出。细节和没验到的写在 macmini-embedded-island.mjs。
    const locked = /"CGSSessionScreenIsLocked"\s*=\s*Yes/.test(execFileSync('/usr/sbin/ioreg', ['-n','Root','-d1'], {encoding:'utf8'}))
    const islandDriver = { command, execute, invoke, click, switchWindow, until, screenshot, consoleLocked: locked }
    // 回执边验边写:中途失败时,已经读到的原生事实、QA 包说过的话、崩溃报告照样留在 embedded-report.json 里。
    report.island = {}
    const crashes = await watchCrashReports(name, output)
    try {
      await islandAcceptance(islandDriver, report.island)
      assert.deepEqual(report.island.failures, [], 'Island native facts did not hold')
      report.checks.push('island opened as a non-activating panel above the menu bar, hugging the screen top, centred, at the size its page asked for',
        'island never became key and the main window key state did not change; expanded and collapsed frames followed the page',
        'island page read only the offline terminal topic; a row click reached the fake focus route once; turning it off removed the window')
      report.island.quit = {}
      await islandQuit({ ...islandDriver, exited: () => exit, crashes }, report.island.quit)
      report.checks.push('quitting with the island open exited 0 with no crash report')
    } finally {
      // QA 包中途没了(不是最后那一步自己退的):等崩溃报告落盘,抄进产物目录。
      if (exit && !report.island.quit?.crashReports) report.island.crashReports = await crashes.collect(30000).catch(error => String(error))
      report.island.appLog = await islandLogLines(output)
    }
    report.ok = true
    return
  }
  await ready('main')
  report.startupRect = await command('/window/rect')
  await screenshot('startup')
  report.initialDocument = await execute('return {url:location.href,readyState:document.readyState,tauri:Boolean(window.__TAURI__),state:document.getElementById("native-state")?.textContent,body:document.body?.innerText?.slice(0,500)}')
  await writeFile(join(output, 'startup.json'), JSON.stringify(report.initialDocument, null, 2))
  await until('Real QA WebKit initialization', async () => (await execute('return document.getElementById("native-state").textContent')).includes('native QA ready'))
  assert((await execute('return location.href')).startsWith('tauri:') || (await execute('return location.href')).includes('localhost'))
  report.checks.push('real QA WebKit loaded')
  const first = await screenshot('main-before')
  await execute('document.body.style.backgroundColor="#ff00a5"; document.getElementById("native-state").textContent="embedded WebKit paint checkpoint"; return document.getElementById("native-state").textContent')
  await until('DOM update', async () => (await execute('return document.getElementById("native-state").textContent')) === 'embedded WebKit paint checkpoint')
  const second = await screenshot('main-after')
  const images = JSON.parse(execFileSync('/usr/bin/swift', [join(process.cwd(), 'apps/desktop/scripts/fixtures/qa-image-proof.swift'), first, second], { encoding: 'utf8', timeout: 90000 }))
  assert(images.every(image => image.sampledColors > 4), 'WebKit snapshots are blank or uniform')
  assert.notEqual(images[0].pixelSHA256, images[1].pixelSHA256, 'WebKit paint did not reach the snapshot')
  report.images = images
  report.checks.push('changed nonblank WKWebView snapshots')
  const refused = await invoke('wechat_cli_json', { args: ['status'] })
  assert.equal(refused.ok, false)
  assert.match(refused.error, /CLI and daemon execution are disabled/)
  report.checks.push('native CLI/backend blocked before execution')
  await click('#open')
  await until('Native companion opened', async () => (await command('/window/handles')).includes('companion'))
  await until('Open command returned', () => execute('return !document.getElementById("open").disabled'))
  await click('#reset')
  await until('Initial placement reset returned', () => execute('return !document.getElementById("reset").disabled'))
  await switchWindow('companion')
  await ready('companion')
  await execute('document.activeElement?.blur();return true')
  await until('Idle native toolbar hidden', async () => await execute('return getComputedStyle(document.querySelector(".pet-controls")).opacity') === '0')
  const focusedCompanion = await invoke('open_companion_window')
  assert.equal(focusedCompanion.ok, true, focusedCompanion.error)
  const locked = /"CGSSessionScreenIsLocked"\s*=\s*Yes/.test(execFileSync('/usr/sbin/ioreg', ['-n','Root','-d1'], {encoding:'utf8'}))
  report.keyboardFocus = { consoleLocked: locked, nativeDocumentFocused: await execute('return document.hasFocus()'),
    coverage: locked ? 'Locked console prevents native keyboard focus; browser keyboard and synthetic activation are separate coverage' : 'native focus required' }
  if (!locked) {
    await until('Owned companion receives native focus', () => execute('return document.hasFocus()'))
    await execute('document.getElementById("pet-stage").focus();return true')
    await until('Keyboard native toolbar revealed', async () => await execute('return getComputedStyle(document.querySelector(".pet-controls")).opacity') === '1')
    report.checks.push('actual WebKit keyboard focus reveals controls')
  }
  assert.equal(await execute('return document.getElementById("pet-stage").getAttribute("role")'),'button')
  await click('.pet-settings summary')
  report.menuReveal = await execute('const el=document.querySelector(".pet-controls");const before=getComputedStyle(el).opacity;const animations=el.getAnimations();if(arguments[0])for(const animation of animations)animation.finish();return {open:document.querySelector(".pet-settings").open,before,after:getComputedStyle(el).opacity,animations:animations.length,finishedForLockedConsole:arguments[0]}',[locked])
  await until('Open settings reveals toolbar', async () => await execute('return getComputedStyle(document.querySelector(".pet-controls")).opacity') === '1')
  assert.equal(report.menuReveal.open,true)
  assert.equal(await execute('return getComputedStyle(document.querySelector(".pet-controls")).pointerEvents'),'auto')
  await click('.pet-settings summary')
  if(locked)await execute('const el=document.querySelector(".pet-controls");getComputedStyle(el).opacity;for(const a of el.getAnimations())a.finish();return true')
  if(locked){assert.equal(await execute('return getComputedStyle(document.querySelector(".pet-controls")).opacity'),'0');assert.equal(await execute('return getComputedStyle(document.querySelector(".pet-controls")).pointerEvents'),'none')}
  report.checks.push('actual WebKit idle toolbar hides and open settings keeps controls visible')
  await screenshot('companion-idle')
  const before = await command('/window/rect')
  await nativeClick('#pet-zoom-in', 'resize_companion_window')
  const enlarged = await until('Native resize', async () => {
    const rect = await command('/window/rect'); return rect.width > before.width && rect.height > before.height ? rect : null
  })
  await nativeClick('#pet-zoom-out', 'resize_companion_window')
  await until('Native size restored', async () => {
    const rect = await command('/window/rect'); return Math.abs(rect.width - before.width) <= 1 && Math.abs(rect.height - before.height) <= 1
  })
  const companionImage = await screenshot('companion')
  const imageProof = JSON.parse(execFileSync('/usr/bin/swift', [join(process.cwd(), 'apps/desktop/scripts/fixtures/qa-image-proof.swift'), companionImage], { encoding: 'utf8', timeout: 90000 }))[0]
  assert(imageProof.sampledColors > 4, 'Companion WebKit snapshot is blank')
  report.images.push(imageProof)
  report.nativeResize = { before, enlarged, restored: await command('/window/rect') }
  report.checks.push('production controls change actual native window dimensions')
  await switchWindow('main'); await click('#close')
  await until('Companion closed', async () => !(await command('/window/handles')).includes('companion'))
  report.checks.push('native companion closed')
  await click('#open')
  await until('Companion reopened', async () => (await command('/window/handles')).includes('companion'))
  await switchWindow('companion')
  await ready('companion')
  const reopened = await command('/window/rect')
  const restored = report.nativeResize.restored
  assert(['x', 'y', 'width', 'height'].every(key => Math.abs(reopened[key] - restored[key]) <= 1), 'Reopened native placement differs')
  report.nativeResize.reopened = reopened
  report.checks.push('native placement restored after closing and reopening')
  const nativeRead = async () => {
    const nonce = crypto.randomUUID()
    const receipt = await command('/execute/async', {
      script: 'const nonce=arguments[0],done=arguments[arguments.length-1]; let stop; window.__TAURI__.event.listen("cc-motion-qa-native-read-result",({payload})=>{if(payload.nonce===nonce){stop();done(payload)}}).then(unlisten=>{stop=unlisten;return window.__TAURI__.event.emit("cc-motion-qa-native-read",{label:"companion",nonce})}).catch(error=>done({ok:false,error:String(error)}));', args: [nonce],
    })
    assert.equal(receipt.ok, true, receipt.error)
    return receipt.native
  }
  const nativeBefore = await nativeRead()
  const dragSequence = await nativeSequence()
  const navigationCount = () => execute('return window.__ccMotionQACalls.filter(value=>value.command==="show_main_window").length')
  const beforeDragNavigation = await navigationCount()
  let start
  const beginGesture = async () => {
    const center = await execute('const r=document.getElementById("pet-stage").getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}')
    const rect = await command('/window/rect')
    start = { x: rect.x + center.x, y: rect.y + center.y }
  }
  const input = async (type, dx, dy, buttons) => {
    const rect = await command('/window/rect')
    await execute('const [type,screenX,screenY,clientX,clientY,buttons]=arguments;const el=document.getElementById("pet-stage");const init={view:window,bubbles:true,cancelable:true,button:0,buttons,screenX,screenY,clientX,clientY};el.dispatchEvent(new PointerEvent(type.replace("mouse","pointer"),{...init,pointerId:1,pointerType:"mouse",isPrimary:true}));el.dispatchEvent(new MouseEvent(type,init));return true',
      [type, start.x + dx, start.y + dy, start.x + dx - rect.x, start.y + dy - rect.y, buttons])
  }
  await beginGesture()
  await input('mousedown', 0, 0, 1)
  await input('mousemove', -40, -20, 1)
  await input('mousemove', -80, -40, 1)
  await input('mouseup', -80, -40, 0)
  await nativeSettled('finish_companion_drag', dragSequence)
  const nativeAfter = await nativeRead()
  report.drag = { before: nativeBefore, after: nativeAfter, expectedDelta: { x: -80, y: 40 } }
  assert.equal(nativeBefore.acceptsFirstMouse, true, 'Native companion rejects the first click while inactive')
  await until('Actual native drag displacement', async () => {
    const value = await nativeRead(); report.drag.after = value
    return Math.abs(value.frame.x - nativeBefore.frame.x + 80) <= 1 && Math.abs(value.frame.y - nativeBefore.frame.y - 40) <= 1
  }, 5000)
  assert.equal(report.drag.after.frame.width, nativeBefore.frame.width)
  assert.equal(report.drag.after.frame.height, nativeBefore.frame.height)
  assert.equal(await navigationCount(), beforeDragNavigation, 'A drag opened the conversation')
  report.checks.push('WebKit gesture moves the actual AppKit window without resizing')
  const sameFrame = (actual, expected) => ['x', 'y', 'width', 'height'].every(key => Math.abs(actual[key] - expected[key]) <= 1)
  const settled = report.drag.after.frame
  const releasedSequence = await nativeSequence()
  await input('mousemove', 400, 400, 0)
  await input('mousemove', 500, 500, 1)
  assert(sameFrame((await nativeRead()).frame, settled), 'Released pointer motion moved the native window')
  assert.equal(await nativeSequence(), releasedSequence, 'Released motion invoked a native operation')
  report.checks.push('released pointer motion cannot continue a drag')

  for (let index = 0; index < 2; index++) {
    await beginGesture()
    const sequence = await nativeSequence()
    await input('mousedown', 0, 0, 1); await input('mouseup', 0, 0, 0)
    await nativeSettled('start_companion_drag', sequence)
    await nativeSettled('show_main_window', sequence)
  }
  await execute('document.getElementById("pet-stage").dispatchEvent(new MouseEvent("dblclick",{bubbles:true,button:0,detail:2}));return true')
  assert(sameFrame((await nativeRead()).frame, settled), 'Stationary clicks changed native geometry')
  report.checks.push('stationary WebKit click and double-click keep native geometry')
  await switchWindow('main')
  await until('Actual native conversation navigation', async () => await execute('return window.__ccQANavigations?.at(-1)') === 'converse')
  await switchWindow('companion')
  const keyboardSequence = await nativeSequence()
  await execute('const stage=document.getElementById("pet-stage");stage.focus();stage.dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true,cancelable:true}));return true')
  await nativeSettled('show_main_window', keyboardSequence)
  report.checks.push('stationary clicks and keyboard activation request the existing conversation route')

  // Task UI is production renderer; this QA main proves real Rust/WebKit
  // transport. Production workbench selection/drafts/no-send are browser coverage.
  const scenario=async value=>{
    const receipt=await command('/execute/async',{script:'const done=arguments[arguments.length-1];window.__TAURI__.event.emit("cc-motion-qa-scenario",arguments[0]).then(()=>done(true)).catch(error=>done({error:String(error)}))',args:[value]})
    assert.equal(receipt,true)
  }
  const taskTarget={page:'workbench',taskId:'deadbeef'},otherTarget={page:'workbench',taskId:'bbbb2222'}
  const assertMainTarget=async target=>{
    await switchWindow('main')
    await until('Exact native task destination',async()=>JSON.stringify(await execute('return window.__ccQANavigations?.at(-1)'))===JSON.stringify(target))
    await switchWindow('companion')
  }
  report.taskObservation = { ...await execute('return {documentHidden:document.hidden,visibilityState:document.visibilityState,nativeDocumentFocused:document.hasFocus()}'),
    explicitSyntheticFixtureRefresh: true,
    coverage: 'Explicit offline fixture observation in real WebKit; production visibility/wake is covered separately in browser, not by a locked console' }
  await scenario('tasks')
  await until('Factual native task entry',()=>execute('return !document.getElementById("pet-tasks").hidden && document.getElementById("pet-task-primary").textContent.includes("修好本地排版")'))
  let taskSequence=await nativeSequence()
  await click('#pet-stage')
  assert.deepEqual((await nativeSettled('show_main_window',taskSequence)).destination,taskTarget)
  await assertMainTarget(taskTarget)
  taskSequence=await nativeSequence();await click('#pet-task-primary')
  assert.deepEqual((await nativeSettled('show_main_window',taskSequence)).destination,taskTarget)
  await assertMainTarget(taskTarget)
  await click('#pet-task-toggle')
  taskSequence=await nativeSequence();await click('#pet-task-list [data-task-id="bbbb2222"]')
  assert.deepEqual((await nativeSettled('show_main_window',taskSequence)).destination,otherTarget)
  await assertMainTarget(otherTarget)
  await screenshot('companion-tasks')
  report.checks.push('production task entry, virtual click and chooser carry exact IDs through real native transport')
  await scenario('tasks-away')
  await until('Disconnected task targets cleared',()=>execute('return document.getElementById("pet-tasks").hidden'))
  const hiddenCount=await navigationCount()
  await click('#pet-task-primary')
  assert.equal(await navigationCount(),hiddenCount,'Hidden stale task dispatched a target')
  await scenario('tasks')
  await until('Task targets restored from current facts',()=>execute('return !document.getElementById("pet-tasks").hidden'))
  report.checks.push('disconnect clears task targets without inventing unread or completion')

  // Hold the new renderer before listen; the native inbox must retain B whole.
  await execute('localStorage.setItem("cc-motion-qa-navigation-gate","hold");return true')
  const closeMain=await command('/execute/async',{script:'const done=arguments[arguments.length-1];window.__TAURI__.window.Window.getByLabel("main").then(main=>main.close()).then(()=>done(true)).catch(error=>done({error:String(error)}))',args:[]})
  assert.equal(closeMain,true)
  await until('QA main destroyed',async()=>!(await command('/window/handles')).includes('main'))
  let requested=await invoke('show_main_window',taskTarget);assert.equal(requested.ok,true,requested.error)
  await until('QA main recreated',async()=>(await command('/window/handles')).includes('main'))
  await switchWindow('main')
  await until('Cold renderer waits before listener',()=>execute('return window.__ccQANavigationWaiting===true'))
  await switchWindow('companion')
  requested=await invoke('show_main_window',otherTarget);assert.equal(requested.ok,true,requested.error)
  await execute('localStorage.removeItem("cc-motion-qa-navigation-gate");return true')
  await assertMainTarget(otherTarget)
  await switchWindow('main')
  report.taskNavigation={cold:await execute('return window.__ccQANavigations'),coverage:'real WebKit and Rust native target transport; production workbench route separately covered in browser'}
  assert.deepEqual(report.taskNavigation.cold,[otherTarget])
  await switchWindow('companion');requested=await invoke('show_main_window',taskTarget);assert.equal(requested.ok,true,requested.error)
  await assertMainTarget(taskTarget)
  await switchWindow('main');report.taskNavigation.warm=await execute('return window.__ccQANavigations')
  assert.deepEqual(report.taskNavigation.warm,[otherTarget,taskTarget])
  await switchWindow('companion')
  report.checks.push('cold-created main keeps newest complete task until listener ready; warm navigation is not replayed')
  await scenario('idle')
  await until('Native task entry hidden after tasks finish',()=>execute('return document.getElementById("pet-tasks").hidden'))

  await beginGesture()
  let sequence = await nativeSequence()
  await input('mousedown', 0, 0, 1); await input('mousemove', 20, 10, 1)
  await nativeSettled('move_companion_window', sequence)
  await execute('window.dispatchEvent(new Event("blur"));return true')
  await nativeSettled('finish_companion_drag', sequence)
  const cancelled = (await nativeRead()).frame
  assert(Math.abs(cancelled.x - settled.x - 20) <= 1 && Math.abs(cancelled.y - settled.y + 10) <= 1)
  sequence = await nativeSequence()
  await input('mousemove', 300, 300, 1)
  assert(sameFrame((await nativeRead()).frame, cancelled), 'Cancelled gesture kept moving')
  assert.equal(await nativeSequence(), sequence)
  // A new gesture must work after cancellation and use the last confirmed origin.
  await beginGesture()
  await input('mousedown', 0, 0, 1); await input('mousemove', -10, 15, 1); await input('mouseup', -10, 15, 0)
  await nativeSettled('finish_companion_drag', sequence)
  const continued = (await nativeRead()).frame
  assert(Math.abs(continued.x - cancelled.x + 10) <= 1 && Math.abs(continued.y - cancelled.y + 15) <= 1)
  report.checks.push('cancel stops movement and the next drag starts from confirmed native position')

  const draggedRect = await command('/window/rect')
  const placementPath = join(homedir(), 'Library/Application Support/com.tendhearth.cc-motion-qa-20261029/ui/companion-placement-v1.json')
  const saved = JSON.parse(await readFile(placementPath, 'utf8'))
  const savedRect = { x: saved.screen.x / saved.screen.scale + saved.left, y: saved.screen.y / saved.screen.scale + saved.top, width: saved.width, height: saved.height }
  assert(sameFrame(savedRect, draggedRect), 'Drag endpoint was not saved before the window closed')
  report.drag.savedBeforeClose = savedRect
  await click('#pet-quiet')
  assert.equal(await execute('return document.getElementById("pet-quiet").getAttribute("aria-pressed")'), 'true')
  await click('#pet-quiet')
  assert.equal(await execute('return document.getElementById("pet-quiet").getAttribute("aria-pressed")'), 'false')
  await nativeClick('#pet-zoom-in', 'resize_companion_window')
  await nativeClick('#pet-zoom-out', 'resize_companion_window')
  report.checks.push('quiet and zoom controls remain usable after dragging')
  // Zoom can adjust its anchor; verify the persisted drag endpoint before zoom,
  // then restore exactly that proven QA-only file for the reopen check.
  await switchWindow('main'); await click('#close')
  await until('Dragged companion closed', async () => !(await command('/window/handles')).includes('companion'))
  await writeFile(placementPath, JSON.stringify(saved))
  await click('#open')
  await until('Dragged companion reopened', async () => (await command('/window/handles')).includes('companion'))
  await until('Reopen command returned', () => execute('return !document.getElementById("open").disabled'))
  await switchWindow('companion')
  await ready('companion')
  report.drag.reopened = await command('/window/rect')
  assert(sameFrame(report.drag.reopened, draggedRect), 'Saved drag endpoint did not restore')
  report.checks.push('drag endpoint is saved before close and restored when reopened')
  await nativeClick('#pet-reset-position', 'reset_companion_position')
  const reset = await command('/window/rect')
  assert.equal(reset.width, draggedRect.width); assert.equal(reset.height, draggedRect.height)
  assert(!sameFrame(reset, draggedRect), 'Reset did not return the dragged window to the screen edge')
  report.checks.push('reset restores edge placement without changing size')
  // Direct IPC + independent AppKit reads. No hardware input or visibility override.
  await execute('const q=window.__ccMotionQAControl;q.stopPolling();q.pet.setLifeAvailable(false);return true')
  let motionResult=await invoke('stop_companion_motion')
  assert.equal(motionResult.ok,true,motionResult.error)
  const motionAnchor=(await nativeRead()).frame
  const motionSavedText=await readFile(placementPath,'utf8')
  const motionContextResult=await invoke('companion_motion_context')
  assert.equal(motionContextResult.ok,true,motionContextResult.error)
  const motionContext=motionContextResult.value
  assert(motionContext,'Reset bottom-edge placement did not permit native motion')
  assert(motionContext.minOffset<=-24&&motionContext.maxOffset>=-24)
  motionResult=await invoke('step_companion_motion',{token:motionContext.token,offset:-24})
  assert.equal(motionResult.ok,true,motionResult.error)
  const motionMoved=await until('Actual AppKit temporary displacement',async()=>{
    const frame=(await nativeRead()).frame
    return sameFrame(frame,{...motionAnchor,x:motionAnchor.x-24})?frame:null
  },5000)
  motionResult=await invoke('stop_companion_motion')
  assert.equal(motionResult.ok,true,motionResult.error)
  const motionLate=await invoke('step_companion_motion',{token:motionContext.token,offset:0})
  assert.equal(motionLate.ok,false,'Stopped motion accepted an expired token')
  assert.match(motionLate.error,/expired|outside bounds/)
  await new Promise(resolve=>setTimeout(resolve,700))
  assert(sameFrame((await nativeRead()).frame,motionMoved),'Expired motion changed the AppKit frame')
  assert.equal(await readFile(placementPath,'utf8'),motionSavedText,'Temporary motion overwrote user anchor')
  await switchWindow('main');await click('#close')
  await until('Temporary-motion companion closed',async()=>!(await command('/window/handles')).includes('companion'))
  assert.equal(await readFile(placementPath,'utf8'),motionSavedText,'Closing at a temporary position overwrote user anchor')
  await click('#open')
  await until('Temporary-motion companion reopened',async()=>(await command('/window/handles')).includes('companion'))
  await until('Motion reopen command returned',()=>execute('return !document.getElementById("open").disabled'))
  await switchWindow('companion');await ready('companion')
  const motionReopened=await until('Original AppKit anchor restored',async()=>{
    const frame=(await nativeRead()).frame;return sameFrame(frame,motionAnchor)?frame:null
  },5000)
  assert.equal(await readFile(placementPath,'utf8'),motionSavedText)
  report.motion={anchor:motionAnchor,context:motionContext,moved:motionMoved,expiredTokenRejected:true,
    persistenceWaitMs:700,placementUnchangedAfterStopAndClose:true,reopened:motionReopened,
    coverage:'Direct native IPC and actual AppKit geometry; idle scheduling/interaction gates covered separately in browser'}
  report.checks.push('bounded native motion changes AppKit position, rejects expired tokens, preserves saved placement and restores user anchor')
  // Native SetWindowRect exercises Resized events, not our explicit zoom IPC.
  // A user resize during a stroll accepts the size, never the temporary offset.
  const resizeBase=await command('/window/rect')
  const resizeSaved=JSON.parse(await readFile(placementPath,'utf8'))
  const resizeContext=await invoke('companion_motion_context')
  assert.equal(resizeContext.ok,true,resizeContext.error);assert(resizeContext.value)
  const edgeMoved=await invoke('step_companion_motion',{token:resizeContext.value.token,offset:-24})
  assert.equal(edgeMoved.ok,true,edgeMoved.error)
  await until('Temporary position before native resize',async()=>sameFrame((await nativeRead()).frame,{...motionAnchor,x:motionAnchor.x-24}))
  await command('/window/rect',{...await command('/window/rect'),width:resizeBase.width+20,height:resizeBase.height+25})
  await until('Native edge size observed',async()=>{
    const frame=(await nativeRead()).frame;return frame.width===resizeBase.width+20&&frame.height===resizeBase.height+25
  })
  const lateResizeMove=await invoke('step_companion_motion',{token:resizeContext.value.token,offset:0})
  assert.equal(lateResizeMove.ok,false,'Native resize did not invalidate an active stroll')
  const resizedPreference=await until('Native edge size persisted',async()=>{
    const saved=JSON.parse(await readFile(placementPath,'utf8'))
    return saved.width===resizeBase.width+20&&saved.height===resizeBase.height+25?saved:null
  })
  assert.equal(resizedPreference.left,Math.min(resizeSaved.left,resizeSaved.screen.width/resizeSaved.screen.scale-resizedPreference.width))
  assert.equal(resizedPreference.top,Math.min(resizeSaved.top,resizeSaved.screen.height/resizeSaved.screen.scale-resizedPreference.height))
  await switchWindow('main');await click('#close')
  await until('Edge-resized companion closed',async()=>!(await command('/window/handles')).includes('companion'))
  await click('#open');await until('Edge-resized companion reopened',async()=>(await command('/window/handles')).includes('companion'))
  await until('Edge resize reopen command returned',()=>execute('return !document.getElementById("open").disabled'))
  await switchWindow('companion');await ready('companion')
  const resizedReopened=await until('User edge size restored',async()=>{
    const frame=(await nativeRead()).frame;return frame.width===resizedPreference.width&&frame.height===resizedPreference.height?frame:null
  })
  report.edgeResize={expiredTokenRejected:true,saved:resizedPreference,reopened:resizedReopened,temporaryOffsetNotSaved:true}
  report.checks.push('native edge resize invalidates a stroll, saves user size without temporary offset and survives reopening')
  // Exercise production pet/prop code inside actual WebKit. This handle exists
  // only in the isolated staged QA source; normal app assets never export it.
  await execute('const {pet,stopPolling}=window.__ccMotionQAControl;stopPolling();pet.setQuiet(false);pet.setReducedMotion(false);pet.setPaused(false);pet.machine.notifyAnimationEnded();pet.applyIntent({form:"lit",behavior:"working",props:[],badge:0,hint:null,oneShots:[]})')
  const activeProps = () => execute('return [...document.querySelectorAll("#pet-props [data-prop-leaving=false]")].map(node=>node.getAttribute("data-prop"))')
  await until('Native working laptop', async () => JSON.stringify(await activeProps()) === '["laptop"]')
  await execute('window.__ccMotionQAControl.pet.setState("thinking")')
  await until('Native thinking props', async () => {
    const names=await activeProps();return names.includes('thought-bubble')&&names.includes('mug')&&!names.includes('laptop')
  })
  await execute('window.__ccMotionQAControl.pet.applyIntent({form:"lit",behavior:"permission",props:["envelope"],badge:5,hint:null,oneShots:[]})')
  await until('Native factual badge and permission prop', async () => JSON.stringify(await activeProps()) === '["envelope","exclamation"]')
  assert.equal(await execute('return document.querySelector("#pet-props .pet-badge").textContent'),'5')
  assert.equal(await execute('window.__savedQAEnvelope=document.querySelector("#pet-props [data-prop=envelope]");window.__ccMotionQAControl.pet.setProps(["envelope"],6);return window.__savedQAEnvelope===document.querySelector("#pet-props [data-prop=envelope]")&&window.__savedQAEnvelope.querySelector(".pet-badge").textContent==="6"'),true)
  await execute('const pet=window.__ccMotionQAControl.pet;pet.setProps([],0);pet.setState("idle");pet.setState("receive");pet.setState("working")')
  assert.equal(await execute('return window.__ccMotionQAControl.pet.machine.snapshot().behavior'),'receive')
  assert(!(await activeProps()).includes('laptop'),'Queued working laptop appeared before receive finished')
  await until('Native queued working resolved',async()=>JSON.stringify(await activeProps())==='["laptop"]')
  for(const control of ['setPaused','setReducedMotion']){
    const restored=await execute('const pet=window.__ccMotionQAControl.pet,key=arguments[0];pet.setProps(["micro-light","envelope"],2);pet[key](true);pet.setProps(["micro-light","envelope"],7);pet[key](false);return {props:pet.machine.snapshot().props,badge:pet.machine.snapshot().badge,light:document.querySelectorAll("#pet-props [data-prop=micro-light]").length}',[control])
    assert.deepEqual(restored,{props:['envelope'],badge:7,light:0},`Native old light survived ${control}`)
  }
  await execute('const pet=window.__ccMotionQAControl.pet;pet.setReducedMotion(true);pet.setProps([],0);pet.setState("thinking")')
  assert.equal(await execute('return document.querySelectorAll("#pet-props [data-prop-leaving=true]").length'),0)
  assert.equal(await execute('return getComputedStyle(document.querySelector("#pet-props [data-prop=mug]")).transitionDuration'),'0s')
  report.checks.push('actual WebKit prop recipes, queued behavior, stable unread badge and reduced-motion convergence')
  await execute('const pet=window.__ccMotionQAControl.pet;pet.setReducedMotion(false);pet.setQuiet(false);pet.setPaused(false);pet.setProps([],0);pet.setState("idle");pet.machine.notifyAnimationEnded()')
  const attentionForm = await execute('return window.__ccMotionQAControl.pet.machine.snapshot().form')
  await until('Native nearby attention after cooldown', () => execute('return window.__ccMotionQAControl.pet.acknowledgeAttention()'))
  assert.equal(await execute('return window.__ccMotionQAControl.pet.machine.snapshot().behavior'),'look')
  assert.equal(await execute('return window.__ccMotionQAControl.pet.machine.snapshot().form'),attentionForm)
  assert.equal(await execute('return window.__ccMotionQAControl.pet.acknowledgeAttention()'),false)
  await until('Native attention naturally settles', async () => await execute('return window.__ccMotionQAControl.pet.machine.snapshot().behavior') === 'idle')
  await execute('window.__ccMotionQAControl.pet.setQuiet(true)')
  assert.equal(await execute('return window.__ccMotionQAControl.pet.acknowledgeAttention()'),false)
  await execute('window.__ccMotionQAControl.pet.setQuiet(false)')
  assert.equal(await execute('return window.__ccMotionQAControl.pet.machine.snapshot().behavior'),'idle')
  report.checks.push('nearby attention preserves connection, observes cooldown and never replays after quiet')
  const cadenceKit=JSON.parse(await readFile(join(process.cwd(),'apps/desktop/src/assets/pet/cc-v1/manifest.json'),'utf8'))
  assert.equal(cadenceKit.performance?.active,true,'The coordinated performance profile must actually be installed')
  const authoredPose=()=>execute('const body=document.getElementById("pet-body"),img=document.getElementById("pet-sprite");return {src:img.src,loaded:img.complete&&img.naturalWidth===512&&img.naturalHeight===512,authored:body.dataset.petPerformance,animation:getComputedStyle(body).animationName,transform:getComputedStyle(body).transform,breathing:document.getElementById("pet-stage").classList.contains("pet-breathing"),behavior:window.__ccMotionQAControl.pet.machine.snapshot().behavior}')
  const assertAuthored=pose=>{assert.equal(pose.authored,'true');assert.equal(pose.animation,'none');if(pose.behavior!=='drag')assert.equal(pose.transform,'none');assert.equal(pose.breathing,false)}
  await execute('window.__ccMotionQAControl.pet.applyIntent({form:"lit",behavior:"working",props:[],badge:0,hint:null,oneShots:[]})')
  report.performances={work:await until('Native authored work body',async()=>{const p=await authoredPose();return p.loaded&&p.src.includes("/performance/lit/work/")?p:null})}
  assertAuthored(report.performances.work)
  report.performances.visuals={}
  const paintState=()=>command('/execute/async',{
    script:`const done=arguments[arguments.length-1],img=document.getElementById('pet-sprite'),source=img.currentSrc||img.src;
      img.decode().then(()=>{
        const layers=[];for(let el=img;el;el=el.parentElement){
          const s=getComputedStyle(el),r=el.getBoundingClientRect();
          layers.push({tag:el.tagName,id:el.id,className:el.className,opacity:s.opacity,display:s.display,
            visibility:s.visibility,contentVisibility:s.contentVisibility,transform:s.transform,overflow:s.overflow,
            bounds:{x:r.x,y:r.y,width:r.width,height:r.height},animations:el.getAnimations().map(a=>({
              playState:a.playState,currentTime:a.currentTime,timing:a.effect?.getComputedTiming()}))});
        }
        done({src:img.currentSrc||img.src,decodeSourceStable:source===(img.currentSrc||img.src),
          loaded:img.complete&&img.naturalWidth===512&&img.naturalHeight===512,
          url:location.href,hidden:document.hidden,viewport:{width:innerWidth,height:innerHeight},layers});
      }).catch(error=>done({loaded:false,src:img.src,error:String(error)}));`,args:[],
  })
  const performanceScreenshot=async(clip,phase)=>{
    const visual={ok:false,attempts:[]};report.performances.visuals[clip]=visual
    // Retry only read-only captures within the real played phase. Never replay,
    // replace a sprite, finish an animation or change WebKit's frame timers.
    for(let attempt=1;attempt<=3;attempt++){
      const before=await paintState()
      if(!before.loaded||!before.decodeSourceStable||!phase.test(before.src))break
      const native=await nativeRead(),path=await screenshot(`performance-${clip}-attempt-${attempt}`)
      const after=await paintState()
      const proof=JSON.parse(execFileSync('/usr/bin/swift',[join(process.cwd(),'apps/desktop/scripts/fixtures/qa-image-proof.swift'),path],{encoding:'utf8',timeout:90000}))[0]
      visual.attempts.push({before,after,native,proof})
      if(proof.sampledColors>4&&after.loaded&&after.decodeSourceStable&&phase.test(after.src)){
        await writeFile(join(output,`performance-${clip}.png`),await readFile(path))
        Object.assign(visual,{ok:true,proof,sourceBefore:before.src,sourceAfter:after.src});return
      }
    }
    visual.error=`Native ${clip} has no nonblank captured pixels within its real played phase`
    // Keep the independent cancellation and geometry evidence even if capture
    // fails. Both pixel gates are still mandatory before report.ok can be true.
    return false
  }
  await execute('window.__ccMotionQAControl.pet.beginDrag()')
  report.performances.lift=await until('Native authored carried feet',async()=>{const p=await authoredPose();return p.loaded&&p.src.includes('/performance/lit/lift/')?p:null})
  assertAuthored(report.performances.lift);assert.equal(report.performances.lift.behavior,'drag');await screenshot('performance-lift')
  await execute('const pet=window.__ccMotionQAControl.pet;pet.endDrag();pet.land()')
  report.performances.land=await until('Native authored landing',async()=>{const p=await authoredPose();return p.loaded&&p.src.includes('/performance/lit/land/')?p:null})
  assertAuthored(report.performances.land)
  await screenshot('performance-land')
  await until('Native landing settles into actual work',async()=>{const p=await authoredPose();return p.src.includes('/performance/lit/work/')&&p.behavior==='working'})
  const exitAction=await execute(`const pet=window.__ccMotionQAControl.pet,img=document.getElementById('pet-sprite');
    window.__ccQAPerformanceSources=[];window.__ccQADoneToIdle=0;
    let previous=pet.machine.snapshot().behavior;
    window.__ccQAPerformanceUnsubscribe=pet.machine.subscribe(next=>{if(previous==='done'&&next.behavior==='idle')window.__ccQADoneToIdle++;previous=next.behavior});
    window.__ccQAPerformanceObserver=new MutationObserver(records=>{
      for(let i=0;i<records.length;i++){
        const value=i+1<records.length?records[i+1].oldValue:img.getAttribute('src');
        if(value!==null)window.__ccQAPerformanceSources.push(new URL(value,location.href).href);
      }
    });
    window.__ccQAPerformanceObserver.observe(img,{attributes:true,attributeFilter:['src'],attributeOldValue:true});
    pet.applyIntent({form:'lit',behavior:'idle',props:[],badge:0,hint:null,oneShots:['done']});
    return document.getElementById('pet-body').dataset.petAction`)
  assert.equal(exitAction,'work-exit')
  report.performances.celebrate=await until('Native authored completion flight',async()=>{const p=await authoredPose();return p.loaded&&/\/performance\/lit\/celebrate\/00[3-6]\.png$/.test(p.src)?p:null})
  assertAuthored(report.performances.celebrate)
  await performanceScreenshot('celebrate',/\/celebrate\/00[3-9]\.png$/)
  await until('Native authored completion and director both settle',()=>execute('return window.__ccMotionQAControl.pet.machine.snapshot().behavior==="idle" && document.getElementById("pet-body").dataset.petAction==="still"'))
  await new Promise(resolve=>setTimeout(resolve,1000))
  const completion=await execute('window.__ccQAPerformanceObserver.disconnect();window.__ccQAPerformanceUnsubscribe();return {sources:window.__ccQAPerformanceSources,doneToIdle:window.__ccQADoneToIdle,behavior:window.__ccMotionQAControl.pet.machine.snapshot().behavior}')
  const completionSources=completion.sources
  assert.equal(completion.doneToIdle,1);assert.equal(completion.behavior,'idle')
  assert.equal(completionSources.filter(src=>src.endsWith('/performance/lit/celebrate/000.png')).length,1)
  assert(!completionSources.some(src=>src.includes('/motion/lit/done/')),'An old completion clip replayed after the authored gesture')
  report.performances.completion={starts:1,doneToIdle:completion.doneToIdle,oldDoneReplay:false,observedFrames:completionSources.length,postSettleObservationMs:1000}
  await execute('const pet=window.__ccMotionQAControl.pet;pet.setState("done");pet.applyIntent({form:"lit",behavior:"permission",props:[],badge:0,hint:null,oneShots:[]})')
  assert.equal((await authoredPose()).authored,'false');assert.equal((await authoredPose()).behavior,'permission')
  await execute('window.__ccMotionQAControl.pet.applyIntent({form:"lit",behavior:"idle",props:[],badge:0,hint:null,oneShots:[]})')
  report.checks.push('actual WebKit plays coordinated work/lift/land/completion PNGs, suppresses duplicate CSS and consumes completion once under its real timer cadence')

  // One unaccelerated eligible episode proves the production monotonic delay.
  // Later cases advance ONLY the staged eligibility dependency. Every sprite
  // frame and final callback still runs on this WebKit's real timers.
  assert.equal(cadenceKit.forms.lit.states['life-curiosity']?.frames.length,36)
  assert.equal(cadenceKit.forms.lit.states['life-peek-left']?.frames.length,14)
  const decodedCuriosity=await command('/execute/async',{
    script:`const done=arguments[arguments.length-1];Promise.all(arguments[0].map(async path=>{
      const img=new Image();img.src=new URL('./assets/pet/cc-v1/'+path,location.href).href;await img.decode();
      return img.naturalWidth===512&&img.naturalHeight===512;
    })).then(values=>done({ok:true,decoded:values.length,valid:values.every(Boolean)})).catch(error=>done({ok:false,error:String(error)}));`,
    args:[cadenceKit.forms.lit.states['life-curiosity'].frames],
  })
  assert.equal(decodedCuriosity.ok,true,decodedCuriosity.error);assert.equal(decodedCuriosity.valid,true);assert.equal(decodedCuriosity.decoded,36)
  const curiosityAnchor=(await nativeRead()).frame
  const curiosityHitArea=await execute('const r=document.getElementById("pet-stage").getBoundingClientRect();return {x:r.x,y:r.y,width:r.width,height:r.height}')
  await execute(`
    const img=document.getElementById('pet-sprite'),stage=document.getElementById('pet-stage');
    window.__ccQACuriosityTrace={frames:[],actions:[]};
    window.__ccQACuriosityFrames=new MutationObserver(records=>{
      for(let i=0;i<records.length;i++){
        const src=i+1<records.length?records[i+1].oldValue:img.getAttribute('src');
        window.__ccQACuriosityTrace.frames.push({src,at:performance.now()});
      }
    });
    window.__ccQACuriosityFrames.observe(img,{attributes:true,attributeFilter:['src'],attributeOldValue:true});
    window.__ccQACuriosityActions=new MutationObserver(records=>{
      for(let i=0;i<records.length;i++){
        const action=i+1<records.length?records[i+1].oldValue:stage.getAttribute('data-pet-action');
        window.__ccQACuriosityTrace.actions.push({action,at:performance.now(),behavior:window.__ccMotionQAControl.pet.machine.snapshot().behavior});
      }
    });
    window.__ccQACuriosityActions.observe(stage,{attributes:true,attributeFilter:['data-pet-action'],attributeOldValue:true});return true`)
  const beginCuriosityEpisode=accelerated=>execute(`
    const q=window.__ccMotionQAControl,pet=q.pet;
    q.stopPolling();pet.setLifeAvailable(false);pet.setReducedMotion(false);pet.setQuiet(false);pet.setPaused(false);
    pet.applyIntent({form:'lit',behavior:'idle',props:[],badge:0,hint:null,oneShots:[]});pet.machine.notifyAnimationEnded();
    // Age the cooldown before starting a fresh calm episode, then advance only
    // its 75s eligibility. Keep the next real idea inside the admission window.
    if(arguments[0])q.setLifeClockOffset(q.lifeClockOffset()+1_725_000);
    pet.setLifeAvailable(true);
    if(arguments[0])q.setLifeClockOffset(q.lifeClockOffset()+75_000);
    return {realAt:performance.now(),offset:q.lifeClockOffset()}`,[accelerated])
  const firstEpisode=await beginCuriosityEpisode(false)
  assert.equal(firstEpisode.offset,0)
  report.performances.peekLeft=await until('Native independently authored left peek',async()=>{
    const p=await authoredPose();return p.loaded&&p.src.includes('/performance/lit/peek-left/')?p:null
  },45000)
  assertAuthored(report.performances.peekLeft)
  report.performances.curiosity=await until('Native real-time private curiosity',async()=>{
    const p=await authoredPose();return p.loaded&&p.src.includes('/performance/lit/curiosity/')?p:null
  },120000)
  assertAuthored(report.performances.curiosity)
  assert(['idle','companion','blink','look'].includes(report.performances.curiosity.behavior))
  report.performances.curiositySample=await until('Native curiosity held forward curl',async()=>{
    const p=await authoredPose();return p.loaded&&/\/curiosity\/(?:00[5-9]|01\d)\.png$/.test(p.src)?p:null
  },90000)
  assertAuthored(report.performances.curiositySample)
  await performanceScreenshot('curiosity',/\/curiosity\/(?:00[5-9]|01\d)\.png$/)
  await until('Native curiosity actual final callback',()=>execute(`
    const q=window.__ccQACuriosityTrace;
    return q.frames.some(p=>p.src?.endsWith('/curiosity/035.png'))&&document.getElementById('pet-stage').dataset.petAction==='still'`),90000)
  const firstStory=await execute('return structuredClone(window.__ccQACuriosityTrace)')
  const storyStart=firstStory.actions.find(p=>p.action==='curiosity')
  const storyEnd=firstStory.actions.find(p=>p.action==='still'&&p.at>storyStart.at)
  const storyFrames=firstStory.frames.filter(p=>/\/curiosity\/\d{3}\.png$/.test(p.src??''))
  assert(storyStart.at-firstEpisode.realAt>=75000,'Curiosity started before real eligible time elapsed')
  assert.deepEqual(storyFrames.map(p=>p.src.match(/(\d{3})\.png$/)[1]),Array.from({length:36},(_,i)=>String(i).padStart(3,'0')))
  assert(storyEnd.at>=storyFrames.at(-1).at,'Scene settled before its last native frame')
  report.performances.curiosityTiming={eligibility:'unaccelerated monotonic clock',eligibleMs:storyStart.at-firstEpisode.realAt,observedPlaybackMs:storyEnd.at-storyStart.at,frames:storyFrames.length,decodedFrames:decodedCuriosity.decoded,lastFrame:storyFrames.at(-1).src}
  report.performances.curiosityInterruptions=[]
  for(const reason of ['controls','working','permission','quiet','reduced','settings','paused','bad-frames']){
    const episode=await beginCuriosityEpisode(true)
    await until(`Native curiosity before ${reason}`,async()=>{
      const p=await authoredPose();return p.loaded&&p.src.includes('/performance/lit/curiosity/')
    },45000)
    await execute(`
      const pet=window.__ccMotionQAControl.pet,reason=arguments[0];
      // Direct DOM dispatch does not synthesize the ancestor pointerenter.
      if(reason==='controls')document.querySelector('.pet-shell').dispatchEvent(new PointerEvent('pointerenter'));
      if(reason==='working'||reason==='permission')pet.applyIntent({form:'lit',behavior:reason,props:[],badge:0,hint:null,oneShots:[]});
      if(reason==='quiet')document.getElementById('pet-quiet').click();
      if(reason==='reduced'){const input=document.getElementById('pet-reduced-motion');input.checked=true;input.dispatchEvent(new Event('change'))}
      if(reason==='settings')document.querySelector('.pet-settings').open=true;
      if(reason==='paused')pet.setPaused(true);
      if(reason==='bad-frames')for(const path of arguments[1])pet.reportFrameError(new URL('./assets/pet/cc-v1/'+path,location.href).href);
      return true`,[reason,cadenceKit.forms.lit.states['life-curiosity'].frames])
    await until(`Native ${reason} cancels curiosity`,()=>execute('return document.getElementById("pet-stage").dataset.petAction!=="curiosity"'))
    const interruptedAt=await execute('return performance.now()')
    await new Promise(resolve=>setTimeout(resolve,4000))
    const after=await execute('return {action:document.getElementById("pet-stage").dataset.petAction,behavior:window.__ccMotionQAControl.pet.machine.snapshot().behavior}')
    assert.notEqual(after.action,'curiosity')
    if(reason==='working'||reason==='permission')assert.equal(after.behavior,reason)
    if(reason==='bad-frames'){
      const settled=await until('Native all-bad optional art falls back to a decoded calm pose',async()=>{
        const p=await authoredPose();return p.loaded&&!p.src.includes('/curiosity/')?p:null
      })
      assert(['idle','companion','blink','look'].includes(settled.behavior))
      report.performances.curiosityBadFrames={injectedErrorNotifications:36,fallback:settled,productionAssetBytesChanged:false}
    }
    await execute(`
      const pet=window.__ccMotionQAControl.pet,reason=arguments[0];
      if(reason==='controls')document.querySelector('.pet-shell').dispatchEvent(new PointerEvent('pointerleave'));
      if(reason==='quiet')document.getElementById('pet-quiet').click();
      if(reason==='reduced'){const input=document.getElementById('pet-reduced-motion');input.checked=false;input.dispatchEvent(new Event('change'))}
      if(reason==='settings')document.querySelector('.pet-settings').open=false;
      if(reason==='paused')pet.setPaused(false);
      pet.applyIntent({form:'lit',behavior:'idle',props:[],badge:0,hint:null,oneShots:[]});return true`,[reason])
    await new Promise(resolve=>setTimeout(resolve,1000))
    const replayed=await execute('return window.__ccQACuriosityTrace.actions.some(p=>p.action==="curiosity"&&p.at>arguments[0])',[interruptedAt])
    assert.equal(replayed,false,'Interrupted scene replayed on resume')
    report.performances.curiosityInterruptions.push({reason,eligibility:'accelerated staged monotonic dependency',offset:episode.offset,spriteTimers:'real WebKit',postInterruptionMs:4000,postResumeMs:1000,replayed:false})
  }
  await execute('window.__ccQACuriosityFrames.disconnect();window.__ccQACuriosityActions.disconnect();window.__ccMotionQAControl.pet.setLifeAvailable(false);return true')
  assert(sameFrame((await nativeRead()).frame,curiosityAnchor),'Decorative curiosity moved the native anchor')
  assert.deepEqual(await execute('const r=document.getElementById("pet-stage").getBoundingClientRect();return {x:r.x,y:r.y,width:r.width,height:r.height}'),curiosityHitArea)
  report.performances.curiosityCoverage={hidden:'native paused semantic control; production hidden/visibility hook separately covered in browser',input:'synthetic app-local controls, no hardware pointer',anchorUnchanged:true,hitAreaUnchanged:true}
  report.checks.push('real-time native curiosity observes all36 decoded frames before settling, preserves facts and geometry, cancels without replay through seven app-local controls and settles safely after all optional-frame error notifications')
  report.cadence = []
  for (const behavior of ['working','thinking']) {
    const form=await execute('return window.__ccMotionQAControl.pet.machine.snapshot().form')
    const visual=behavior==='working'?'life-work':behavior
    const frames=cadenceKit.forms[form].states[visual].frames
    const initial = await execute('window.__ccMotionQAControl.pet.setState(arguments[0]);return new URL("./assets/pet/cc-v1/"+arguments[1],location.href).href',[behavior,frames[0]])
    await until('Native selected work pose loads',()=>execute('const img=document.getElementById("pet-sprite");return img.src===arguments[0]&&img.complete&&img.naturalWidth===512&&img.naturalHeight===512',[initial]))
    await execute('window.__ccQAFrameChanges=0;window.__ccQASawLastFrame=false;const last=new URL("./assets/pet/cc-v1/"+arguments[0],location.href).href;window.__ccQAFrameObserver?.disconnect();window.__ccQAFrameObserver=new MutationObserver(records=>{window.__ccQAFrameChanges+=records.length;if(document.getElementById("pet-sprite").src===last)window.__ccQASawLastFrame=true});window.__ccQAFrameObserver.observe(document.getElementById("pet-sprite"),{attributes:true,attributeFilter:["src"]})',[frames.at(-1)])
    await until('Native selected work pose advances',()=>execute('const img=document.getElementById("pet-sprite");return img.src!==arguments[0]&&img.src.startsWith(arguments[1])&&img.complete&&img.naturalWidth===512',[initial,initial.slice(0,initial.lastIndexOf('/')+1)]))
    // Locked consoles may throttle WebKit timers. Observe a completed cycle
    // rather than assuming wall time equals the nominal frame duration.
    // Preparation may restart the sprite at 350ms. That is not a completed
    // cycle: require the manifest's actual last frame before the resting first.
    await until('Native work cycle returns to its resting first frame', () => execute('return document.getElementById("pet-sprite").src===arguments[0] && window.__ccQAFrameChanges>1 && window.__ccQASawLastFrame',[initial]))
    const hold = await execute('return {frame:document.getElementById("pet-sprite").src,behavior:window.__ccMotionQAControl.pet.machine.snapshot().behavior,changes:window.__ccQAFrameChanges}')
    assert.equal(hold.frame,initial);assert.equal(hold.behavior,behavior)
    await new Promise(resolve=>setTimeout(resolve,500))
    assert.equal(await execute('return document.getElementById("pet-sprite").src'),initial)
    assert.equal(await execute('return window.__ccQAFrameChanges'),hold.changes)
    report.cadence.push({behavior,changesPerCycle:hold.changes,holdSampleMs:500,frameUpdatesDuringHold:0})
  }
  await execute('window.__ccQAFrameObserver?.disconnect();window.__ccMotionQAControl.pet.setReducedMotion(true)')
  report.checks.push('actual WebKit work cycles hold a stable pose without changing activity or advancing sprite frames')
  const benchmark = await command('/execute/async', {
    script: `const done=arguments[arguments.length-1];(async()=>{
      const pet=window.__ccMotionQAControl.pet;pet.setPaused(true);
      const {createSpriteRenderer}=await import(new URL('./pet/renderer/sprite-renderer.js',location.href).href);
      const manifest=await(await fetch('./assets/pet/cc-v1/manifest.json')).json();
      const a=manifest.forms.lit.states['life-work'];
      const animation={...a,frames:a.frames.map(path=>new URL('./assets/pet/cc-v1/'+path,location.href).href)};
      const samples=[],cleanups=[];const started=performance.now();
      for(const restMs of [0,6000]){
        const stage=document.createElement('div'),img=document.createElement('img');
        stage.style.cssText='position:absolute;width:48px;height:48px;visibility:hidden;pointer-events:none';stage.append(img);document.body.append(stage);
        const renderer=createSpriteRenderer({stage,img});const sample={restMs,frameUpdates:0};samples.push(sample);
        const observer=new MutationObserver(records=>sample.frameUpdates+=records.length);observer.observe(img,{attributes:true,attributeFilter:['src']});
        renderer.play(animation,{restMs});cleanups.push(()=>{renderer.stop();observer.disconnect();stage.remove()});
      }
      window.__ccQACadenceBenchmark={samples,frames:animation.frames.length,started,stop:()=>{for(const cleanup of cleanups)cleanup();pet.setPaused(false)}};
      return true;
    })().then(value=>done({ok:true,value})).catch(error=>done({ok:false,error:String(error)}));`, args: [],
  })
  assert.equal(benchmark.ok,true,benchmark.error)
  // Concurrent samples share one WebKit clock. Locked consoles throttle timers,
  // so measure three observed baseline cycles instead of assuming nominal FPS.
  try {
    await until('Three concurrent baseline work cycles', () => execute('const b=window.__ccQACadenceBenchmark;return b.samples[0].frameUpdates>=b.frames*3'),90000)
    report.cadenceResource = await execute('const b=window.__ccQACadenceBenchmark;b.stop();return {metric:"concurrent sprite src mutations in the same real WebKit, not whole-app CPU or energy",durationMs:performance.now()-b.started,samples:b.samples}')
  } finally { await execute('window.__ccQACadenceBenchmark?.stop();delete window.__ccQACadenceBenchmark;return true') }
  const [continuous, paced] = report.cadenceResource.samples
  assert(paced.frameUpdates < continuous.frameUpdates * .9, 'Work cadence did not reduce repeated frame updates by at least ten percent')
  report.checks.push('same-WebKit concurrent comparison reduces sprite frame updates against continuous playback')
  report.transparentInput = { enabled: false, coverage: 'Cross-application hardware hit delivery is not covered by synthetic DOM events; production input routing remains unchanged' }
  await click('#companion-window-close')
  await until('Companion close control', async () => !(await command('/window/handles')).includes('companion'))
  for(const clip of ['celebrate','curiosity'])assert.equal(report.performances.visuals[clip]?.ok,true,report.performances.visuals[clip]?.error)
  report.ok = true
}
try {
  await run()
} catch (error) {
  report.ok = false; report.error = error.stack
  // 停在哪、当时页面上是什么:只有一句「timed out」查不出原因。取不到就算了,不盖住原来的错。
  if (session && !exit) {
    try {
      const run = (script, args = []) => api(`/session/${session}/execute/sync`, { script, args })
      report.failure = await run('return {shared:[...document.querySelectorAll("#settings-drawer.is-open *")].map(el => el.shadowRoot?.textContent).filter(Boolean).join(" | ").slice(0,2000),text:(document.querySelector("#settings-drawer.is-open") ?? document.body).innerText.slice(0,2000),errors:window.__ccDeskQAErrors ?? null}')
      await writeFile(join(output, 'failure.png'), Buffer.from(await api(`/session/${session}/screenshot`), 'base64'))
    } catch (failure) { report.failure ??= String(failure) }
    console.error(JSON.stringify(report.failure))
  }
  throw error
} finally {
  await writeFile(join(output, 'embedded-report.json'), JSON.stringify(report, null, 2))
  if (session && !exit) await api(`/session/${session}`, undefined, 'DELETE').catch(() => {})
  if (!exit) {
    child.kill('SIGTERM')
    await new Promise(resolve => { const timer = setTimeout(() => { if (!exit) child.kill('SIGKILL'); resolve() }, 5000); child.once('exit', () => { clearTimeout(timer); resolve() }) })
  }
  // 带着小岛退出会把「开」留在盘上;收尾时回到「关」,不留给下一趟。
  await resetIslandSetting().catch(() => {})
  log.end()
  console.log(JSON.stringify(report))
}
