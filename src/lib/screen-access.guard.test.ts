// @repo-guard 会弹「屏幕录制」框的调用只许在设置时的子进程里:daemon 代码里一处都不能有(主线程卡在权限框上会整台停摆)
import { describe, expect, it } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { isTaskCachePath } from '../../scripts/task-cache-paths'

// 设计稿 docs/superpowers/specs/2026-12-07-hub-watchdog-and-screen-design.md §0 / §5:
// 权限只在安装 / 设置时要,用的时候绝不弹框;向系统要权限的永远是 Tendhearth CC(daemon 派生的子进程)。
// 2026-12-07 homes 主脑的主线程卡在一个没人点的权限框上,微信、手机全停。这里钉住三件事:
//   1. 会弹框的系统调用 CGRequestScreenCaptureAccess 只出现在 src/lib/screen-access.ts;
//   2. 包着它的 requestScreenCapture(…) 只在隐藏子命令 `permissions _request-screen` 里被调;
//   3. daemon(和跑在 daemon 里的功能 / 用例 / 适配器)一处都不引 requestScreenCapture。

const ROOT = join(__dirname, '..', '..')
const CODE = /\.(ts|tsx|js|mjs|cjs|rs|swift|m|mm)$/
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'target', 'generated', '__snapshots__'])

function* walk(dir: string): Generator<string> {
  let names: string[]
  try { names = readdirSync(dir) } catch { return }
  for (const name of names) {
    if (SKIP_DIRS.has(name)) continue
    const p = join(dir, name)
    if (isTaskCachePath(p)) continue
    if (statSync(p).isDirectory()) { yield* walk(p); continue }
    if (CODE.test(name) && !/\.test\.(ts|js)$/.test(name) && !name.endsWith('.d.ts')) yield p
  }
}

const rel = (p: string) => relative(ROOT, p).split('\\').join('/')
const sources = [...['src', 'apps', 'packages', 'scripts'].flatMap(d => [...walk(join(ROOT, d))]), join(ROOT, 'cli.ts')].map(p => ({ path: rel(p), text: readFileSync(p, 'utf8') }))

describe('屏幕录制的「请求」只在设置时的子进程里', () => {
  it('扫描真的扫到了代码(防止路径写错、守卫空转)', () => {
    expect(sources.length).toBeGreaterThan(500)
    expect(sources.some(s => s.path === 'src/lib/screen-access.ts')).toBe(true)
  })

  it('CGRequestScreenCaptureAccess 只出现在 src/lib/screen-access.ts', () => {
    const hits = sources.filter(s => s.text.includes('CGRequestScreenCaptureAccess')).map(s => s.path)
    expect(hits).toEqual(['src/lib/screen-access.ts'])
  })

  it('requestScreenCapture(…) 只在隐藏子命令的文件里被调用(screen-access.ts 里是它的定义)', () => {
    const calls = sources
      .filter(s => s.path !== 'src/lib/screen-access.ts' && /\brequestScreenCapture\s*\(/.test(s.text))
      .map(s => s.path)
    expect(calls).toEqual(['src/cli/commands/permissions.ts'])
  })

  it('daemon 及跑在 daemon 里的代码一处都不引 requestScreenCapture', () => {
    const inDaemon = sources
      .filter(s => /^src\/(daemon|features|app|adapters|domain|ports|mcp-servers)\//.test(s.path))
      .filter(s => /\brequestScreenCapture\b/.test(s.text))
      .map(s => s.path)
    expect(inDaemon).toEqual([])
    const all = sources.filter(s => /\brequestScreenCapture\b/.test(s.text)).map(s => s.path).sort()
    expect(all).toEqual(['src/cli/commands/permissions.ts', 'src/lib/screen-access.ts'])
  })
})
