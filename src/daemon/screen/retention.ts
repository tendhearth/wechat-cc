/**
 * 截图只在本机留 24 小时(设计稿 2026-12-07 §1.2 / §4)。screens 模块(module.ts)开机扫一次、之后每小时一次。
 * 全异步(fs/promises),主线程不等磁盘。
 */
import { readdir, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { screensDir } from './capture'

export const SCREEN_RETENTION_MS = 24 * 60 * 60_000

/** 删掉 `<stateDir>/screens/` 里修改时间早于 ttl 的文件,返回删了几个。目录不在 / 读不了 ⇒ 0。从不抛。 */
export async function sweepOldScreens(stateDir: string, now: number = Date.now(), ttlMs: number = SCREEN_RETENTION_MS): Promise<number> {
  const dir = screensDir(stateDir)
  let names: string[]
  try { names = await readdir(dir) } catch { return 0 }
  let removed = 0
  for (const name of names) {
    const p = join(dir, name)
    try {
      const st = await stat(p)
      if (st.isFile() && now - st.mtimeMs > ttlMs) { await rm(p, { force: true }); removed++ }
    } catch { /* 读不了的跳过,不挡后面 */ }
  }
  return removed
}
