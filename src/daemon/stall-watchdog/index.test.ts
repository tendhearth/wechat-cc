import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { resolveStallMs, stallWorkerSpecifier, DEFAULT_STALL_MS } from './index'

describe('看门狗线程的入口', () => {
  it('源码模式:相对本模块的 file:// URL(daemon 的 cwd 不是仓库)', () => {
    expect(stallWorkerSpecifier('file:///repo/src/daemon/stall-watchdog/index.ts')).toBe('file:///repo/src/daemon/stall-watchdog/stall-worker.ts')
  })
  it('打包版:构建时的相对入口路径,且 build-sidecar 真的把它列成了第二个入口', () => {
    const spec = stallWorkerSpecifier('file:///$bunfs/root/cli.js')
    expect(spec).toBe('./src/daemon/stall-watchdog/stall-worker.ts')
    const build = readFileSync(join(__dirname, '..', '..', '..', 'apps', 'desktop', 'scripts', 'build-sidecar.ts'), 'utf8')
    expect(build).toContain("join(root, 'src', 'daemon', 'stall-watchdog', 'stall-worker.ts')")
  })
})

describe('resolveStallMs', () => {
  it('缺省 30 秒;0 关掉;坏值回落缺省', () => {
    expect(resolveStallMs({})).toBe(DEFAULT_STALL_MS)
    expect(resolveStallMs({ WECHAT_STALL_WATCHDOG_MS: '0' })).toBe(0)
    expect(resolveStallMs({ WECHAT_STALL_WATCHDOG_MS: 'x' })).toBe(DEFAULT_STALL_MS)
    expect(resolveStallMs({ WECHAT_STALL_WATCHDOG_MS: '60000' })).toBe(60_000)
  })
  it('测试进程里没明确打开就不起(一个进程起很多台 daemon)', () => {
    expect(resolveStallMs({ VITEST: 'true' })).toBe(0)
    expect(resolveStallMs({ VITEST: 'true', WECHAT_STALL_WATCHDOG_MS: '5000' })).toBe(5_000)
  })
})
