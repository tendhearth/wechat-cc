/**
 * 桌面里那份手机画面(apps/app/src/desktop/shared-ui.tsx 现打的包):没带手机专有的东西、不违反桌面的 CSP、体积有上限。
 * shared-ui.js 不再提交进 Git(2027-01-02),改由构建/开发/测试入口按需生成。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = join(import.meta.dirname, '..')
const OUT = join(ROOT, 'apps/desktop/src/generated/shared-ui.js')

async function loadBuilt(): Promise<string> {
  if (typeof Bun !== 'undefined') {
    const { buildDesktopUi } = await import('../apps/app/scripts/build-desktop-ui')
    const built = await buildDesktopUi()
    mkdirSync(dirname(OUT), { recursive: true })
    if (!existsSync(OUT) || readFileSync(OUT, 'utf8') !== built) writeFileSync(OUT, built)
    return built
  }
  return readFileSync(OUT, 'utf8')
}

describe('桌面用的手机画面', () => {
  it('没有内联求值(桌面的 script-src 只许本机文件)、没有本机路径、没有外网图', async () => {
    const built = await loadBuilt()
    expect(built).not.toMatch(/\beval\(|new Function\(/)
    expect(built).not.toMatch(/\/Users\/|\/home\//)
    expect(built).toContain('data:image/png;base64,')
  })
  it('大小有上限:一页记忆不该拖进整个协议包', async () => {
    const built = await loadBuilt()
    expect(Buffer.byteLength(built)).toBeLessThan(600 * 1024)
  })
})
