import { afterEach, describe, expect, it, vi } from 'vitest'
import { runCommand } from 'citty'
// 真模块:测试里 STATE_DIR 是每个进程自己的临时目录(lib/config.ts)
import { STATE_DIR } from '../../lib/config'
import { openWechatDb } from '../../lib/db'
import { makeFolderTopics } from '../../adapters/store/folder-topics'
import { placesCmd } from './places'

afterEach(() => { vi.restoreAllMocks() })

describe('wechat-cc places links', () => {
  it('列出每条账:文件夹 → 话题(auto/owner)', async () => {
    const db = openWechatDb(STATE_DIR)
    makeFolderTopics(db).link({ root: '/w/ranu', topicId: 't1', title: '随身手帐', private: false, how: 'auto', at: 1 })
    db.close()
    const out: string[] = []
    vi.spyOn(console, 'log').mockImplementation((line: string) => { out.push(line) })
    await runCommand(placesCmd, { rawArgs: ['links', '--json'] })
    expect(JSON.parse(out.join(''))).toEqual({ ok: true, links: [{ root: '/w/ranu', topicId: 't1', title: '随身手帐', how: 'auto' }] })
  })

  it('places unlink <文件夹>:摘下来、以后不再挂;没挂着 ⇒ 退出码 1', async () => {
    const db = openWechatDb(STATE_DIR)
    makeFolderTopics(db).link({ root: '/w/x', topicId: 't9', title: '个人', private: false, how: 'auto', at: 1 })
    db.close()
    const out: string[] = []
    vi.spyOn(console, 'log').mockImplementation((line: string) => { out.push(line) })
    await runCommand(placesCmd, { rawArgs: ['unlink', '/w/x', '--json'] })
    expect(JSON.parse(out.pop()!)).toEqual({ ok: true, root: '/w/x' })
    const check = openWechatDb(STATE_DIR)
    expect(makeFolderTopics(check).list().some(l => l.root === '/w/x')).toBe(false)
    expect(makeFolderTopics(check).refused('/w/x', 't9')).toBe(true)
    check.close()
    await runCommand(placesCmd, { rawArgs: ['unlink', '/w/x', '--json'] })
    expect(JSON.parse(out.pop()!)).toEqual({ ok: false, root: '/w/x' })
    process.exitCode = 0
  })
})

