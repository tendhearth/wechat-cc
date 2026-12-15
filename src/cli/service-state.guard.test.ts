import { expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SOURCE_REPO_ROOT } from './repo-root'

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
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: home, USERPROFILE: home, NODE_ENV: 'production',
      WECHAT_CC_SERVICE_PLIST: plist, WECHAT_CC_BUNDLED_PLUGINS_DIR: join(home, 'bundled') }
    const run = (...args: string[]) => {
      const r = spawnSync('bun', [join(SOURCE_REPO_ROOT, 'cli.ts'), ...args], { env, cwd: home, encoding: 'utf8', timeout: 10_000 })
      expect(r.status, r.stderr).toBe(0)
      return r.stdout.trim()
    }
    expect(JSON.parse(run('setup-status', '--json')).stateDir).toBe(old)
    expect(run('plugin', 'sync', 'sample')).toBe(join(old, 'plugin-data', 'sample'))
    env.WECHAT_STATE_DIR = join(home, '另选')
    expect(JSON.parse(run('setup-status', '--json')).stateDir).toBe(env.WECHAT_STATE_DIR)
  } finally { rmSync(home, { recursive: true, force: true }) }
})

it('run --hand-only 缺配置时走启动失败退避，不会马上退出重启', () => {
  const home = mkdtempSync(join(tmpdir(), 'cc-refuse-'))
  try {
    const started = Date.now()
    const r = spawnSync('bun', [join(SOURCE_REPO_ROOT, 'cli.ts'), 'run', '--hand-only'], {
      env: { HOME: home, USERPROFILE: home, WECHAT_STATE_DIR: home, WECHAT_CC_SERVICE_PLIST: join(home, 'service.plist'),
        PATH: process.env.PATH, WECHAT_DISABLE_LOG_FILE: '1' },
      encoding: 'utf8', timeout: 25_000,
    })
    expect(r.status, r.stderr).toBe(1)
    expect(r.stderr).toMatch(/--hand-only.*yi_brain/)
    expect(Date.now() - started).toBeGreaterThanOrEqual(9_000)
    expect(JSON.parse(readFileSync(join(home, 'boot-failures.json'), 'utf8')).count).toBe(1)
  } finally { rmSync(home, { recursive: true, force: true }) }
}, 30_000)
