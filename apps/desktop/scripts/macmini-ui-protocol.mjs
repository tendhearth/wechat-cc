// Pure boundaries for the dedicated, offline Mac mini UI executor.
import path, { posix } from 'node:path'

const QA_APPS = new Set(['com.tendhearth.cc-motion-qa-20261029', 'com.tendhearth.cc-native-control-20261030'])
const COMMANDS = new Set(['status', 'doctor', 'native-smoke', 'browser', 'unit', 'full', 'full-platform', 'capture', 'embedded', 'embedded-build', 'embedded-desk', 'embedded-desk-build', 'affected', 'app-status', 'app-prepare', 'app-build', 'app-maestro'])
const LONG_COMMANDS = new Set(['browser', 'unit', 'app-prepare', 'app-build', 'app-maestro'])
export const isLongJob = command => LONG_COMMANDS.has(command) || /^embedded.*-build$/.test(command)
export const validJobId = id => typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id)
export const LANES = Object.freeze([...COMMANDS])
// 会在屏幕上开出真实窗口的道(QA 的 Tauri 窗口、Appium 控制的原生窗口),以及只为它们存在的构建和自检。
// 新加的道默认算「不开窗口」会被 macmini-ui-protocol.test.mjs 的分类测试拦下:先在这里归好类。
const WINDOW_COMMANDS = new Set(['doctor', 'native-smoke', 'capture', 'embedded', 'embedded-build', 'embedded-desk', 'embedded-desk-build'])
export const opensWindow = command => WINDOW_COMMANDS.has(command)
export const usesDeskSnapshot = command => command === 'embedded-desk' || command === 'embedded-desk-build'
export const usesBrowserSourceSnapshot = command => command === 'browser' || usesDeskSnapshot(command)

// 登记在册的测试机(主人 2026-12-12 定)。homes-mac-mini 是大脑,跑着微信中枢,只当 SSH 跳板,不在这张表里。
// windows:这台机器上能不能开真实窗口。xgz 那台有人天天在用,而且任务多半没人看着:
// 不能弹窗、不能抢焦点、不能等人点,所以只跑不开窗口的道。homebot 是没人用的专用账号,开窗口的道归它。
const MINIS = Object.freeze({
  xgz: { computerName: 'xgz’s Mac Mini', homeDir: '/Users/xgz', labHome: '/Users/xgz/ci/cc-ui-lab',
    root: '/Users/xgz/ci/cc-ui-lab/base-20261212', host: 'xgz-mac-mini', sharedLock: '/Users/xgz/ci/lock',
    bun: '/Users/xgz/ci/cc-ui-lab/base-20261212/toolchain/bin/bun',
    cargo: '/Users/xgz/ci/cc-ui-lab/rust/toolchains/stable-aarch64-apple-darwin/bin/cargo',
    rustc: '/Users/xgz/ci/cc-ui-lab/rust/toolchains/stable-aarch64-apple-darwin/bin/rustc',
    bunCache: '/Users/xgz/ci/cc-ui-lab/bun-cache', windows: false, simulators: true },
  homebot: { computerName: 'Homebot’s Mac mini', homeDir: '/Users/homebot', labHome: '/Users/homebot/ci/cc-ui-lab',
    root: '/Users/homebot/ci/cc-ui-lab/cc-pet-feel-20261101', host: 'homebot-mac-mini', sharedLock: '/Users/homebot/ci/lock',
    bun: '/Users/homebot/ci/cc-ui-lab/cc-pet-feel-20261101/toolchain/bin/bun',
    cargo: '/Users/homebot/.rustup/toolchains/stable-aarch64-apple-darwin/bin/cargo',
    rustc: '/Users/homebot/.rustup/toolchains/stable-aarch64-apple-darwin/bin/rustc',
    bunCache: '/Users/homebot/ci/cc-ui-lab/bun-cache', windows: true, simulators: false },
})

// simulators:能不能跑 iOS 模拟器。homebot 的 lab 在外置盘上,macOS 不让模拟器服务写外置盘
// (2026-12-28 实测:App 编得出来,simctl create 报 Operation not permitted)。准备和构建只为它服务,一起拒,免得白排几小时队。
const SIMULATOR_COMMANDS = new Set(['app-prepare', 'app-build', 'app-maestro'])

// 没点名机器时去哪台:不开窗口的去默认测试机,开窗口的去没人用的那台。
export const defaultTarget = command => opensWindow(command) ? 'homebot' : 'xgz'

// 两头都查:本机发请求前、测试机收到请求后。被拒时什么都还没排队、没拿锁、没建目录。
export function assertLaneAllowed(mini, command) {
  if (opensWindow(command) && !mini.windows) {
    throw Error(`WINDOW_BLOCKED: ${command} opens a real window; ${mini.computerName} is in daily use and runs headless lanes only. Use homebot for this lane.`)
  }
  if (SIMULATOR_COMMANDS.has(command) && !mini.simulators) {
    throw Error(`SIMULATOR_BLOCKED: ${command} needs the iOS simulator; macOS refuses it on ${mini.computerName}, whose lab is on an external volume. Use xgz for this lane.`)
  }
}

export function miniConfiguration({ computerName, homeDir, platformName }) {
  const mini = platformName === 'darwin' && Object.values(MINIS).find(value => value.computerName === computerName && value.homeDir === homeDir)
  if (!mini) throw Error('UI execution requires a configured Mac mini; no local desktop fallback is allowed')
  return { ...mini }
}

export function assertMiniIdentity(identity) { miniConfiguration(identity) }

export function assertLoopbackEndpoint(value) {
  return loopbackEndpoint(value, 4723)
}

function loopbackEndpoint(value, port) {
  let url
  try { url = new URL(value) } catch { throw Error('UI API must use the dedicated loopback endpoint') }
  if (url.origin !== `http://127.0.0.1:${port}` || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw Error('UI API must use the dedicated loopback endpoint')
  }
  return url.origin
}

export function assertEmbeddedEndpoint(value) {
  return loopbackEndpoint(value, 4199)
}

function labPath(value) {
  const mini = typeof value === 'string' && Object.values(MINIS).find(mini => mini.windows && value.startsWith(mini.labHome + '/'))
  if (!mini || value.includes('\0') || posix.normalize(value) !== value) {
    throw Error('QA paths must remain inside the dedicated UI lab')
  }
  return mini.labHome
}

export function createOfflineSession({ bundleId, appPath, stateRoot }) {
  if (!QA_APPS.has(bundleId)) throw Error('Only isolated QA applications may be controlled')
  if (labPath(appPath) !== labPath(stateRoot)) throw Error('QA app and state must use the same Mini lab')
  if (!appPath.endsWith('.app')) throw Error('QA application path must name an app bundle')
  return { capabilities: { alwaysMatch: {
    platformName: 'mac', 'appium:automationName': 'mac2', 'appium:bundleId': bundleId, 'appium:appPath': appPath,
    'appium:environment': {
      WECHAT_STATE_DIR: posix.join(stateRoot, 'daemon'),
      WECHAT_CC_WORKBENCH_STATE_DIR: posix.join(stateRoot, 'workbench'), WECHAT_CC_NO_BUNDLE_MIGRATE: '1',
    },
    'appium:systemHost': '127.0.0.1', 'appium:systemPort': 10100, 'appium:noReset': false,
    'appium:showServerLogs': true, 'appium:serverStartupTimeout': 120000, 'appium:newCommandTimeout': 180,
  } } }
}

export const browserHarness = [
  ['design-unify-shots.spec.ts','apps/desktop/playwright/design-unify-shots.spec.ts'],
  ['cc-alive-shots.spec.ts','apps/desktop/playwright/cc-alive-shots.spec.ts'],
  ['task-detail-minimal.spec.ts','apps/desktop/playwright/task-detail-minimal.spec.ts'],
  ['playwright.config.ts','apps/desktop/playwright.config.ts'],
  ['roster-fixture.ts','apps/desktop/playwright/roster-fixture.ts'],
]

export const APP_FLOWS = Object.freeze(['roster-direct', 'butler-checkup', 'cc-motion', 'agent-avatars', 'approve', 'chat', 'chat-extras', 'connections', 'compose', 'worktree', 'quota-handoff', 'demo-walkthrough', 'pair-invalid', 'pair-link', 'terminal-sessions', 'push-open', 'cc-acts', 'continue-session', 'design-shots', 'codex-connection', 'design-b3-shots', 'reply-speaker', 'chat-waiting', 'notebook', 'account-login', 'account-empty', 'account-relogin', 'account-delete', 'account-join-waiting', 'account-welcome', 'phone-join-approval', 'computers-switch', 'computers-push', 'computers-revoke', 'computers-migrate'])

export function appFlow(value = 'all') {
  if (value !== 'all' && !APP_FLOWS.includes(value)) throw Error('Unsupported App flow')
  return value
}

export function validateRequest(request) {
  if (!request || typeof request !== 'object' || !COMMANDS.has(request.command)) throw Error('Unsupported UI lab command')
  const keys = Object.keys(request)
  if (keys.some(key => key !== 'command' && !(request.command === 'app-maestro' && key === 'flow'))) throw Error('Unexpected UI lab request fields')
  if (request.command === 'app-maestro') appFlow(request.flow)
  return request
}

export const BOOTSTRAP_MISSING_EXIT = 69

export function sshInvocation(command, target = defaultTarget(command), sshConfig, flow, gateEnv = {}, bootstrapMode) {
  if (!COMMANDS.has(command)) throw Error('Unsupported UI lab command')
  if (!Object.hasOwn(MINIS, target)) throw Error('Unsupported UI lab target')
  assertLaneAllowed(MINIS[target], command)
  if (sshConfig !== undefined && (typeof sshConfig !== 'string' || !posix.isAbsolute(sshConfig) || sshConfig.includes('\0'))) throw Error('SSH config must be an absolute local path')
  if (usesDeskSnapshot(command) && gateEnv.CC_UI_EXPECTED_SOURCE === undefined) throw Error('Desktop WebKit acceptance requires CC_UI_EXPECTED_SOURCE')
  const settings = bootstrapMode === 'job' ? ['CC_UI_JOB_TRANSPORT=1'] : []
  if (gateEnv.CC_UI_BROWSER_SUITE !== undefined) {
    if (gateEnv.CC_UI_BROWSER_SUITE !== 'mini-ui-acceptance') throw Error('Invalid browser suite')
    settings.push('CC_UI_BROWSER_SUITE=mini-ui-acceptance')
  }
  if (gateEnv.CC_UI_EXPECTED_SOURCE !== undefined) {
    assertExpectedSource(gateEnv.CC_UI_EXPECTED_SOURCE, gateEnv.CC_UI_EXPECTED_SOURCE)
    settings.push(`CC_UI_EXPECTED_SOURCE=${gateEnv.CC_UI_EXPECTED_SOURCE}`)
  }
  for (const key of ['CC_UI_LOCK_WAIT_MS', 'CC_UI_LOAD_WAIT_MS', 'CC_UI_JOB_TIMEOUT_MS']) {
    if (gateEnv[key] === undefined) continue
    const value = Number(gateEnv[key])
    if (!Number.isSafeInteger(value) || value <= 0) throw Error('Invalid machine gate limit')
    settings.push(`${key}=${value}`)
  }
  const mini = MINIS[target]
  const entry = bootstrapMode ? 'macmini-lab-bootstrap.mjs'
    : command.startsWith('app-') ? 'app-run.mjs' : command === 'browser' ? 'browser-run.mjs' : 'run.mjs'
  const entryPath = `${mini.labHome}/${entry}`
  const checkBootstrap = bootstrapMode === 'run' || bootstrapMode === 'job'
    ? `if [ ! -f '${entryPath}' ]; then printf '%s\\n' '这台 mini 还没装 lab 启动器，先跑 \`node apps/desktop/scripts/macmini-ui.mjs lab-install ${target}\`' >&2; exit ${BOOTSTRAP_MISSING_EXIT}; fi; `
    : ''
  return { file: 'ssh', args: [...(sshConfig ? ['-F', sshConfig] : []), '-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=6',
    '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3', '-o', 'ForwardAgent=no', '-o', 'ForwardX11=no', '-o', 'PermitLocalCommand=no', '-o', 'ClearAllForwardings=yes',
    mini.host, `${checkBootstrap}env ${settings.length ? settings.join(' ') + ' ' : ''}PATH=/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin /opt/homebrew/bin/node ${entryPath}`],
  input: JSON.stringify(validateRequest({ command, ...(flow !== undefined ? { flow } : {}) })) + '\n' }
}

export function assertExpectedSource(expected, actual) {
  if (expected === undefined) return
  if (typeof expected !== 'string' || !/^[a-f0-9]{40}$/.test(expected)) throw Error('Invalid expected UI source')
  if (expected !== actual) throw Error('UI snapshot does not match requested source; retry the lab entry')
}

// Strict descendants only. Callers must realpath filesystem paths first so
// symlinks cannot disguise an escape. Inject the path flavour for portable tests.
export function isInsideLab(labRoot, candidate, paths = path) {
  const relative = paths.relative(paths.resolve(labRoot), paths.resolve(candidate))
  return relative !== '' && relative !== '..' &&
    !relative.startsWith('..' + paths.sep) && !paths.isAbsolute(relative)
}

// Which source may be snapshotted to the mini. It used to be a hand-kept list of
// branch names that every acceptance run had to edit. What the list stood for —
// "only code others can see" — is now checked directly: the ref is a plain name
// and the commit is already on a pushed origin/* branch.
const SNAPSHOT_REF = /^(?![-/.])(?!.*\.\.)(?!.*\/\/)[A-Za-z0-9._/-]{1,120}$/
export const snapshotRefName = ref => typeof ref === 'string' && SNAPSHOT_REF.test(ref) && !ref.endsWith('.lock')
export function assertPushedSource(git, sha) {
  const remote = git('branch', '-r', '--contains', sha).toString().split('\n').map(line => line.trim()).filter(line => line.startsWith('origin/'))
  if (!remote.length) throw Error(`Commit ${sha.slice(0, 9)} is not on any pushed origin/* branch; push it (and git fetch) before sending it to the mini`)
  return remote
}
