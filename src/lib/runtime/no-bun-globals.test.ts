import { isTaskCachePath } from '../../../scripts/task-cache-paths'
import {describe, expect, it} from 'vitest'
import {readFileSync, readdirSync, statSync} from 'node:fs'
import {join, relative, resolve} from 'node:path'

/**
 * 运行时差异只许出现在 src/lib/runtime/(2026-09-16 定案,见 bun-portability-plan)。
 * depcruise 管得住 `import 'bun:*'`,管不住 `Bun.serve` 这种全局 —— 这里补上。
 * 白名单里每一条都要写清为什么还留着。
 */
const ALLOW: Record<string, string> = {
  'src/daemon/yi-ws-server.ts': 'WebSocket 服务端:Node 没有原生实现,换运行时时要引 ws 包;先留 Bun.serve。',
}

/**
 * FFI 禁令(2026-12-01)的例外,每条写清为什么。禁令的起因是工作台的锚定文件访问靠 FFI 调 openat / 编 C:
 * Windows 没有、`cc()` 编译要 Xcode 命令行工具、出事只能查 Bun 的怪癖 —— 那些都换成了纯 JS。
 */
const FFI_ALLOW: Record<string, string> = {
  'src/lib/runtime/native-bool.ts': '屏幕录制权限的「只查不问」/「请求」只有 CoreGraphics 的 C 接口(JXA 调不到,2026-12-08 实测),'
    + '没有纯 JS 的路。只 dlopen 系统框架里现成的无参函数、不编译 C;只在 macOS 懒加载,失败记「不知道」(lib/screen-access.ts)。',
}

function* sources(dir: string, all = false): Generator<string> {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    if (isTaskCachePath(path)) continue
    if (statSync(path).isDirectory()) { if (all || (name !== 'runtime' && name !== '__e2e__')) yield* sources(path, all); continue }
    if (all ? /\.[cm]?[jt]sx?$/.test(name) : name.endsWith('.ts') && !name.endsWith('.test.ts') && !name.endsWith('.d.ts')) yield path
  }
}
const stripComments = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').filter(line => !/^\s*(\/\/|\*)/.test(line)).map(line => line.replace(/\s\/\/.*$/, '')).join('\n')

describe('Bun globals stay inside src/lib/runtime', () => {
  const root = resolve(__dirname, '../../..')
  const offenders: string[] = []
  for (const file of sources(join(root, 'src'))) {
    const rel = relative(root, file).split('\\').join('/')
    if (rel.startsWith('src/lib/runtime/')) continue
    const body = stripComments(readFileSync(file, 'utf8'))
    if (/\bBun\.\w+|from ['"]bun:/.test(body) && !ALLOW[rel]) offenders.push(rel)
  }
  it('every direct use of Bun.* or bun:* outside the runtime layer is on the allow-list', () => {
    expect(offenders).toEqual([])
  })
  it('bans the Bun FFI module throughout src, including runtime', () => {
    const offenders = [...sources(join(root, 'src'), true)]
      .map(file => relative(root, file).split('\\').join('/'))
      .filter(rel => !FFI_ALLOW[rel])
      .filter(rel => /bun\x3affi/.test(readFileSync(join(root, rel), 'utf8')))
    expect(offenders).toEqual([])
  })
})
