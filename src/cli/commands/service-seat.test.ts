import { runCommand } from 'citty'
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { platform, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

vi.mock('node:os', async importOriginal => ({
  ...await importOriginal<typeof import('node:os')>(),
  platform: vi.fn(), homedir: () => process.env.HOME!,
}))
const launchctl = vi.hoisted(() => vi.fn((_args: string[]) => 0))
vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  spawnSync: (cmd: string, args: string[]) => ({ status: cmd === 'launchctl' ? launchctl(args) : 1, stdout: '', stderr: '' }),
}))

// 模拟 macOS 的绝对路径要去掉盘符。Windows 下建在当前盘，免得读写跑到另一个盘上。
const home = mkdtempSync(join(process.platform === 'win32' ? process.cwd() : tmpdir(), 'cc-seat-'))
const root = join(home, '.claude', 'channels', 'wechat')
const plist = join(home, 'Library', 'LaunchAgents', 'com.wechat-cc.daemon.plist')
const base = home.replace(/^[A-Za-z]:/, '').replaceAll('\\', '/')
const seat = `${base}/A & B`
const brain = { handId: 'seat', authToken: 'x'.repeat(32), relay: { hubDaemonId: 'id', relayUrl: '中继' } }
function config(dir: string, data: unknown) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'agent-config.json'), JSON.stringify(data))
}
const { buildServicePlan, installService, reloadService, startService } = await import('../service-manager')
let lines: string[]
beforeEach(() => {
  // STATE_DIR 在加载命令时读一次。
  vi.resetModules()
  launchctl.mockReset()
  vi.stubEnv('HOME', home)
  vi.stubEnv('USERPROFILE', home)
  vi.stubEnv('PATH', home)
  vi.stubEnv('WECHAT_STATE_DIR', root)
  vi.stubEnv('WECHAT_CC_SERVICE_PLIST', plist)
  vi.stubEnv('WECHAT_CC_DRY_RUN', '1')
  vi.mocked(platform).mockReturnValue('darwin')
  mkdirSync(dirname(plist), { recursive: true })
  config(root, { dangerouslySkipPermissions: true })
  config(seat, { yi_brain: brain, dangerouslySkipPermissions: false })
  lines = []
  vi.spyOn(console, 'log').mockImplementation(line => lines.push(line))
  vi.spyOn(console, 'error').mockImplementation(line => lines.push(line))
})
afterEach(() => {
  process.exitCode = undefined
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  rmSync(plist, { force: true })
  rmSync(seat, { recursive: true, force: true })
})
afterAll(() => rmSync(home, { recursive: true, force: true }))

async function service(...rawArgs: string[]) {
  await runCommand((await import('./service')).serviceCmd, { rawArgs })
}

it('安装进度先启用服务，再加载定义', () => {
  const service = buildServicePlan({ cwd: root })
  const progress: unknown[] = []
  installService(service, { onProgress: event => progress.push(event) })
  expect(progress.slice(1, 3)).toEqual([
    { step: 2, total: 4, label: 'launchctl enable' },
    { step: 3, total: 4, label: 'launchctl bootstrap' },
  ])
})

it.each(['reload', 'start'])('%s 遇到停用的服务，先启用再加载', action => {
  const service = buildServicePlan({ cwd: root })
  launchctl.mockReturnValueOnce(113)
  if (action === 'reload') reloadService(service)
  else startService(service)
  expect(launchctl.mock.calls.map(([args]) => args[0])).toEqual([
    action === 'reload' ? 'bootout' : 'kickstart', 'enable', 'bootstrap', 'kickstart',
  ])
})

const directory = `<key>WECHAT_STATE_DIR</key><string>${base}/A &amp; B</string>`
const flag = '<string>--hand-only</string>'
function installed(dir: boolean, hand: boolean) {
  writeFileSync(plist, `<dict><key>ProgramArguments</key><array><string>run</string>${hand ? flag : ''}</array>
    <key>EnvironmentVariables</key><dict>${dir ? directory : ''}</dict></dict>`)
}
async function plan(dir: string, ...flags: string[]): Promise<string> {
  vi.stubEnv('WECHAT_STATE_DIR', dir)
  await service('install', '--json', ...flags)
  return JSON.parse(lines[0]!).plan.fileContent
}

async function refused(...args: string[]): Promise<string> {
  // 关掉 dry-run。两份配置和 plist 都要原样保留。
  vi.stubEnv('WECHAT_CC_DRY_RUN', '0')
  const snapshot = () => [plist, join(root, 'agent-config.json'), join(seat, 'agent-config.json')].map(p => readFileSync(p, 'utf8'))
  const before = snapshot()
  await service(...args)
  expect(launchctl).not.toHaveBeenCalled()
  expect(snapshot()).toEqual(before)
  expect(process.exitCode).toBe(1)
  expect(lines).toHaveLength(1)
  if (!args.includes('--json')) return lines[0]!
  const result = JSON.parse(lines[0]!)
  expect(result).toEqual({ ok: false, error: expect.any(String) })
  return result.error
}

it('显式指定手的目录却漏了环境变量，不改默认目录的权限', async () => {
  installed(false, false)
  const error = await refused('install', '--state-dir', seat, '--hand-only', '--unattended', 'false')
  expect(error).toContain(`前面加 WECHAT_STATE_DIR='${seat}'`)
})

it.each([['install'], ['repair'], ['repair', '--unattended', 'false']])('%s 沿用手的目录，拒绝拿默认目录的配置动手', async (...args) => {
  installed(true, true)
  expect(await refused(...args, '--json')).toContain(`前面加 WECHAT_STATE_DIR='${seat}'`)
})

it('目录一致时修复沿用旧定义，不要求手能启动', async () => {
  installed(true, true)
  config(seat, {})
  vi.stubEnv('WECHAT_STATE_DIR', seat)
  await service('repair', '--json')
  expect(JSON.parse(lines[0]!)).toMatchObject({ ok: true, action: 'repair' })
})

it('服务没另选目录时照旧：命令行用别的目录也能空跑安装（桌面的测试替身靠它）', async () => {
  installed(false, false)
  vi.stubEnv('WECHAT_STATE_DIR', seat)
  await service('install', '--json')
  // 不看 process.exitCode：前面被拒绝的用例留下的 1 在 bun 里清不掉。
  expect(JSON.parse(lines[0]!)).not.toHaveProperty('error')
  const plan = JSON.parse(lines[0]!).plan
  expect(plan.fileContent).not.toContain('WECHAT_STATE_DIR')
  expect(plan.fileContent).not.toContain('--hand-only')
})

it.each(['yi_brain', '微信账号', 'yi_hands', '延续包', '退役'])('只当手时，在卸载和改配置前检查%s', async reason => {
  vi.stubEnv('WECHAT_STATE_DIR', seat)
  const inherit = reason === '微信账号'
  installed(inherit, inherit)
  if (reason === 'yi_brain') config(seat, {})
  if (reason === 'yi_hands') config(seat, { yi_brain: brain, yi_hands: [] })
  if (reason === '微信账号') {
    const bot = join(seat, 'accounts', 'bot')
    mkdirSync(bot, { recursive: true })
    writeFileSync(join(bot, 'account.json'), JSON.stringify({ botId: 'bot', userId: 'id', baseUrl: '' }))
    writeFileSync(join(bot, 'token'), '测试')
  }
  if (reason === '延续包') writeFileSync(join(seat, 'continuity-pending-restore.wcc-bundle'), '待恢复')
  if (reason === '退役') writeFileSync(join(seat, 'brain-retired.json'), '已搬走')
  const flags = inherit ? [] : ['--state-dir', seat, '--hand-only']
  expect(await refused('install', '--json', '--unattended', 'true', ...flags)).toContain(reason)
})

it('同一目录多了斜杠和点也能安装，只改手的配置', async () => {
  installed(false, false)
  vi.stubEnv('WECHAT_CC_DRY_RUN', '0')
  config(seat, { yi_brain: brain, dangerouslySkipPermissions: true })
  const xml = await plan(`${seat}/./`, '--state-dir', seat, '--hand-only', '--unattended', 'false')
  expect(launchctl.mock.calls.map(([args]) => args[0])).toEqual(['bootout', 'enable', 'bootstrap', 'kickstart'])
  expect(readFileSync(plist, 'utf8')).toBe(xml)
  expect(xml).toContain(flag)
  expect(xml).not.toContain('--dangerously')
  expect(JSON.parse(readFileSync(join(seat, 'agent-config.json'), 'utf8'))).toMatchObject({ yi_brain: brain, dangerouslySkipPermissions: false })
  expect(JSON.parse(readFileSync(join(root, 'agent-config.json'), 'utf8'))).toEqual({ dangerouslySkipPermissions: true })
})

it('安装时把手的目录、两份日志和最后一个启动参数写进服务定义', async () => {
  const xml = await plan(seat, '--state-dir', seat, '--hand-only', '--unattended', 'false')
  expect(xml).toContain(directory)
  expect(xml).toContain(`${base}/A &amp; B/launchd.out.log`)
  expect(xml).toContain(`${base}/A &amp; B/launchd.err.log`)
  expect(xml).toMatch(/<string>run<\/string>\s*<string>--hand-only<\/string>\s*<\/array>/)
})

it.each([
  ['darwin', ['--state-dir', '/tmp/手'], /--hand-only/],
  ['darwin', ['--state-dir', '相对', '--hand-only'], /绝对路径/],
  ['linux', ['--state-dir', '/tmp/手', '--hand-only'], /暂不支持.*macOS/],
  ['win32', ['--state-dir', '/tmp/手', '--hand-only'], /暂不支持.*macOS/],
] as const)('拒绝在 %s 上这样安装 %j', async (pf, args, error) => {
  vi.mocked(platform).mockReturnValue(pf)
  installed(true, true)
  await expect(plan(root, ...args)).rejects.toThrow(error)
})

it.each([[true, false], [false, true], [true, true], [false, false]])('重装保留已有设置，目录 %s，只当手 %s', async (dir, hand) => {
  installed(dir, hand)
  if (!dir && hand) config(root, { yi_brain: brain })
  const xml = await plan(dir ? seat : root)
  expect(xml.includes(directory)).toBe(dir)
  expect(xml.includes(flag)).toBe(hand)
})
it('桌面「安装并启动」带无人值守和自动启动时仍保留两项', async () => {
  installed(true, true)
  const xml = await plan(seat, '--unattended', 'true', '--auto-start', 'true')
  expect(xml).toContain(directory)
  expect(xml).toContain(`${base}/A &amp; B/launchd.err.log`)
  expect(xml).toMatch(/<string>--dangerously<\/string>\s*<string>--hand-only<\/string>/)
})
it('目录名末尾有空格时，后台去掉环境变量两端空白也能读到同一目录', async ({ onTestFinished }) => {
  const dir = `${base}/手 `
  // Windows 不能建末尾带空格的目录。只把这份配置的读取转到已有目录。
  vi.doMock('node:fs', async importOriginal => ({
    ...await importOriginal<typeof import('node:fs')>(),
    readFileSync: (file: string, encoding: BufferEncoding) =>
      readFileSync(file === join(dir, 'agent-config.json') ? join(seat, 'agent-config.json') : file, encoding),
  }))
  onTestFinished(() => { vi.doUnmock('node:fs') })
  const xml = await plan(dir, '--state-dir', dir, '--hand-only')
  expect(xml).toContain(`<key>WECHAT_STATE_DIR</key><string>${dir}/</string>`)
  expect(xml).toContain(`${dir}/launchd.out.log`)
})
it('明确指定新目录才替换原目录', async () => {
  installed(true, true)
  const dir = `${base}/新`
  config(dir, { yi_brain: brain })
  const xml = await plan(dir, '--state-dir', dir, '--hand-only')
  expect(xml).not.toContain(directory)
  expect(xml).toContain(`<key>WECHAT_STATE_DIR</key><string>${dir}</string>`)
})

it.each(['doctor', 'service status'])('%s 只在目录不同的文字输出里提示怎样指定目录', async cmd => {
  const run = async (...flags: string[]) => {
    lines.length = 0
    if (cmd === 'doctor') await runCommand((await import('./doctor')).doctorCmd, { rawArgs: flags })
    else await service('status', ...flags)
    return lines.join('\n')
  }
  installed(true, true)
  expect(await run()).toContain(`这台的后台用的是 ${seat}(服务定义里写的)。要对它用命令行,前面加 WECHAT_STATE_DIR='${seat}'。`)
  expect(JSON.parse(await run('--json'))).toBeTruthy()
  writeFileSync(plist, `<key>WECHAT_STATE_DIR</key><string>${root}</string>`)
  expect(await run()).not.toContain('服务定义里写的')
})

it('doctor 的 JSON 能认出手，不带出连接地址和密钥', async () => {
  const { doctorCmd } = await import('./doctor')
  const report = async (yi_brain: unknown, a2a_agents?: unknown[]) => {
    writeFileSync(join(root, 'agent-config.json'), JSON.stringify({ yi_brain, a2a_agents }))
    lines.length = 0
    await runCommand(doctorCmd, { rawArgs: ['--json'] })
    expect(lines[0]).not.toContain(brain.authToken)
    return JSON.parse(lines[0]!)
  }
  expect((await report(brain)).hand).toEqual({ brain: 'id' })
  expect((await report({ ...brain, relay: undefined, url: '直连' })).hand).toEqual({})
  expect((await report({})).hand).toBeUndefined()
  const peer = { id: 'peer', name: '电脑', url: 'http://127.0.0.1/a2a', capabilities: [], inbound_api_key: brain.authToken, outbound_api_key: 'v'.repeat(16) }
  expect((await report(undefined, [{ ...peer, may_exec: true }])).hand).toEqual({})
  expect((await report(undefined, [{ ...peer, outbound_api_key: 'unused' }])).hand).toEqual({})
  expect((await report(undefined, [peer])).hand).toBeUndefined()
  expect((await report(undefined, [{ ...peer, capabilities: ['exec'] }])).hand).toBeUndefined()
})
