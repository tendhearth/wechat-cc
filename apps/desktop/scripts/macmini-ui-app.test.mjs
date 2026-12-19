import { createHash } from 'node:crypto'
import { test, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdtemp, mkdir, writeFile, readFile, rm, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
vi.mock('node:child_process', () => ({ execFileSync: vi.fn() }))
import { execFileSync } from 'node:child_process'
import { isInsideLab } from './macmini-ui-protocol.mjs'
import { FLOW_TIMEOUT_MS, runApp, waitForMaestroPort, simctlWrapper } from './macmini-ui-app.mjs'

let lab, root, context, calls
beforeEach(async () => {
  // The executor runs on a Mac; Windows has no getuid. Keep preparation mocked.
  vi.stubGlobal('process', { ...process, getuid: () => 501 })
  lab = await realpath(await mkdtemp(join(tmpdir(), 'cc-app-lane-')))
  root = join(lab, 'snapshot')
  const cwd = join(root, 'project/apps/app')
  for (const path of [join(cwd, 'ios'), cwd, join(lab, 'app-tools/java/Contents/Home'), join(cwd, '.maestro'), join(root, 'build/Build/Products/Release-iphonesimulator/Tendhearth.app'), join(root, 'artifacts'), join(root, 'maestro-driver/driver-iPhoneSimulator/Debug-iphonesimulator/maestro-driver-iosUITests-Runner.app')]) await mkdir(path, { recursive: true })
  await writeFile(join(cwd, 'package.json'), '{}')
  for (const name of ['expo', 'expo-modules-core', 'expo-modules-jsi', 'react-native']) {
    await mkdir(join(cwd, 'node_modules', name), { recursive: true })
    await writeFile(join(cwd, 'node_modules', name, 'package.json'), JSON.stringify({ name, version: '1.0.0' }))
  }
  const script = 'local env_args=(PATH="$PATH" HOME="$HOME" PODS_ROOT="$PODS_ROOT" RN_ROOT="$RN_ROOT")\n-derivedDataPath "$DERIVED_DATA_PATH"'
  await mkdir(join(cwd, 'node_modules/expo-modules-jsi/apple/scripts'), { recursive: true })
  await writeFile(join(cwd, 'node_modules/expo-modules-jsi/apple/scripts/build-xcframework.sh'), script)
  const source = { commit: 'a'.repeat(40) }
  await writeFile(join(root, 'snapshot.json'), JSON.stringify(source))
  await writeFile(join(cwd, 'ios/Podfile.lock'), 'fixture-lock')
  await writeFile(join(root, 'prepare-receipt.json'), JSON.stringify({ source, nativeLockHash: createHash('sha256').update('fixture-lock').digest('hex'), jsiScriptHash: createHash('sha256').update(script).digest('hex') }))
  await writeFile(join(root, 'build-receipt.json'), JSON.stringify({ source, app: join(root, 'build/Build/Products/Release-iphonesimulator/Tendhearth.app') }))
  await writeFile(join(root, 'simulator.json'), JSON.stringify({ udid: 'lab-udid' }))
  for (const name of ['cc-acts', 'push-open', 'terminal-sessions']) await writeFile(join(cwd, '.maestro', name + '.yaml'), '')
  execFileSync.mockImplementation((file, args) => {
    expect(file).toBe('/usr/bin/xcrun')
    expect(args.slice(0, 3)).toEqual(['simctl', '--set', join(root, 'simulators')])
    return JSON.stringify({ devices: { ios: [{ name: 'CC UI Lab App', udid: 'lab-udid', state: 'Shutdown' }] } })
  })
  calls = []
  context = { request: { command: 'app-maestro', flow: 'all' }, config: { appRoot: root }, labHome: lab, run: join(root, 'artifacts'),
    waitForDriverPort: async () => 54321,
    environment: { PATH: '/usr/bin:/bin', DEVELOPER_DIR: '/Applications/Xcode.app/Contents/Developer' },
    insideLab: async path => { const resolved = await realpath(path); if (!isInsideLab(lab, resolved)) throw Error('outside lab'); return resolved },
    command: async (label, file, args, options) => { calls.push({ label, file, args, options }); if (label === 'maestro-push-open') throw Error('fixture failure'); return { exitCode: 0 } } }
})

test('manual runner uses the port selected by Maestro for the owned device', async () => {
  await expect(runApp(context)).rejects.toThrow('Maestro failed')
  const launches = calls.filter(call => call.label.startsWith('maestro-runner-launch-'))
  expect(launches).toHaveLength(3)
  for (const call of launches) {
    expect(call.options.extraEnv.SIMCTL_CHILD_PORT).toBe('54321')
    expect(call.args).toContain('lab-udid')
  }
  const debug = join(root, 'debug')
  await mkdir(debug)
  await writeFile(join(debug, 'maestro.log'), 'Selected device lab-udid using port 54321 with execution plan fixture')
  await expect(waitForMaestroPort(debug, 'lab-udid', new AbortController().signal)).resolves.toBe(54321)
  await expect(waitForMaestroPort(debug, 'other-device', new AbortController().signal)).rejects.toThrow('Unexpected Maestro')
  await writeFile(join(debug, 'maestro.log'), 'Selected device lab-udid using port 99999 with execution plan fixture')
  await expect(waitForMaestroPort(debug, 'lab-udid', new AbortController().signal)).rejects.toThrow('Unexpected Maestro')
})
afterEach(async () => { await rm(lab, { recursive: true, force: true }); vi.clearAllMocks(); vi.unstubAllGlobals() })

test('all flows retain individual failures, continue the suite and shut down only the owned simulator', async () => {
  await expect(runApp(context)).rejects.toThrow('Maestro failed')
  const receipt = JSON.parse(await readFile(join(context.run, 'app-results.json'), 'utf8'))
  expect(receipt.results.map(result => [result.flow, result.ok])).toEqual([['cc-acts', true], ['push-open', false], ['terminal-sessions', true]])
  expect(calls.at(-1).label).toBe('simulator-shutdown')
  for (const call of calls.filter(call => call.file.endsWith('/bin/maestro'))) {
    expect(call.args.slice(0, 3)).toEqual(['--device', 'lab-udid', 'test'])
    expect(call.options.extraEnv.HOME).toBe(join(root, 'home'))
    // Maestro 是个 JVM 程序:不许它初始化图形界面,否则有人在用的那台机器的 Dock 上会冒出一个 java 图标。
    expect(call.options.extraEnv.MAESTRO_OPTS).toBe('-Djava.awt.headless=true')
    // 没人看着的时候,一条卡住的流程不能把整台机器的锁占上几个小时:到点记成这条失败,接着跑下一条。
    expect(call.options.timeoutMs).toBe(FLOW_TIMEOUT_MS)
    expect(FLOW_TIMEOUT_MS).toBe(10 * 60 * 1000)
    expect(call.options.extraEnv).not.toHaveProperty('SSH_AUTH_SOCK')
    expect(call.options).not.toHaveProperty('offline', false)
  }
})

// 2026-12-12/13 xgz 上跑全套,三次都卡在同一处:`pair-invalid` 误触扫码按钮后失败,模拟手机上留着「允许使用相机?」的系统框;
// 下一条流程的测试驱动起来后退不到后台(XCTest:Failed to background test runner within 30.0s)就退出了,Maestro 等不到驱动。
// 先试过「下一条开始前把 App 结束掉」:框是系统的,App 没了它还留在主屏上(截图为证),没用。
// 一条流程失败以后设备上可能留着任何东西,所以把自有模拟器重启一遍再跑下一条;没失败就不重启。
test('after a failed flow the owned simulator is restarted before the next flow, and only then', async () => {
  await expect(runApp(context)).rejects.toThrow('Maestro failed')
  const labels = calls.map(call => call.label)
  const restart = ['simulator-restart-shutdown-terminal-sessions', 'simulator-restart-boot-terminal-sessions', 'simulator-restart-ready-terminal-sessions']
  // push-open 是夹具里失败的那一条,排在它后面的是 terminal-sessions。
  const at = labels.indexOf(restart[0])
  expect(labels.slice(at, at + 3)).toEqual(restart)
  expect(at).toBeGreaterThan(labels.indexOf('maestro-push-open'))
  expect(at).toBeLessThan(labels.indexOf('maestro-terminal-sessions'))
  const device = ['simctl', '--set', join(root, 'simulators')]
  expect(calls[at].args).toEqual([...device, 'shutdown', 'lab-udid'])
  expect(calls[at + 1].args).toEqual([...device, 'boot', 'lab-udid'])
  expect(calls[at + 2].args).toEqual([...device, 'bootstatus', 'lab-udid', '-b'])
  for (const call of calls.slice(at, at + 3)) expect(call.file).toBe('/usr/bin/xcrun')
  expect(labels.filter(label => label.startsWith('simulator-restart-'))).toEqual(restart)
})

test('a simulator that will not restart fails the next flow instead of running it on an unknown screen', async () => {
  const command = context.command
  context.command = async (label, ...rest) => {
    const result = await command(label, ...rest)
    if (label === 'simulator-restart-boot-terminal-sessions') throw Error('fixture: boot failed')
    return result
  }
  await expect(runApp(context)).rejects.toThrow('Maestro failed')
  const receipt = JSON.parse(await readFile(join(context.run, 'app-results.json'), 'utf8'))
  expect(receipt.results.map(result => [result.flow, result.ok])).toEqual([['cc-acts', true], ['push-open', false], ['terminal-sessions', false]])
  expect(calls.map(call => call.label)).not.toContain('maestro-terminal-sessions')
  expect(calls.at(-1).label).toBe('simulator-shutdown')
})

// 2026-12-13 xgz 上跑全套,`compose` 和 `goals-edit` 红了,单独重跑也红:App 把「设置里选的语言」存在钥匙串里,
// 流程开头的 `launchApp: clearState` 清不到钥匙串。`demo-walkthrough` 修好(#1207)以后会真的把语言切成中文并留在那里,
// 之后每一条都在中文界面下跑 —— 这两条的断言和手势是按英文界面写的。把设备的钥匙串重置一次,两条立刻恢复通过。
// 所以不管上一条过没过,每条流程开始前都把自有模拟器的钥匙串重置一遍:流程之间、两次运行之间都不许带东西过来。
test('every flow starts from an empty keychain on the owned simulator, after any restart and before Maestro', async () => {
  await expect(runApp(context)).rejects.toThrow('Maestro failed')
  const labels = calls.map(call => call.label)
  for (const flow of ['cc-acts', 'push-open', 'terminal-sessions']) {
    const at = labels.indexOf(`keychain-reset-${flow}`)
    expect(at, flow).toBeGreaterThan(-1)
    expect(at, flow).toBeLessThan(labels.indexOf(`maestro-${flow}`))
    expect(calls[at].file).toBe('/usr/bin/xcrun')
    expect(calls[at].args).toEqual(['simctl', '--set', join(root, 'simulators'), 'keychain', 'lab-udid', 'reset'])
  }
  expect(labels.filter(label => label.startsWith('keychain-reset-'))).toHaveLength(3)
  // 重启之后钥匙串服务才是新的,重置要排在重启后面。
  expect(labels.indexOf('keychain-reset-terminal-sessions')).toBeGreaterThan(labels.indexOf('simulator-restart-ready-terminal-sessions'))
})

test('a keychain that cannot be reset fails that flow instead of running it on leftover state', async () => {
  const command = context.command
  context.command = async (label, ...rest) => {
    const result = await command(label, ...rest)
    if (label === 'keychain-reset-cc-acts') throw Error('fixture: keychain reset failed')
    return result
  }
  await expect(runApp(context)).rejects.toThrow('Maestro failed')
  const receipt = JSON.parse(await readFile(join(context.run, 'app-results.json'), 'utf8'))
  expect(receipt.results.map(result => [result.flow, result.ok])).toEqual([['cc-acts', false], ['push-open', false], ['terminal-sessions', true]])
  expect(receipt.results[0].error).toContain('keychain reset failed')
  expect(calls.map(call => call.label)).not.toContain('maestro-cc-acts')
  expect(calls.at(-1).label).toBe('simulator-shutdown')
})

// 2026-12-12 xgz 上跑完 app-status,那个账号的主目录里多出 ~/.maestro:JVM 的 user.home 不看 $HOME,
// 看的是 CFFIXED_USER_HOME(没有就取账号真实主目录)。只读探测也不许往别人的主目录写东西。
test('the read-only Maestro probe keeps the JVM home inside the lab tools, like the test run does', async () => {
  const source = await readFile(new URL('./macmini-ui-app.mjs', import.meta.url), 'utf8')
  expect(source).toContain("probe(join(tools, 'maestro/bin/maestro'), ['--version'], { HOME: join(tools, 'home'), CFFIXED_USER_HOME: join(tools, 'home'),")
  expect(source).toContain('const extraEnv = { HOME: home, CFFIXED_USER_HOME: home,')
})

test('a stale build receipt or unregistered flow fails before boot or installation', async () => {
  await writeFile(join(root, 'snapshot.json'), JSON.stringify({ commit: 'b'.repeat(40) }))
  await expect(runApp(context)).rejects.toThrow('does not match')
  expect(calls).toEqual([])
})

test('a snapshot with an unknown flow never boots a simulator', async () => {
  await writeFile(join(root, 'project/apps/app/.maestro/unregistered.yaml'), '')
  await expect(runApp(context)).rejects.toThrow('unregistered')
  expect(calls).toEqual([])
})

test.each(['account-welcome', 'account-empty'])('%s requires an account-enabled build before boot', async flow => {
  await writeFile(join(root, 'project/apps/app/.maestro', flow + '.yaml'), '')
  context.request.flow = flow
  await expect(runApp(context)).rejects.toThrow('appAccountEnabled')
  expect(calls).toEqual([])
})

test('an App snapshot is required and paths cannot escape the lab', async () => {
  await expect(runApp({ ...context, config: {} })).rejects.toThrow('APP_BLOCKED')
  await expect(runApp({ ...context, config: { appRoot: '/' } })).rejects.toThrow('outside lab')
  expect(calls).toEqual([])
})

test('a failed rebuild invalidates its previous receipt without starting a simulator', async () => {
  context.request = { command: 'app-build' }
  context.command = async () => { throw Error('build fixture failure') }
  await expect(runApp(context)).rejects.toThrow('build fixture failure')
  await expect(readFile(join(root, 'build-receipt.json'))).rejects.toMatchObject({ code: 'ENOENT' })
  expect(execFileSync).not.toHaveBeenCalled()
})

test('only the explicit preparation command permits public dependency downloads', async () => {
  context.request = { command: 'app-prepare' }
  await expect(runApp(context)).resolves.toMatchObject({ prepared: true })
  expect(calls.map(call => call.label)).toEqual(['app-js-dependencies', 'expo-prebuild-prepare', 'pods-prepare', 'swift-package-metadata'])
  expect(calls.every(call => call.options.offline === false)).toBe(true)
  expect(calls[0].args).toEqual(['install', '--frozen-lockfile', '--ignore-scripts'])
  expect(execFileSync).not.toHaveBeenCalled()
})

test('a changed native lock refuses compilation before running any build tool', async () => {
  context.request = { command: 'app-build' }
  await writeFile(join(root, 'project/apps/app/ios/Podfile.lock'), 'changed')
  await expect(runApp(context)).rejects.toThrow('preparation does not match')
  expect(calls).toEqual([])
})

test('a prepared build only compiles offline and never re-evaluates network-dependent podspecs', async () => {
  context.request = { command: 'app-build' }
  await writeFile(join(root, 'build/Build/Products/Release-iphonesimulator/Tendhearth.app/main.jsbundle'), 'fixture-js')
  await expect(runApp(context)).resolves.toMatchObject({ source: { commit: 'a'.repeat(40) } })
  expect(calls.map(call => call.label)).toEqual(['app-build'])
  expect(calls[0].options).not.toHaveProperty('offline', false)
  expect(calls[0].args).toContain('generic/platform=iOS Simulator')
  expect(calls[0].args).toContain('OTHER_SWIFT_FLAGS=$(inherited) -disable-sandbox')
  expect(execFileSync).not.toHaveBeenCalled()
})

test('preparation only patches the known dependency environment and records its exact content', async () => {
  context.request = { command: 'app-prepare' }
  await runApp(context)
  const script = await readFile(join(root, 'project/apps/app/node_modules/expo-modules-jsi/apple/scripts/build-xcframework.sh'), 'utf8')
  expect(script).toBe('local env_args=(PATH="${CC_UI_JSI_PATH:?}" HOME="$HOME" PODS_ROOT="$PODS_ROOT" RN_ROOT="$RN_ROOT" TMPDIR="${CC_UI_JSI_TMPDIR:?}" CFFIXED_USER_HOME="$HOME")\n-packageCachePath "$CC_UI_JSI_PACKAGE_CACHE" -derivedDataPath "$DERIVED_DATA_PATH"')
  const prepared = JSON.parse(await readFile(join(root, 'prepare-receipt.json'), 'utf8'))
  expect(prepared.jsiScriptHash).toBe(createHash('sha256').update(script).digest('hex'))
  expect(calls.at(-1).args[0]).toBe('-i')
  expect(calls.at(-1).args).toContain('DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer')
  expect(calls.at(-1).args).toContain(`__CF_USER_TEXT_ENCODING=0x${process.getuid().toString(16).toUpperCase()}:0:0`)
})

test('unknown JSI scripts and changed prepared scripts fail closed', async () => {
  const path = join(root, 'project/apps/app/node_modules/expo-modules-jsi/apple/scripts/build-xcframework.sh')
  await writeFile(path, 'unknown dependency script')
  context.request = { command: 'app-build' }
  await expect(runApp(context)).rejects.toThrow('JSI preparation changed')
  expect(calls).toEqual([])
  context.request = { command: 'app-prepare' }
  await expect(runApp(context)).rejects.toThrow('Unknown Expo JSI')
  expect(calls.some(call => call.label === 'swift-package-metadata')).toBe(false)
  await expect(readFile(join(root, 'prepare-receipt.json'))).rejects.toMatchObject({ code: 'ENOENT' })
})

test('an empty suite cannot return a false green result', async () => {
  await rm(join(root, 'project/apps/app/.maestro'), { recursive: true })
  await mkdir(join(root, 'project/apps/app/.maestro'))
  await expect(runApp(context)).rejects.toThrow('absent from the snapshot')
  expect(calls).toEqual([])
})

test('a missing successful build is reported as blocked before any simulator access', async () => {
  await rm(join(root, 'build-receipt.json'))
  await expect(runApp(context)).rejects.toThrow('APP_BLOCKED: no successful build')
  expect(calls).toEqual([])
  expect(execFileSync).not.toHaveBeenCalled()
})

test('interruption cleanup shuts down only the validated owned simulator', async () => {
  let cleanup
  await expect(runApp({ ...context, onStop: value => { cleanup = value } })).rejects.toThrow('Maestro failed')
  expect(typeof cleanup).toBe('function')
  execFileSync.mockClear()
  await cleanup()
  expect(execFileSync).toHaveBeenCalledWith('/usr/bin/xcrun', ['simctl', '--set', join(root, 'simulators'), 'shutdown', 'lab-udid'], expect.objectContaining({ timeout: 20000, stdio: 'ignore' }))
})

// Maestro 经 PATH 调 `xcrun`,我们垫一层把每条 simctl 请求圈进 lab 自己的设备集。这一层原来是 node 脚本(spawnSync):
// Maestro 结束它起的那个进程时只杀到垫层,真正的 simctl 变成孤儿 —— 2026-12-12 xgz 上每条流程留一个 `log stream`,
// homes 上有一个 `io recordVideo` 活了 13 天(录屏靠 SIGINT 收尾,信号根本没送到)。垫层必须 exec,自己不留进程。
test.skipIf(process.platform === 'win32')('the simctl wrapper replaces itself with the real command, so stopping it stops simctl', async () => {
  const { spawn } = await vi.importActual('node:child_process')
  const directory = await mkdtemp(join(tmpdir(), 'cc wrapper '))
  let child, real
  try {
    const record = join(directory, 'seen')
    const fake = join(directory, 'fake-xcrun')
    // 下面看到 .pid 就去读 .args,所以 .args 要先写好
    await writeFile(fake, `#!/bin/sh\nprintf '%s\\n' "$@" > '${record}.args'\necho "$$" > '${record}.pid'\nexec /bin/sleep 300\n`, { mode: 0o700 })
    const devices = join(directory, "it's a set")
    const wrapper = join(directory, 'xcrun')
    await writeFile(wrapper, simctlWrapper(devices, fake), { mode: 0o700 })
    child = spawn(wrapper, ['simctl', 'spawn', 'lab-udid', 'log', 'stream'], { stdio: 'ignore' })
    // macOS 第一次执行刚写出来的脚本要先过一遍系统检查,机器忙的时候不止两秒(verify 并行跑时就撞到过),所以等得宽一些。
    for (let i = 0; i < 1000 && !real; i++) {
      try { real = Number((await readFile(`${record}.pid`, 'utf8')).trim()) || undefined } catch {}
      if (!real) await new Promise(resolve => setTimeout(resolve, 20))
    }
    expect(real).toBe(child.pid)
    expect((await readFile(`${record}.args`, 'utf8')).trim().split('\n')).toEqual(['simctl', '--set', devices, 'spawn', 'lab-udid', 'log', 'stream'])
    const closed = new Promise(resolve => child.once('close', (code, signal) => resolve(signal)))
    child.kill('SIGINT')
    expect(await closed).toBe('SIGINT')
    expect(() => process.kill(real, 0)).toThrow()
  } finally {
    // 断言没过也不把假 simctl 留在跑测试的机器上。
    for (const pid of [child?.pid, real]) if (pid) try { process.kill(pid, 'SIGKILL') } catch {}
    await rm(directory, { recursive: true, force: true })
  }
}, 30000)

test.skipIf(process.platform === 'win32')('the simctl wrapper passes other xcrun requests through untouched', async () => {
  const { execFileSync: run } = await vi.importActual('node:child_process')
  const directory = await mkdtemp(join(tmpdir(), 'cc-wrapper-'))
  try {
    const fake = join(directory, 'fake-xcrun')
    await writeFile(fake, `#!/bin/sh\nprintf '%s|' "$@"\nexit 7\n`, { mode: 0o700 })
    const wrapper = join(directory, 'xcrun')
    await writeFile(wrapper, simctlWrapper(join(directory, 'set'), fake), { mode: 0o700 })
    let failure
    try { run(wrapper, ['xcodebuild', '-version'], { encoding: 'utf8' }) } catch (error) { failure = error }
    expect(failure.status).toBe(7)
    expect(failure.stdout).toBe('xcodebuild|-version|')
  } finally { await rm(directory, { recursive: true, force: true }) }
}, 30000)
