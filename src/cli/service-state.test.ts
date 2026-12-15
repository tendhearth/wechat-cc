import { expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import samples from '../test-support/fixtures/service-plist.json'
import { SOURCE_REPO_ROOT } from './repo-root'
import { plistStateDir } from './service-state'

it.each(samples)('从服务定义读目录，%s', (_, xml, dir) => {
  expect(plistStateDir(xml!)).toBe(dir ?? undefined)
})

it('会话开始和平常的事件都按环境、服务、默认目录的顺序找后台', () => {
  const home = mkdtempSync(join(tmpdir(), 'cc-hook-'))
  try {
    const plist = join(home, 'service.plist')
    const preload = join(home, 'offline.ts')
    // 真走命令行和两条 hook 路径，在发请求的地方停下，回显读到的测试令牌。
    writeFileSync(preload, `globalThis.fetch = async (_, opts) => {
      console.log(opts.headers.authorization)
      return Response.json({})
    }`)
    const env: NodeJS.ProcessEnv = { HOME: home, USERPROFILE: home, PATH: process.env.PATH,
      WECHAT_CC_SERVICE_PLIST: plist, WECHAT_DISABLE_LOG_FILE: '1', NODE_ENV: 'production' }
    const run = (source: string, event: string) => {
      const r = spawnSync('bun', ['--preload', preload, join(SOURCE_REPO_ROOT, 'cli.ts'), 'hook', source], {
        env, cwd: home, encoding: 'utf8', timeout: 5000, input: JSON.stringify({ hook_event_name: event, session_id: 's', cwd: home }),
      })
      expect(r.status, r.stderr).toBe(0)
      return r.stdout.trim()
    }
    function backend(dir: string, token: string) {
      mkdirSync(dir, { recursive: true })
      const tokenFilePath = join(dir, 'token')
      writeFileSync(tokenFilePath, token)
      writeFileSync(join(dir, 'internal-api-info.json'), JSON.stringify({ baseUrl: '离线', tokenFilePath }))
    }
    backend(join(home, '.claude', 'channels', 'wechat'), 'default')
    backend(join(home, '手'), 'service')
    backend(join(home, '另选'), 'env')
    expect(run('claude', 'SessionStart')).toBe('Bearer default')
    // plist 里是 macOS 绝对路径。Windows 上子进程也在临时目录所在的盘。
    const hand = join(home, '手').replace(/^[A-Za-z]:/, '').replaceAll('\\', '/')
    writeFileSync(plist, `<key>WECHAT_STATE_DIR</key><string>${hand}</string>`)
    expect(run('claude', 'SessionStart')).toBe('Bearer service')
    expect(run('codex', 'SessionEnd')).toBe('Bearer service')
    env.WECHAT_STATE_DIR = join(home, '另选')
    expect(run('codex', 'SessionStart')).toBe('Bearer env')
  } finally { rmSync(home, { recursive: true, force: true }) }
})
