import { afterEach, describe, expect, it, vi } from 'vitest'
import { runCommand } from 'citty'
// 真模块:测试里 STATE_DIR 是每个进程自己的临时目录(lib/config.ts)
import { STATE_DIR } from '../../lib/config'
import { openWechatDb } from '../../lib/db'
import { makeThreadsStore } from '../../lib/threads-store'
import { topicsCmd } from './topics'

afterEach(() => { vi.restoreAllMocks(); process.exitCode = 0 })

async function seed() {
  const db = openWechatDb(STATE_DIR)
  const s = makeThreadsStore(db)
  const a = await s.create({ chatId: 'cli-owner', title: '1in8b', summary: '', facets: [], tags: [], private: false, episodes: [] })
  const b = await s.create({ chatId: 'cli-owner', title: 'lifelot', summary: '', facets: [], tags: [], private: false, episodes: [] })
  await s.merge('cli-owner', a, b, { how: 'auto', reason: 'same-repo:repo:github.com/me/1in8b', now: 1 })
  db.close()
  return { a, b }
}

describe('wechat-cc topics merges / unmerge', () => {
  it('列出合并记录;拆开以后同一条再拆 ⇒ 说已经拆过,退出码 1', async () => {
    const { a, b } = await seed()
    const out: string[] = []
    vi.spyOn(console, 'log').mockImplementation((line: string) => { out.push(line) })
    vi.spyOn(console, 'error').mockImplementation((line: string) => { out.push(line) })
    await runCommand(topicsCmd, { rawArgs: ['merges', '--chat-id', 'cli-owner', '--json'] })
    const list = JSON.parse(out.pop()!)
    const rec = list.merges.find((m: { fromId: string }) => m.fromId === a)
    expect(rec).toMatchObject({ fromId: a, intoId: b, fromTitle: '1in8b', intoTitle: 'lifelot', how: 'auto', undoneAt: null })

    await runCommand(topicsCmd, { rawArgs: ['unmerge', String(rec.id), '--chat-id', 'cli-owner'] })
    expect(out.pop()).toContain(`拆开了 #${rec.id}`)
    const db = openWechatDb(STATE_DIR)
    expect(await makeThreadsStore(db).get(a)).not.toBeNull()
    db.close()

    await runCommand(topicsCmd, { rawArgs: ['unmerge', String(rec.id), '--chat-id', 'cli-owner'] })
    expect(out.pop()).toContain('已经拆开过')
    expect(process.exitCode).toBe(1)
  })

  it('没有这条 ⇒ JSON 带 why', async () => {
    const out: string[] = []
    vi.spyOn(console, 'log').mockImplementation((line: string) => { out.push(line) })
    await runCommand(topicsCmd, { rawArgs: ['unmerge', '99999', '--chat-id', 'cli-owner', '--json'] })
    expect(JSON.parse(out.pop()!)).toEqual({ ok: false, id: 99999, why: 'not_found' })
  })
})
