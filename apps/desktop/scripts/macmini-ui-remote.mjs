// Dedicated-mini executor. The local entry only transports a bounded JSON request.
import { execFileSync, spawn } from 'node:child_process'
import { lstat, mkdir, readFile, writeFile, realpath, rm } from 'node:fs/promises'
import { createWriteStream, existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { jobLifecycle, waitForStep } from './macmini-job-lifecycle.mjs'
import { acquireMachineLock, machineGateOptions } from './macmini-machine-lock.mjs'
import { labHealth } from './macmini-lab-health.mjs'
import { createServer } from 'node:net'
import { basename, dirname, join, relative } from 'node:path'
import { pathToFileURL } from 'node:url'
import { isInsideLab, miniConfiguration, assertLaneAllowed, assertLoopbackEndpoint, createOfflineSession, validateRequest, assertExpectedSource, usesDeskSnapshot, usesBrowserSourceSnapshot } from './macmini-ui-protocol.mjs'

const textCommand = (file, args) => execFileSync(file, args, { encoding: 'utf8' }).trim()

export function desktopQAConfig(qa, product) {
  return {
    ...qa,
    build: { ...qa.build, beforeBuildCommand: 'bun scripts/prepare-cc-motion-native-qa.mjs --desk' },
    app: {
      ...qa.app,
      windows: [{ ...product.app.windows[0], label: 'main', title: 'Tendhearth CC Desktop QA', url: 'index.html' }],
      // Retain the locked Cargo feature while denying access to every host asset.
      security: { ...qa.app.security, assetProtocol: { enable: true, scope: [] } },
    },
  }
}

/** 底座源码的提交号。lab 的底座可以是带 snapshot.json 的归档(homebot、xgz),也可以是 git 浅克隆;先认回执,没有才问 git。 */
export async function baseSourceCommit(root, { git = args => textCommand('/usr/bin/git', args) } = {}) {
  try {
    const { commit } = JSON.parse(await readFile(join(root, 'snapshot.json'), 'utf8'))
    if (typeof commit === 'string' && /^[a-f0-9]{40}$/.test(commit)) return commit
  } catch (error) { if (error.code !== 'ENOENT') throw error }
  return git(['-C', join(root, 'project'), 'rev-parse', 'HEAD'])
}

export async function runRemote(inputStream, executorDir, lifecycle = jobLifecycle()) {
  lifecycle.onStop(() => inputStream.destroy?.())
  try { return await executeRemote(inputStream, executorDir, lifecycle) }
  finally { await lifecycle.finish() }
}

async function executeRemote(inputStream, executorDir, lifecycle) {
  const identity = { computerName: textCommand('/usr/sbin/scutil', ['--get', 'ComputerName']),
    homeDir: homedir(), platformName: process.platform }
  const mini = miniConfiguration(identity)
  const labHome = mini.labHome
  const configPath = join(labHome, 'active.json')

  let input = ''
  for await (const chunk of inputStream) {
    input += chunk
    if (input.length > 1024) throw Error('UI lab request is too large')
  }
  const request = JSON.parse(input)
  validateRequest(request)
  if (['affected', 'full', 'full-platform'].includes(request.command)) throw Error('bun run verify runs on the primary Mac, never on mini')
  // Reuse the same command allowlist at the receiving boundary.
  // 有人在用的那台机器不开窗口:在读配置、排队、拿锁、建目录之前就拒绝,和 NATIVE_BLOCKED 一样退出 2。
  try { assertLaneAllowed(mini, request.command) } catch (error) { console.error(error.message); return 2 }
  const config = JSON.parse(await readFile(configPath, 'utf8'))
  // 不开窗口的机器上没有、也不去连 UI 驱动(Appium):它的 active.json 不需要 endpoint 和 runtime。
  const endpoint = mini.windows ? assertLoopbackEndpoint(config.endpoint) : null
  const realLabHome = await realpath(labHome)

  async function insideLab(path) {
    const resolved = await realpath(path)
    if (!isInsideLab(realLabHome, resolved)) throw Error('Configured path leaves the dedicated UI lab')
    return resolved
  }
  // Appium identifies the lab by its configured prefix.
  const legacyLabPath = resolved => join(labHome, relative(realLabHome, resolved))
  const desk = usesDeskSnapshot(request.command)
  const expectedSource = process.env.CC_UI_EXPECTED_SOURCE
  const candidateBuild = request.command === 'production-build' && expectedSource !== undefined
  if ((desk || candidateBuild) && (!config.browserRoot || expectedSource === undefined)) {
    throw Error('Desktop candidate jobs require a verified browser snapshot and an expected source')
  }
  const usesBrowserRoot = usesBrowserSourceSnapshot(request.command, expectedSource)
  const root = await insideLab(usesBrowserRoot ? config.browserRoot ?? config.root : config.root)
  const nativeToolsRoot = desk || candidateBuild ? await insideLab(config.root) : root
  const browserSnapshot = usesBrowserRoot && config.browserRoot ? JSON.parse(await readFile(join(root, 'snapshot.json'), 'utf8')) : null
  const project = await insideLab(join(root, 'project'))
  const runtime = mini.windows ? await insideLab(config.runtime) : null
  const environment = {}
  for (const name of ['HOME', 'USER', 'LOGNAME', 'TMPDIR', 'SHELL', 'LANG', 'LC_ALL']) {
    if (process.env[name]) environment[name] = process.env[name]
  }
  // 子进程从 PATH 找 bun / cargo(浏览器夹具起 bun,tauri build 起 cargo):登记的那两份排在账号主目录的前面,
  // 账号下没装也能跑 —— xgz 那台就没装,第一次真跑 30 条 `spawn bun ENOENT`。
  Object.assign(environment, {
    PATH: `${nativeToolsRoot}/toolchain/bin:${dirname(mini.bun)}:${dirname(mini.cargo)}:${mini.homeDir}/.cargo/bin:${mini.homeDir}/.bun/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin`,
    ...(runtime ? { APPIUM_HOME: join(runtime, 'extensions') } : {}), CARGO_HOME: join(nativeToolsRoot, 'cargo-cache'),
    CARGO_TARGET_DIR: join(root, 'native-target'), CARGO_BUILD_JOBS: '2', CARGO_NET_OFFLINE: 'true',
    WECHAT_CC_NO_BUNDLE_MIGRATE: '1', PLAYWRIGHT_SHIM_PORT: '4198', CI: '1',
    PLAYWRIGHT_BROWSERS_PATH: join(root, 'cache/browser'), RUSTC: mini.rustc,
  })

  async function api(path, body, method = body ? 'POST' : 'GET') {
    const response = await fetch(endpoint + path, {
      method, ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(150000), redirect: 'error',
    })
    const result = await response.json()
    if (!response.ok || result.value?.error) throw Error(result.value?.message ?? `UI API returned ${response.status}`)
    return result.value
  }

  function consoleState() {
    const output = textCommand('/usr/sbin/ioreg', ['-n', 'Root', '-d1'])
    const consoleUser = textCommand('/usr/bin/stat', ['-f', '%Su', '/dev/console'])
    const locked = /"CGSSessionScreenIsLocked"\s*=\s*Yes/.test(output)
    const userSessionPresent = /"IOConsoleUsers"/.test(output) && consoleUser === mini.homeDir.split('/').at(-1)
    return { consoleUser, locked: userSessionPresent ? locked : null }
  }

  if (request.command === 'app-status') {
    const { appStatus } = await import('./macmini-ui-app.mjs')
    console.log(JSON.stringify(await appStatus({ config, insideLab, labHome, bun: mini.bun }), null, 2))
    return 0
  }

  if (request.command === 'status') {
    let controller
    if (!mini.windows) controller = { ready: false, message: 'headless-only machine: no UI driver is installed or contacted here' }
    else try { controller = await api('/status') } catch (error) { controller = { ready: false, message: error.message } }
    console.log(JSON.stringify({ identity, root, sourceCommit: browserSnapshot?.commit ?? await baseSourceCommit(root),
      console: consoleState(), endpoint, controller,
      health: await labHealth({ labHome, lockPath: join(mini.homeDir, 'ci/lock') }),
      windows: mini.windows,
      nativeAcceptance: mini.windows
        ? 'requires an unlocked mini and its system UI Automation authorization; status does not prove either'
        : 'never on this machine: it is in daily use and runs headless lanes only (window lanes go to homebot)',
      productionAccess: false, localDesktopFallback: false }, null, 2))
    return controller.ready || !mini.windows ? 0 : 1
  }

  const executionRoot = request.command.startsWith('app-')
    ? await insideLab(config.appRoot ?? (() => { throw Error('APP_BLOCKED: configure an App snapshot first') })()) : root

  // Say what looks wrong before queueing: a full disk or a stuck lock otherwise
  // shows up only as a slow, confusing failure later. Warnings never block.
  const preflight = await labHealth({ labHome, lockPath: join(mini.homeDir, 'ci/lock') })
  if (preflight.warnings.length) console.log(JSON.stringify({ step: 'lab-health', warnings: preflight.warnings }))
  // One machine gate covers every CPU lane, including preparation and native builds.
  await acquireMachineLock({ path: join(mini.homeDir, 'ci/lock'), lane: request.command,
    sha: request.command.startsWith('app-')
      ? JSON.parse(await readFile(join(executionRoot, 'snapshot.json'), 'utf8')).commit
      : browserSnapshot?.commit ?? await baseSourceCommit(root),
    ...machineGateOptions(), onAcquired: lifecycle.acquired, assertRunning: lifecycle.assertRunning })
  // A queued job must never execute a snapshot superseded while it waited.
  const selected = JSON.parse(await readFile(configPath, 'utf8'))
  if (usesBrowserRoot && selected.browserRoot !== config.browserRoot) throw Error('Browser snapshot changed while queued; retry the lab entry')
  if (request.command.startsWith('app-') && selected.appRoot !== config.appRoot) throw Error('App snapshot changed while queued; retry the lab entry')
  if (process.env.CC_UI_EXPECTED_SOURCE !== undefined) {
    const actual = request.command.startsWith('app-') ? JSON.parse(await readFile(join(executionRoot, 'snapshot.json'), 'utf8')).commit : browserSnapshot?.commit
    assertExpectedSource(process.env.CC_UI_EXPECTED_SOURCE, actual)
  }
  const run = join(executionRoot, 'artifacts', new Date().toISOString().replaceAll(':', '-') + '-' + request.command)
  const temporaryRoot = join(run, 'tmp')
  lifecycle.assertRunning()
  await mkdir(run, { recursive: true, mode: 0o700 })
  await mkdir(temporaryRoot, { mode: 0o700 })
  // Keep explicit state inside this run's temp root, preserving the repository's
  // test-runner state guard and avoiding state shared by different lab runs.
  Object.assign(environment, { TMPDIR: temporaryRoot,
    WECHAT_STATE_DIR: join(temporaryRoot, 'daemon'), WECHAT_CC_WORKBENCH_STATE_DIR: join(temporaryRoot, 'workbench') })
  let sequence = 0

  async function command(label, file, args, { offline = true, cwd = project, extraEnv = {}, timeoutMs } = {}) {
    lifecycle.assertRunning()
    const log = join(run, `${++sequence}-${label}.log`)
    console.log(JSON.stringify({ step: label, log, offline }))
    const chunks = []
    const logStream = createWriteStream(log, { flags: 'wx', mode: 0o600 })
    let logError
    logStream.on('error', error => { logError = error })
    const child = offline
      ? spawn('/usr/bin/sandbox-exec', ['-f', join(root, 'offline-tests.sb'), file, ...args], { cwd, env: { ...environment, ...extraEnv }, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
      : spawn(file, args, { cwd, env: { ...environment, ...extraEnv }, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
    lifecycle.track(child)
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { chunks.push(chunk); logStream.write(chunk) })
    let code, timedOut
    // 一步结束就把它那一组剩下的进程收掉;带了时限的(App 的单条流程)到点整组结束。
    try { ({ code, timedOut } = await waitForStep(child, { timeoutMs })) }
    finally { await new Promise(resolve => logStream.end(resolve)) }
    if (logError) throw logError
    console.log(Buffer.concat(chunks).toString().split('\n').slice(-18).join('\n'))
    if (timedOut) throw Error(`${label} timed out after ${Math.round(timeoutMs / 1000)}s and was stopped; see ${log}`)
    if (code !== 0) throw Error(`${label} failed (${code}); see ${log}`)
    return { label, exitCode: code, log }
  }

  async function unit() {
    const qaConfig = await readFile(join(project, 'apps/desktop/art/cc-v1/native-motion-qa/tauri.qa.json'), 'utf8')
    await command('qa-stage', '/opt/homebrew/bin/node', ['apps/desktop/scripts/prepare-cc-motion-native-qa.mjs'])
    return [
      await command('protocol', mini.bun, ['--bun', 'vitest', 'run', 'apps/desktop/scripts/macmini-ui-protocol.test.mjs']),
      await command('companion-gesture', mini.bun, ['--bun', 'vitest', 'run', '--maxWorkers=2', 'src/features/workbench/service/view.test.ts', 'src/daemon/wiring/wire-pet-activities.test.ts', 'packages/protocol/src/desktop-api-pet.test.ts', 'apps/desktop/src/pet-activities.test.ts', 'apps/desktop/src/companion-drag.test.ts', 'apps/desktop/src/companion-motion.test.ts', 'apps/desktop/src/companion-window.test.ts', 'apps/desktop/src/companion-status.test.ts', 'apps/desktop/src/main-navigation.test.ts', 'apps/desktop/src/pet/pet.test.ts', 'apps/desktop/src/pet/life/life-director.test.ts', 'apps/desktop/src/pet/renderer/sprite-renderer.test.ts', 'apps/desktop/scripts/prepare-cc-motion-native-qa.test.ts']),
      await command('test-environment', mini.bun, ['--bun', 'vitest', 'run', 'src/lib/config.test.ts', 'apps/desktop/shim.e2e.test.ts']),
      await command('native-library', mini.cargo, ['test', '--offline', '--locked', '--lib'], {
        cwd: join(project, 'apps/desktop/src-tauri'), extraEnv: { TAURI_CONFIG: qaConfig },
      }),
    ]
  }

  async function browser() {
    // Reject an occupied port rather than accidentally reading an older shim.
    await new Promise((resolve, reject) => { const probe=createServer(); probe.once('error',reject);probe.listen(4198,'127.0.0.1',()=>probe.close(resolve)) })
    const phase=browserSnapshot?.phase ?? 'after'
    // mini 的浏览器道只出截图(2026-11-27 主人同意):断言由 CI 的 desktop-e2e 全量跑(同一个 Chromium、整个 playwright 目录),
    // 这里再跑一遍只是重复。留下的是会往 WECHAT_CC_DESIGN_SHOTS 写图的那些 spec —— 截图是 mini 独有的东西。
    const specs=phase==='before' ? ['design-unify-shots.spec.ts','cc-alive-shots.spec.ts'] : [
      'account-setting.spec.ts','phone-join.spec.ts','design-shots.spec.ts','design-unify-shots.spec.ts','cc-alive-shots.spec.ts','butler-checkup.spec.ts','converse-reply-extras.spec.ts',
      'now-minimal-requests.spec.ts','t5-conversation.spec.ts','task-detail-minimal.spec.ts','workbench-layout.spec.ts','workbench-preview.spec.ts','workbench-origin.spec.ts','island.spec.ts','shared-memory.spec.ts','shared-thread.spec.ts','chat-model-menu.spec.ts']
    // 随各自分支才进仓库的;旧快照没有就不跑,其余缺文件仍由 Playwright 报错。
    const optionalSpecs=new Set(['account-setting.spec.ts','phone-join.spec.ts','butler-checkup.spec.ts','design-shots.spec.ts','converse-reply-extras.spec.ts','now-minimal-requests.spec.ts','workbench-preview.spec.ts','workbench-origin.spec.ts','island.spec.ts','shared-memory.spec.ts','shared-thread.spec.ts','chat-model-menu.spec.ts'])
    const presentSpecs=specs.filter(spec=>!optionalSpecs.has(spec)||existsSync(join(project,'apps/desktop/playwright',spec)))
    const home=join(run,'home');await mkdir(home,{mode:0o700})
    // lab 自己那份公开 Chromium(chrome-headless-shell,没有界面),不用账号自己的 Playwright 缓存。
    const browsers=await insideLab(join(config.browserRuntimeRoot??config.root,'cache/browser'))
    const acceptance=process.env.CC_UI_BROWSER_SUITE==='mini-ui-acceptance'
    const selectedSpecs=acceptance?(phase==='before'?['task-detail-minimal.spec.ts','--grep','ordinary single-executor']:['task-detail-minimal.spec.ts','butler-checkup.spec.ts']):presentSpecs
    const result=await command('browser',mini.bun,['x','--no-install','playwright','test','-c','playwright.config.ts',...selectedSpecs],{
      cwd:join(project,'apps/desktop'),extraEnv:{HOME:home,WECHAT_CC_INJECT_CSP:'1',WECHAT_CC_DESIGN_SHOTS:join(run,'design-shots'),CC_UI_CAPTURE_PHASE:phase,
        PLAYWRIGHT_BROWSERS_PATH:browsers},
    })
    return {...result,snapshot:browserSnapshot,browsers}
  }

  async function native() {
    const state = consoleState()
    if (state.locked !== false || state.consoleUser !== mini.homeDir.split('/').at(-1)) {
      throw Error('NATIVE_BLOCKED: the mini desktop is locked or unavailable. No session or input was sent; SSH cannot replace system authentication.')
    }
    const appPath = await insideLab(join(root, 'Native Input Control.app'))
    const bundleId = textCommand('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleIdentifier', join(appPath, 'Contents/Info.plist')])
    const legacyRun = legacyLabPath(await insideLab(run))
    const caps = createOfflineSession({ bundleId, appPath: legacyLabPath(appPath),
      stateRoot: join(legacyRun, 'state') })
    for (const folder of ['daemon', 'workbench']) await mkdir(join(run, 'state', folder), { recursive: true, mode: 0o700 })
    caps.capabilities.alwaysMatch['appium:environment'].CC_UI_CONTROL_LOG = join(legacyRun, 'native-events.jsonl')
    let session
    try {
      const created = await api('/session', caps)
      session = created.sessionId
      if (!session) throw Error('UI driver returned no session identifier')
      const execute = (script, args = {}) => api(`/session/${session}/execute/sync`, { script, args: [args] })
      const windows = await execute('macos: listWindows')
      const before = windows.find(window => window.title === 'CC Native Input Control')
      if (!before?.windowId || !before.rect) throw Error('Owned native control window was not found')
      const png = await api(`/session/${session}/element/${before.windowId}/screenshot`)
      await writeFile(join(run, 'control-before.png'), Buffer.from(png, 'base64'))
      if (request.command !== 'capture') {
        const { x, y, width, height } = before.rect
        const startX = x + width * .75, startY = y + height * .5
        await execute('macos: clickAndDragAndHold', { startX, startY, endX: startX + 90, endY: startY + 60,
          duration: .8, holdDuration: .2, velocity: 200 })
        const after = (await execute('macos: listWindows')).find(window => window.windowId === before.windowId)
        if (!after || Math.abs(after.rect.x - x - 90) > 6 || Math.abs(after.rect.y - y - 60) > 6
          || after.rect.width !== width || after.rect.height !== height) throw Error('Native control did not follow the input by the expected displacement')
        const events = (await readFile(join(run, 'native-events.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
        if (!events.some(event => event.event === 'down') || !events.some(event => event.event === 'dragged') || !events.some(event => event.event === 'up')) {
          throw Error('Native control did not receive a complete native input sequence')
        }
        await writeFile(join(run, 'frames.json'), JSON.stringify({ before, after }, null, 2))
      }
      return { nativeControl: request.command === 'capture' ? 'not tested; capture only' : 'passed',
        productDrag: 'not tested by this control', artifacts: run }
    } finally {
      if (session) await api(`/session/${session}`, undefined, 'DELETE')
    }
  }

  try {
    let result
    switch (request.command) {
      case 'app-prepare': case 'app-build': case 'app-maestro': {
        const { runApp } = await import('./macmini-ui-app.mjs')
        result = await runApp({ request, config, insideLab, labHome, run, command, environment, bun: mini.bun, onStop: lifecycle.onStop }); break
      }
      case 'doctor': result = await command('doctor', '/opt/homebrew/bin/node', [join(runtime, 'node_modules/appium/build/lib/main.js'), 'driver', 'doctor', 'mac2'], { offline: false }); break
      case 'unit': result = await unit(); break
      case 'browser': result = await browser(); break
      case 'embedded': result = await command('embedded-webkit', '/opt/homebrew/bin/node', [executorDir ? join(executorDir, 'macmini-embedded-ui.mjs') : 'apps/desktop/scripts/macmini-embedded-ui.mjs'], {
        extraEnv: { CC_UI_ARTIFACT_DIR: run },
      }); break
      case 'embedded-build': result = await command('embedded-qa-build', mini.bun, ['run', '--cwd', 'apps/desktop', 'tauri', 'build',
        '--debug', '--features', 'qa-webdriver', '--bundles', 'app', '--no-sign', '--config', 'art/cc-v1/native-motion-qa/tauri.qa.json'], { extraEnv: { CI: 'true' } }); break
      case 'embedded-desk-build': {
        const receipt = join(root, 'embedded-desk-build.json')
        await rm(receipt, { force: true })
        const qa = JSON.parse(await readFile(join(project, 'apps/desktop/art/cc-v1/native-motion-qa/tauri.qa.json'), 'utf8'))
        const tauri = join(project, 'apps/desktop/src-tauri')
        const product = JSON.parse(await readFile(join(tauri, 'tauri.conf.json'), 'utf8'))
        const config = desktopQAConfig(qa, product)
        const cargoFiles = ['Cargo.toml', 'Cargo.lock'].map(name => join(tauri, name))
        const original = await Promise.all(cargoFiles.map(path => readFile(path)))
        result = await command('embedded-desk-build', mini.bun, ['run', '--cwd', 'apps/desktop', 'tauri', 'build',
          '--debug', '--features', 'qa-webdriver', '--bundles', 'app', '--no-sign', '--config', JSON.stringify(config), '--', '--locked'],
        { extraEnv: { CI: 'true' } })
        for (const [i, path] of cargoFiles.entries()) {
          if (!(await readFile(path)).equals(original[i])) throw Error(`Desktop QA build rewrote ${basename(path)}`)
        }
        const app = await insideLab(join(root, 'native-target/debug/bundle/macos/Tendhearth CC Motion QA.app'))
        if (!isInsideLab(root, app)) throw Error('Desktop QA bundle leaves its snapshot')
        const executable = textCommand('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleExecutable', join(app, 'Contents/Info.plist')])
        if (basename(executable) !== executable || !executable || executable === '.' || executable === '..') throw Error('Invalid QA executable name')
        const binary = await insideLab(join(app, 'Contents/MacOS', executable))
        if (!isInsideLab(join(app, 'Contents/MacOS'), binary)) throw Error('Desktop QA executable leaves its bundle')
        const binaryHash = textCommand('/usr/bin/shasum', ['-a', '256', binary]).split(/\s+/)[0]
        await writeFile(receipt, JSON.stringify({ commit: browserSnapshot.commit, tree: browserSnapshot.sourceTree, binaryHash }), { mode: 0o600 })
        result = { ...result, receipt, source: browserSnapshot }
        break
      }
      case 'embedded-desk': result = await command('embedded-desk', '/opt/homebrew/bin/node', [
        executorDir ? join(executorDir, 'macmini-embedded-ui.mjs') : 'apps/desktop/scripts/macmini-embedded-ui.mjs', '--desk',
      ], { extraEnv: { CC_UI_ARTIFACT_DIR: run, CC_UI_DESK_ROOT: root, CC_UI_DESK_SOURCE: browserSnapshot.commit } }); break
      // Build only: never launch this production-identity application on the mini.
      // Developer ID keys remain on the primary; updater/release signing is off.
      case 'production-build': {
        const tauri = join(project, 'apps/desktop/src-tauri')
        const lockedInputs = ['Cargo.toml', 'Cargo.lock', 'generated/workbench-routes.json'].map(name => join(tauri, name))
        const original = candidateBuild ? await Promise.all(lockedInputs.map(path => readFile(path))) : []
        const sdCli = candidateBuild
          ? await insideLab(join(nativeToolsRoot, 'public-inputs/sd-cli'))
          : join(nativeToolsRoot, 'public-inputs/sd-cli')
        result = await command('production-app-build', mini.bun, ['run', '--cwd', 'apps/desktop', 'tauri', 'build',
          '--bundles', 'app', '--no-sign', '--config', JSON.stringify({ bundle: { createUpdaterArtifacts: false } }), '--', '--locked'], {
          extraEnv: { CI: 'true', WECHAT_CC_ATELIER_SD_CLI: sdCli,
            ...(candidateBuild ? { WECHAT_CC_VERIFIED_BUILD_SOURCE: browserSnapshot.commit } : {}) },
        })
        if (!candidateBuild) break
        for (const [i, path] of lockedInputs.entries()) {
          if (!(await readFile(path)).equals(original[i])) throw Error(`Desktop package build rewrote ${basename(path)}`)
        }
        const app = await insideLab(join(root, 'native-target/release/bundle/macos/Tendhearth CC.app'))
        if (!isInsideLab(root, app)) throw Error('Desktop package leaves its snapshot')
        const plist = (key) => textCommand('/usr/libexec/PlistBuddy', ['-c', `Print :${key}`, join(app, 'Contents/Info.plist')])
        const identifier = plist('CFBundleIdentifier'), executable = plist('CFBundleExecutable'), version = plist('CFBundleShortVersionString')
        if (identifier !== 'com.tendhearth.wechat-cc' || executable !== 'Tendhearth CC') throw Error('Unexpected production bundle identity')
        const product = JSON.parse(await readFile(join(tauri, 'tauri.conf.json'), 'utf8'))
        if (version !== product.version) throw Error('Desktop package version does not match the source')
        const platform = JSON.parse(await readFile(join(tauri, 'tauri.macos.conf.json'), 'utf8'))
        const contents = join(app, 'Contents/MacOS')
        const hash = file => textCommand('/usr/bin/shasum', ['-a', '256', file]).split(/\s+/)[0]
        const binaries = []
        for (const name of [executable, ...platform.bundle.externalBin.map(path => basename(path))]) {
          const path = join(contents, name)
          if (!(await lstat(path)).isFile() || !isInsideLab(contents, await realpath(path))) throw Error(`Invalid bundled binary: ${name}`)
          const architectures = textCommand('/usr/bin/lipo', ['-archs', path]).split(/\s+/)
          if (!architectures.includes('arm64')) throw Error(`Bundled binary lacks Apple silicon: ${name}`)
          binaries.push({ name, architectures, sha256: hash(path) })
        }
        const archive = join(run, 'Tendhearth-CC-unsigned.zip')
        await command('production-app-archive', '/usr/bin/ditto', ['-c', '-k', '--keepParent', app, archive])
        const receipt = join(run, 'production-package.json')
        const packageProof = {
          commit: browserSnapshot.commit, tree: browserSnapshot.sourceTree,
          identifier, version, binaries, sdCliInputSha256: hash(sdCli),
          archive, archiveSha256: hash(archive), developerIdSigned: false, launched: false,
        }
        await writeFile(receipt, JSON.stringify(packageProof, null, 2), { mode: 0o600 })
        result = { ...result, receipt, package: packageProof }
        break
      }
      case 'native-smoke': case 'capture': result = await native(); break
    }
    await writeFile(join(run, 'result.json'), JSON.stringify({ ok: true, command: request.command, result }, null, 2))
    console.log(JSON.stringify({ ok: true, artifacts: run, result }))
  } catch (error) {
    await writeFile(join(run, 'result.json'), JSON.stringify({ ok: false, command: request.command, error: error.message }, null, 2))
    console.error(error.message)
    return /^(NATIVE|APP)_BLOCKED:/.test(error.message) ? 2 : 1
  }
}

// Existing lab wrappers import this module for its side effect.
if (process.argv[1] && (import.meta.url === pathToFileURL(process.argv[1]).href ||
  ['run.mjs', 'app-run.mjs', 'browser-run.mjs'].includes(basename(process.argv[1])))) {
  process.exitCode = await runRemote(process.stdin)
}
