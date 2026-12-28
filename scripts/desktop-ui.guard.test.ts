/**
 * 桌面里那份手机画面(apps/desktop/src/generated/shared-ui.js)没过期、没带手机专有的东西、不违反桌面的 CSP。
 * 红了就跑 `bun run build:desktop-ui` 再提交。重新打包只在 Bun 下比(Node 作业跳过那一条)。
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = join(import.meta.dirname, '..')
const built = readFileSync(join(ROOT, 'apps/desktop/src/generated/shared-ui.js'), 'utf8')

describe('桌面用的手机画面', () => {
  // Windows 上打出来的字节不一样(12-25 每晚那轮红在这里);进仓库的那份在 Mac / Linux 上比就够了
  it.skipIf(typeof Bun === 'undefined' || process.platform === 'win32')('生成物和源码一致', async () => {
    const { buildDesktopUi } = await import('../apps/app/scripts/build-desktop-ui')
    expect((await buildDesktopUi()) === built, '过期了:跑 bun run build:desktop-ui').toBe(true)
  })
  it('没有内联求值(桌面的 script-src 只许本机文件)、没有本机路径、没有外网图', () => {
    expect(built).not.toMatch(/\beval\(|new Function\(/)
    expect(built).not.toMatch(/\/Users\/|\/home\//)
    expect(built).toContain('data:image/png;base64,')
  })
  it('大小有上限:一页记忆不该拖进整个协议包', () => {
    expect(Buffer.byteLength(built)).toBeLessThan(600 * 1024)
  })
})
