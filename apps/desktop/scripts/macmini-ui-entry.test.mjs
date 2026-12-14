import { supportsBrowserSnapshot } from './macmini-browser-snapshot.mjs'
import { supportsAppSnapshot } from './macmini-app-snapshot.mjs'
import { test, expect } from 'vitest'
import { assertPushedSource, browserHarness, sshInvocation, usesBrowserSourceSnapshot } from './macmini-ui-protocol.mjs'
import { main } from './macmini-ui.mjs'
import { baseSourceCommit, desktopQAConfig } from './macmini-ui-remote.mjs'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readJsonFile } from '../../../src/lib/read-json-file'

const jsonBody = input => JSON.parse(input.subarray(4 + input.readUInt32BE(0)))

test('fake SSH carries gate limits to both remote lanes and propagates failure', () => {
  for (const lane of ['status', 'doctor', 'native-smoke', 'capture', 'browser', 'unit', 'embedded',
    'embedded-build', 'production-build', 'app-status', 'app-prepare', 'app-build', 'app-maestro']) {
    const calls = []
    const fakeSSH = (...args) => { calls.push(args); return { status: 124 } }
    expect(main(['node', 'entry', lane], { PATH: '/fake-ssh', CC_UI_LOCK_WAIT_MS: '20', CC_UI_LOAD_WAIT_MS: '30', CC_UI_JOB_TIMEOUT_MS: '40' }, fakeSSH)).toBe(124)
    expect(calls).toHaveLength(1)
    const [file, args, options] = calls[0]
    expect(file).toBe('ssh')
    expect(args.at(-1)).toContain('CC_UI_LOCK_WAIT_MS=20 CC_UI_LOAD_WAIT_MS=30 CC_UI_JOB_TIMEOUT_MS=40')
    expect(args.at(-1)).toContain('/macmini-lab-bootstrap.mjs')
    expect(jsonBody(options.input).command).toBe(lane)
    expect(options.env.PATH).toBe('/fake-ssh')
    // 没点名机器时:不开窗口的去默认测试机,要开窗口的去没人用的那台;哪条道都不再去大脑那台。
    const windowLane = ['doctor', 'native-smoke', 'capture', 'embedded', 'embedded-build'].includes(lane)
    expect(args).toContain(windowLane ? 'homebot-mac-mini' : 'xgz-mac-mini')
    expect(args).not.toContain('homes-mac-mini')
  }
})

test('a lane that opens a real window is refused for the shared machine before SSH is contacted', () => {
  for (const lane of ['doctor', 'native-smoke', 'capture', 'embedded', 'embedded-build', 'embedded-desk', 'embedded-desk-build']) {
    expect(() => main(['node', 'entry', lane, 'xgz'], { CC_UI_EXPECTED_SOURCE: 'a'.repeat(40) }, () => { throw Error('SSH called') })).toThrow(/WINDOW_BLOCKED/)
  }
  expect(() => main(['node', 'entry', 'browser', 'home'], {}, () => { throw Error('SSH called') })).toThrow(/target/)
})

test('the receiver refuses window lanes on the shared machine before queueing, locking or creating output', () => {
  const remote = readFileSync(new URL('./macmini-ui-remote.mjs', import.meta.url), 'utf8')
  const gate = remote.indexOf('assertLaneAllowed(mini, request.command)')
  expect(gate).toBeGreaterThan(remote.indexOf('validateRequest(request)'))
  for (const later of ['readFile(configPath', 'await acquireMachineLock', 'await mkdir(run', "request.command === 'status'"]) expect(gate).toBeLessThan(remote.indexOf(later))
  // 与 NATIVE_BLOCKED / APP_BLOCKED 一样退出 2:是「这台机器不做这件事」,不是测试失败。
  expect(remote).toContain('try { assertLaneAllowed(mini, request.command) } catch (error) { console.error(error.message); return 2 }')
  // 驱动真实窗口的脚本自己也查一遍:就算有人绕开执行器直接跑它,也开不出窗口。
  const embedded = readFileSync(new URL('./macmini-embedded-ui.mjs', import.meta.url), 'utf8')
  expect(embedded.indexOf("assertLaneAllowed(mini, 'embedded')")).toBeGreaterThan(embedded.indexOf('const mini = miniConfiguration('))
  expect(embedded.indexOf("assertLaneAllowed(mini, 'embedded')")).toBeLessThan(embedded.indexOf('const lab = await realpath(mini.labHome)'))
})

// 2026-12-12 xgz 上第一次真跑 browser:30 条里 `Error: spawn bun ENOENT`。浏览器夹具从 PATH 起 bun,而 PATH 里只有
// 快照自己的 toolchain(不存在)和账号主目录的 ~/.bun/bin —— 那台机器的 bun 登记在 lab 里,账号下根本没装。
test('child processes find the registered Bun and Rust on PATH, without relying on tools installed in the account', () => {
  const remote = readFileSync(new URL('./macmini-ui-remote.mjs', import.meta.url), 'utf8')
  const path = remote.match(/PATH: `([^`]+)`/)[1].split(':')
  expect(path.slice(0, 3)).toEqual(['${nativeToolsRoot}/toolchain/bin', '${dirname(mini.bun)}', '${dirname(mini.cargo)}'])
  expect(path.indexOf('${dirname(mini.bun)}')).toBeLessThan(path.indexOf('${mini.homeDir}/.bun/bin'))
})

// 2026-12-12 `status homebot` 直接崩:那台 lab 的底座源码是归档(带 snapshot.json),不是 git 克隆,
// 而 status 和排队用的提交号只会问 git。embedded、unit 这些不走快照的道同样在拿锁前就倒。
test('the base source commit comes from the lab base receipt, and from git only when there is none', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cc-lab-base-'))
  try {
    const git = args => { throw Error('git asked: ' + args.join(' ')) }
    writeFileSync(join(root, 'snapshot.json'), JSON.stringify({ commit: 'c'.repeat(40) }))
    expect(await baseSourceCommit(root, { git })).toBe('c'.repeat(40))
    for (const bad of ['{"commit":"HEAD"}', '{}', '{"commit":"' + 'c'.repeat(39) + '"}']) {
      writeFileSync(join(root, 'snapshot.json'), bad)
      await expect(baseSourceCommit(root, { git })).rejects.toThrow('git asked: -C ' + join(root, 'project') + ' rev-parse HEAD')
    }
    rmSync(join(root, 'snapshot.json'))
    expect(await baseSourceCommit(root, { git: args => 'd'.repeat(40) + ' via ' + args[0] })).toBe('d'.repeat(40) + ' via -C')
  } finally { rmSync(root, { recursive: true, force: true }) }
  const remote = readFileSync(new URL('./macmini-ui-remote.mjs', import.meta.url), 'utf8')
  expect(remote.match(/rev-parse/g)).toHaveLength(1)
})

test('status on the shared machine never contacts a UI driver and does not need one to be healthy', () => {
  const remote = readFileSync(new URL('./macmini-ui-remote.mjs', import.meta.url), 'utf8')
  expect(remote).toContain("const endpoint = mini.windows ? assertLoopbackEndpoint(config.endpoint) : null")
  expect(remote).toContain("if (!mini.windows) controller = { ready: false, message: 'headless-only machine: no UI driver is installed or contacted here' }")
  expect(remote).toContain('return controller.ready || !mini.windows ? 0 : 1')
})

test('invalid limits fail before fake SSH executes', () => {
  for (const value of ['0', '-1', 'NaN', '1; touch /tmp/no', '1.2']) {
    expect(() => main(['node', 'entry', 'browser'], { CC_UI_LOCK_WAIT_MS: value }, () => { throw Error('SSH called') })).toThrow('Invalid machine gate limit')
  }
})

test('desktop WebKit candidate jobs require an immutable source before contacting the mini', () => {
  for (const lane of ['embedded-desk-build', 'embedded-desk']) {
    expect(() => main(['node', 'entry', lane], {}, () => { throw Error('SSH called') })).toThrow(/requires CC_UI_EXPECTED_SOURCE/)
    const calls = []
    expect(main(['node', 'entry', lane], { CC_UI_EXPECTED_SOURCE: 'a'.repeat(40) }, (...args) => {
      calls.push(args)
      return { status: 0 }
    })).toBe(0)
    expect(jsonBody(calls[0][2].input)).toEqual({ command: lane })
    expect(calls[0][1].at(-1)).toContain(`CC_UI_EXPECTED_SOURCE=${'a'.repeat(40)}`)
  }
})

test('production package requests with an expected commit must use the immutable snapshot', () => {
  const candidate = 'c'.repeat(40)
  expect(usesBrowserSourceSnapshot('production-build', candidate)).toBe(true)
  expect(usesBrowserSourceSnapshot('production-build')).toBe(false)
  expect(usesBrowserSourceSnapshot('native-smoke', candidate)).toBe(false)
  expect(sshInvocation('production-build', 'xgz', undefined, undefined, {
    CC_UI_EXPECTED_SOURCE: candidate,
  }).args.at(-1)).toContain(`CC_UI_EXPECTED_SOURCE=${candidate}`)
})

test('desktop WebKit uses the product geometry with only the isolated QA application and assets', () => {
  const read = path => readJsonFile(fileURLToPath(new URL(path, import.meta.url)))
  const product = read('../src-tauri/tauri.conf.json')
  const qa = read('../art/cc-v1/native-motion-qa/tauri.qa.json')
  const config = desktopQAConfig(qa, product)
  expect(config.identifier).toBe('com.tendhearth.cc-motion-qa-20261029')
  expect(config.app.windows).toEqual([{ ...product.app.windows[0], label: 'main', title: 'Tendhearth CC Desktop QA', url: 'index.html' }])
  expect(config.app.security.assetProtocol).toEqual({ enable: true, scope: [] })
  expect(config.bundle.externalBin).toEqual([])
})

// 小岛的真窗口验收要它的页面听得到宿主的事件:QA 包只多带正式那一份 island 权限(一条 core:event:default),别的一样不加。
test('the QA application grants the island window only the product island capability', () => {
  const read = path => readJsonFile(fileURLToPath(new URL(path, import.meta.url)))
  const qa = read('../art/cc-v1/native-motion-qa/tauri.qa.json')
  const [inline, ...references] = qa.app.security.capabilities
  expect(references).toEqual(['island'])
  expect(inline.identifier).toBe('cc-motion-native-qa')
  expect(inline.windows).toEqual(['main', 'companion'])
  expect(inline.permissions.filter(permission => !permission.startsWith('core:'))).toEqual([])
  expect(read('../src-tauri/capabilities/island.json')).toMatchObject({ identifier: 'island', windows: ['island'], permissions: ['core:event:default'] })
  // 桌面那条道的配置原样带着这份名单。
  expect(desktopQAConfig(qa, read('../src-tauri/tauri.conf.json')).app.security.capabilities).toEqual(qa.app.security.capabilities)
})

test('remote installed executor blocks verify and gates all CPU dispatch', () => {
  const remote = readFileSync(new URL('./macmini-ui-remote.mjs', import.meta.url), 'utf8')
  expect(remote).toContain("['affected', 'full', 'full-platform'].includes(request.command)")
  expect(remote).not.toContain("['run', 'verify'")
  expect(remote.indexOf('await acquireMachineLock')).toBeLessThan(remote.indexOf('switch (request.command)'))
  expect(remote).toContain('onAcquired: lifecycle.acquired')
  expect(remote).toContain('lifecycle.track(child)')
  const snapshot = readFileSync(new URL('./macmini-app-snapshot.mjs', import.meta.url), 'utf8')
  expect(snapshot.indexOf('await acquireMachineLock')).toBeLessThan(snapshot.indexOf("tar = spawn"))
})

test('both installed desktop and App receivers acquire the machine gate before work', () => {
  for (const name of ['macmini-ui-remote.mjs', 'macmini-app-snapshot.mjs']) {
    const source = readFileSync(new URL(name, import.meta.url), 'utf8')
    expect(source).toContain("path: join(mini.homeDir, 'ci/lock')")
    expect(source).toContain('await acquireMachineLock')
    expect(source).toContain('onAcquired: lifecycle.acquired')
    expect(source).toContain('lifecycle.track(')
  }
})

test('legacy verify lanes fail locally before reaching even an old remote', () => {
  for (const lane of ['affected', 'full', 'full-platform']) {
    expect(() => main(['node', 'entry', lane], {}, () => { throw Error('SSH called') })).toThrow('verify runs on the primary Mac')
  }
})

test('browser transport is isolated from the App and native desktop wrappers', () => {
  const calls=[]
  main(['node','entry','browser'],{},(...args)=>{calls.push(args);return {status:0}})
  expect(calls[0][1].at(-1)).toContain('/macmini-lab-bootstrap.mjs')
  expect(sshInvocation('browser').args.at(-1)).toContain('/browser-run.mjs')
  expect(sshInvocation('unit').args.at(-1)).toContain('/run.mjs')
  const receiver=readFileSync(new URL('./macmini-browser-snapshot.mjs',import.meta.url),'utf8')
  const lock = receiver.indexOf('await acquire(')
  expect(lock).toBeGreaterThanOrEqual(0)
  expect(lock).toBeLessThan(receiver.indexOf('await (fs.mkdir??nativeFs.mkdir)(snapshotRoot'))
  expect(receiver).toContain('archiveSha256')
  expect(receiver).toContain('Workspace dependency leaves snapshot')
  expect(receiver).toContain("{...config,browserRoot:root}")
  expect(receiver).not.toContain('appRoot:')
  const remote=readFileSync(new URL('./macmini-ui-remote.mjs',import.meta.url),'utf8')
  expect(remote).toContain("probe.listen(4198,'127.0.0.1'")
  expect(remote).toContain('Browser snapshot changed while queued')
})

test('mini 浏览器道只跑出截图的 spec:恰好是会往 WECHAT_CC_DESIGN_SHOTS 写图的那些(断言交给 CI 的 desktop-e2e)',()=>{
 const remote=readFileSync(new URL('./macmini-ui-remote.mjs',import.meta.url),'utf8')
 const suites=remote.match(/const specs=phase==='before' \? (\[[^\]]*\]) : (\[[^\]]*\])/)
 expect(suites).not.toBeNull()
 const after=JSON.parse(suites[2].replaceAll("'",'"').replace(/\s+/g,''))
 const dir=new URL('../playwright/',import.meta.url)
 const shooting=readdirSync(dir).filter(f=>f.endsWith('.spec.ts')&&readFileSync(new URL(f,dir),'utf8').includes('WECHAT_CC_DESIGN_SHOTS')).sort()
 expect([...after].sort()).toEqual(shooting)
 expect(JSON.parse(suites[1].replaceAll("'",'"').replace(/\s+/g,''))).toEqual(['design-unify-shots.spec.ts','cc-alive-shots.spec.ts'])
})

test('browser launch uses the lab-owned public Chromium cache, checked to be inside the lab, never a personal one',()=>{
 const remote=readFileSync(new URL('./macmini-ui-remote.mjs',import.meta.url),'utf8')
 expect(remote).toContain("const browsers=await insideLab(join(config.browserRuntimeRoot??config.root,'cache/browser'))")
 expect(remote).toContain('PLAYWRIGHT_BROWSERS_PATH:browsers')
 // 大脑那台退役后,只有它用过的那两条路一起退:固定的 browser-1228 可执行文件、账号自己的 Playwright 缓存。
 expect(remote).not.toContain('Library/Caches/ms-playwright')
 expect(remote).not.toContain('browser-1228')
 expect(remote).not.toContain('CC_UI_BROWSER_EXECUTABLE')
 const config=readFileSync(new URL('../playwright.config.ts',import.meta.url),'utf8')
 expect(config).not.toContain('CC_UI_BROWSER_EXECUTABLE')
 expect(config).toContain('headless: true')
})

test('snapshot modules expose an explicit entry for trusted import wrappers and browser caches stay separate',()=>{
 for(const name of ['macmini-app-snapshot.mjs','macmini-browser-snapshot.mjs']){
  const source=readFileSync(new URL(name,import.meta.url),'utf8')
  expect(source).toContain('export async function main()')
  expect(source).toContain('lifecycle.assertRunning()')
 }
 const browser=readFileSync(new URL('./macmini-browser-snapshot.mjs',import.meta.url),'utf8')
 expect(browser).toContain('config.browserSourceRoot??config.appRoot')
 expect(browser).toContain("readFile(join(cacheRoot,'snapshot.json')")
 expect(browser).toContain('PUBLIC_CACHE_COMMIT')
 expect(browser).toContain("gitObject('blob',bytes)!==file.blob")
})

test('snapshot refs are plain names; anything a shell or git would read differently is refused',()=>{
 for(const ref of ['cc-alive-2','topics-are-projects','integrate/1127','origin/dev','codex/lab-health','v1.8.12']){
  expect(supportsBrowserSnapshot(ref)).toBe(true)
  expect(supportsAppSnapshot(ref)).toBe(true)
 }
})

test('only commits already on a pushed origin/* branch may be sent',()=>{
 const git=out=>()=>Buffer.from(out)
 expect(assertPushedSource(git('  origin/dev\n  origin/codex/x\n'),'a'.repeat(40))).toEqual(['origin/dev','origin/codex/x'])
 expect(()=>assertPushedSource(git(''),'b'.repeat(40))).toThrow(/not on any pushed origin\/\* branch/)
 expect(()=>assertPushedSource(git('  upstream/dev\n'),'c'.repeat(40))).toThrow(/push it/)
})

test('reply speaker transports the registered App flow', () => {
  const calls = []
  expect(main(['node', 'entry', 'app-maestro', 'reply-speaker'], {}, (...args) => { calls.push(args); return { status: 0 } })).toBe(0)
  expect(calls).toHaveLength(1)
  expect(calls[0][1].at(-1)).toContain('/macmini-lab-bootstrap.mjs')
  expect(sshInvocation('app-maestro', 'xgz', undefined, 'reply-speaker').args.at(-1)).toContain('/app-run.mjs')
  expect(jsonBody(calls[0][2].input)).toEqual({ command: 'app-maestro', flow: 'reply-speaker' })
})


test('attention UI evidence uses the locked browser lane and a test-only baseline harness',()=>{
 const remote=readFileSync(new URL('./macmini-ui-remote.mjs',import.meta.url),'utf8')
 const receiver=readFileSync(new URL('./macmini-browser-snapshot.mjs',import.meta.url),'utf8')
 expect(remote).toContain("['design-unify-shots.spec.ts','cc-alive-shots.spec.ts']")
 expect(receiver).toContain("target === 'browser' ? browserHarness : []")
 expect(browserHarness).toContainEqual(['cc-alive-shots.spec.ts','apps/desktop/playwright/cc-alive-shots.spec.ts'])
 expect(remote).toContain("selected.appRoot !== config.appRoot")
 expect(remote.indexOf('assertExpectedSource(process.env.CC_UI_EXPECTED_SOURCE, actual)')).toBeLessThan(remote.indexOf('await mkdir(run'))
})






test('unified acceptance uses the bounded suite',()=>{
 const calls=[]
 main(['node','entry','browser','homebot'],{CC_UI_BROWSER_SUITE:'mini-ui-acceptance'},(...args)=>{calls.push(args);return{status:0}})
 expect(calls[0][1].at(-1)).toContain('CC_UI_BROWSER_SUITE=mini-ui-acceptance')
 expect(()=>main(['node','entry','browser'],{CC_UI_BROWSER_SUITE:'arbitrary.spec.ts'},()=>{throw Error('SSH called')})).toThrow('Invalid browser suite')
 const remote=readFileSync(new URL('./macmini-ui-remote.mjs',import.meta.url),'utf8')
 expect(remote).toContain("'butler-checkup.spec.ts'")
 expect(remote).toContain("['task-detail-minimal.spec.ts','--grep','ordinary single-executor']")
})

