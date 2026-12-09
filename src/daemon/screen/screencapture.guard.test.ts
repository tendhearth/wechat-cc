// @repo-guard 起 screencapture 只有一个地方(daemon/screen/capture.ts),而且它截之前一定先新起子进程静默查权限
import { describe, expect, it } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { isTaskCachePath } from '../../../scripts/task-cache-paths'

// 设计稿 docs/superpowers/specs/2026-12-07-hub-watchdog-and-screen-design.md §0 / §3.3 / §5:用的时候绝不弹权限框。
// screencapture 在没授权(或 macOS 15 起授权「过期」)时可能弹框 —— 无人值守的主脑上没人点。所以:
//   1. 代码里(注释不算)出现 `screencapture` 这个词的只有 src/daemon/screen/capture.ts;
//   2. capture.ts 里真正起进程的 runScreencapture 不导出,只在 captureScreensProbeFirst 里、拿到 probe 的 granted 之后才调。
// 按需截图(command.ts)和看门狗截图(stall-watchdog/stall-screen.ts)都只能经 captureScreensProbeFirst。

const ROOT = join(__dirname, '..', '..', '..')
const CODE = /\.(ts|tsx|js|mjs|cjs|rs|swift|m|mm|sh)$/
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'target', 'generated', '__snapshots__'])
const OWNER = 'src/daemon/screen/capture.ts'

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
/** 去掉注释行(按行判,跟 daemon-module 守卫一个做法)。 */
const codeOf = (text: string) => text.split('\n').filter(l => !/^\s*(\/\/|\*|\/\*|#)/.test(l)).join('\n')
const sources = [...['src', 'apps', 'packages', 'scripts', 'tools'].flatMap(d => [...walk(join(ROOT, d))]), join(ROOT, 'cli.ts')]
  .map(p => ({ path: rel(p), code: codeOf(readFileSync(p, 'utf8')) }))

describe('screencapture 只经「先查权限再截」的那一个口子', () => {
  it('扫描真的扫到了代码(防止路径写错、守卫空转)', () => {
    expect(sources.length).toBeGreaterThan(500)
    expect(sources.some(s => s.path === OWNER)).toBe(true)
  })

  it('代码里出现 screencapture 的只有 capture.ts', () => {
    expect(sources.filter(s => /\bscreencapture\b/.test(s.code)).map(s => s.path)).toEqual([OWNER])
  })

  it('capture.ts:起进程的函数不导出,只在拿到 granted 之后调一处', () => {
    const code = sources.find(s => s.path === OWNER)!.code
    expect(code).not.toMatch(/export\s+(async\s+)?function\s+runScreencapture/)
    expect(code).not.toMatch(/export\s*\{[^}]*runScreencapture/)
    // spawn 了 SCREENCAPTURE_BIN 的只有 runScreencapture 一处
    expect(code.match(/spawn\(SCREENCAPTURE_BIN/g)).toHaveLength(1)
    const calls = [...code.matchAll(/\bawait runScreencapture\(/g)]
    expect(calls).toHaveLength(1)
    const probe = code.indexOf('await opts.probe()')
    const gate = code.indexOf("if (state !== 'granted')")
    expect(probe).toBeGreaterThan(0)
    expect(gate).toBeGreaterThan(probe)
    expect(calls[0]!.index!).toBeGreaterThan(gate)
  })

  it('daemon 里调 captureScreensProbeFirst 的只有按需截图和看门狗这两处', () => {
    const callers = sources.filter(s => s.path !== OWNER && /\bcaptureScreensProbeFirst\(/.test(s.code)).map(s => s.path).sort()
    expect(callers).toEqual(['src/daemon/screen/command.ts', 'src/daemon/stall-watchdog/stall-screen.ts'])
  })
})
