import { expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SOURCE_REPO_ROOT } from './repo-root'

// 子进程带上外层环境里的系统变量：Windows 上只留 PATH 和主目录时，命令行冷启动在满载的 CI 上超过 10 秒
// （2026-12-15 合并队列里红过一次，耗时正好等于当时的时限）。拿掉的只有两类：会指定状态目录的，
// 和让命令行以为自己在测试里跑的（src/lib/config.ts 的 UNDER_TEST_RUNNER 会改掉默认目录）。
function childEnv(extra: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (/^(VITEST|WECHAT_STATE_DIR$|WECHAT_CC_STATE_DIR$)/.test(k)) continue
    env[k] = v
  }
  return { ...env, NODE_ENV: 'production', ...extra }
}
const why = (r: { error?: Error; signal: NodeJS.Signals | null; stderr: string }) =>
  `${r.error?.message ?? ''} signal=${r.signal} ${r.stderr}`

it('旧目录退役后普通命令和定时 plugin sync 仍用原目录，只有 hook 跟着服务走', () => {
  const home = mkdtempSync(join(tmpdir(), 'cc-old-'))
  try {
    const old = join(home, '.claude', 'channels', 'wechat')
    const plist = join(home, 'service.plist')
    const hand = join(home, '手').replace(/^[A-Za-z]:/, '').replaceAll('\\', '/')
    writeFileSync(plist, `<key>WECHAT_STATE_DIR</key><string>${hand}</string>`)
    const plugin = join(home, 'bundled', 'sample')
    mkdirSync(plugin, { recursive: true })
    mkdirSync(old, { recursive: true })
    writeFileSync(join(old, 'brain-retired.json'), '已搬走')
    writeFileSync(join(plugin, 'wechat-cc.plugin.json'), JSON.stringify({
      name: 'sample', kind: 'mcp', displayName: '示例', spawn: { command: process.execPath },
      sync: { command: process.execPath, args: ['-e', 'console.log(process.argv[1])', '${dataDir}'] },
    }))
    const env = childEnv({ HOME: home, USERPROFILE: home,
      WECHAT_CC_SERVICE_PLIST: plist, WECHAT_CC_BUNDLED_PLUGINS_DIR: join(home, 'bundled') })
    const run = (...args: string[]) => {
      const r = spawnSync('bun', [join(SOURCE_REPO_ROOT, 'cli.ts'), ...args], { env, cwd: home, encoding: 'utf8', timeout: 60_000 })
      expect(r.status, why(r)).toBe(0)
      return r.stdout.trim()
    }
    expect(JSON.parse(run('setup-status', '--json')).stateDir).toBe(old)
    expect(run('plugin', 'sync', 'sample')).toBe(join(old, 'plugin-data', 'sample'))
    env.WECHAT_STATE_DIR = join(home, '另选')
    expect(JSON.parse(run('setup-status', '--json')).stateDir).toBe(env.WECHAT_STATE_DIR)
  } finally { rmSync(home, { recursive: true, force: true }) }
}, 200_000)

it('run --hand-only 缺配置时走启动失败退避，不会马上退出重启', () => {
  const home = mkdtempSync(join(tmpdir(), 'cc-refuse-'))
  try {
    const started = Date.now()
    const r = spawnSync('bun', [join(SOURCE_REPO_ROOT, 'cli.ts'), 'run', '--hand-only'], {
      env: childEnv({ HOME: home, USERPROFILE: home, WECHAT_STATE_DIR: home, WECHAT_CC_SERVICE_PLIST: join(home, 'service.plist'),
        WECHAT_DISABLE_LOG_FILE: '1' }),
      encoding: 'utf8', timeout: 70_000,
    })
    expect(r.status, why(r)).toBe(1)
    expect(r.stderr).toMatch(/--hand-only.*yi_brain/)
    expect(Date.now() - started).toBeGreaterThanOrEqual(9_000)
    expect(JSON.parse(readFileSync(join(home, 'boot-failures.json'), 'utf8')).count).toBe(1)
  } finally { rmSync(home, { recursive: true, force: true }) }
}, 90_000)
