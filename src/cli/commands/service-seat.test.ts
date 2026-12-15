import { runCommand } from 'citty'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { rmSync, writeFileSync } from 'node:fs'
import { platform } from 'node:os'
import { join } from 'node:path'
import { useTempStateDir } from '../../test-support/state-dir'

vi.mock('node:os', async importOriginal => ({
  ...await importOriginal<typeof import('node:os')>(),
  platform: vi.fn(), homedir: () => process.env.WECHAT_STATE_DIR!,
}))
vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  spawnSync: () => ({ status: 1, stdout: '', stderr: '' }),
}))

const root = useTempStateDir('cc-seat-')
const plist = join(root, 'service.plist')
const { serviceCmd } = await import('./service')
const { doctorCmd } = await import('./doctor')
let lines: string[]
beforeEach(() => {
  vi.stubEnv('HOME', root)
  vi.stubEnv('USERPROFILE', root)
  vi.stubEnv('PATH', root)
  vi.stubEnv('WECHAT_CC_SERVICE_PLIST', plist)
  vi.stubEnv('WECHAT_CC_DRY_RUN', '1')
  vi.mocked(platform).mockReturnValue('darwin')
  lines = []
  vi.spyOn(console, 'log').mockImplementation(line => lines.push(line))
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  rmSync(plist, { force: true })
  rmSync(join(root, 'agent-config.json'), { force: true })
})

const directory = '<key>WECHAT_STATE_DIR</key><string>/tmp/A &amp; B</string>'
const flag = '<string>--hand-only</string>'
function installed(dir: boolean, hand: boolean) {
  writeFileSync(plist, `<dict><key>ProgramArguments</key><array><string>run</string>${hand ? flag : ''}</array>
    <key>EnvironmentVariables</key><dict>${dir ? directory : ''}</dict></dict>`)
}
async function plan(...flags: string[]): Promise<string> {
  await runCommand(serviceCmd, { rawArgs: ['install', '--json', ...flags] })
  return JSON.parse(lines[0]!).plan.fileContent
}

it('安装时把手的目录、两份日志和最后一个启动参数写进服务定义', async () => {
  const xml = await plan('--state-dir', '/tmp/A & B', '--hand-only', '--unattended', 'false')
  expect(xml).toContain(directory)
  expect(xml).toContain('/tmp/A &amp; B/launchd.out.log')
  expect(xml).toContain('/tmp/A &amp; B/launchd.err.log')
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
  await expect(plan(...args)).rejects.toThrow(error)
})

it.each([[true, false], [false, true], [true, true]])('重装保留已有设置，目录 %s，只当手 %s', async (dir, hand) => {
  installed(dir, hand)
  const xml = await plan()
  expect(xml.includes(directory)).toBe(dir)
  expect(xml.includes(flag)).toBe(hand)
})
it('桌面「安装并启动」带无人值守和自动启动时仍保留两项', async () => {
  installed(true, true)
  const xml = await plan('--unattended', 'true', '--auto-start', 'true')
  expect(xml).toContain(directory)
  expect(xml).toContain('/tmp/A &amp; B/launchd.err.log')
  expect(xml).toMatch(/<string>--dangerously<\/string>\s*<string>--hand-only<\/string>/)
})
it('目录名末尾有空格时，后台去掉环境变量两端空白也能读到同一目录', async () => {
  const xml = await plan('--state-dir', '/tmp/手 ', '--hand-only')
  expect(xml).toContain('<key>WECHAT_STATE_DIR</key><string>/tmp/手 /</string>')
  expect(xml).toContain('/tmp/手 /launchd.out.log')
})
it('明确指定新目录才替换原目录', async () => {
  installed(true, true)
  const xml = await plan('--state-dir', '/tmp/新', '--hand-only')
  expect(xml).not.toContain(directory)
  expect(xml).toContain('<key>WECHAT_STATE_DIR</key><string>/tmp/新</string>')
})

it.each(['doctor', 'service status'])('%s 只在目录不同的文字输出里提示怎样指定目录', async cmd => {
  const run = async (...flags: string[]) => {
    lines.length = 0
    if (cmd === 'doctor') await runCommand(doctorCmd, { rawArgs: flags })
    else await runCommand(serviceCmd, { rawArgs: ['status', ...flags] })
    return lines.join('\n')
  }
  installed(true, true)
  expect(await run()).toContain("这台的后台用的是 /tmp/A & B(服务定义里写的)。要对它用命令行,前面加 WECHAT_STATE_DIR='/tmp/A & B'。")
  expect(JSON.parse(await run('--json'))).toBeTruthy()
  writeFileSync(plist, `<key>WECHAT_STATE_DIR</key><string>${root}</string>`)
  expect(await run()).not.toContain('服务定义里写的')
})

it('doctor 的 JSON 能认出手，不带出连接地址和密钥', async () => {
  const brain = { handId: 'seat', authToken: 'x'.repeat(32), relay: { hubDaemonId: 'id', relayUrl: '中继' } }
  const report = async (yi_brain: unknown) => {
    writeFileSync(join(root, 'agent-config.json'), JSON.stringify({ yi_brain }))
    lines.length = 0
    await runCommand(doctorCmd, { rawArgs: ['--json'] })
    expect(lines[0]).not.toContain(brain.authToken)
    return JSON.parse(lines[0]!)
  }
  expect((await report(brain)).hand).toEqual({ brain: 'id' })
  expect((await report({ ...brain, relay: undefined, url: '直连' })).hand).toEqual({})
  expect((await report({})).hand).toBeUndefined()
})
