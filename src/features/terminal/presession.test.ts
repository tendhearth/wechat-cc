import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import type { Dir } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { PRESESSION_RECENT_MS } from '../../domain/presession'
import { discoverPresessions } from './presession'

// 「真的读不完」用一个永远读不出下一项的目录来造:名字里带 never-lists 的目录,opendir 给回一个不出结果的迭代器;
// 别的目录照常走真文件系统。
vi.mock('node:fs/promises', async importOriginal => {
  const real = await importOriginal<typeof import('node:fs/promises')>()
  const hung = { [Symbol.asyncIterator]: () => ({ next: () => new Promise<never>(() => {}) }) } as unknown as Dir
  return { ...real, opendir: ((path: string) => String(path).includes('never-lists') ? Promise.resolve(hung) : real.opendir(path)) as typeof real.opendir }
})

const now = 1_800_000_000_000
let home: string
beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'cc-presession-')) })
afterEach(() => { rmSync(home, { recursive: true, force: true }) })

function fixture(path: string, lines: unknown[], mtime = now - 1000) {
  const file = join(home, path)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, lines.map(line => JSON.stringify(line)).join('\n'))
  utimesSync(file, mtime / 1000, mtime / 1000)
  return file
}
const claude = (id: string) => ({ type: 'user', sessionId: id, cwd: '/work/claude' })
const codex = (id: string) => ({ type: 'session_meta', payload: { id, cwd: '/work/codex' } })
function scan(log = vi.fn(), timeoutMs?: number) {
  return discoverPresessions({
    roots: { claudeProjectsRoot: join(home, '.claude/projects'), codexRoot: join(home, '.codex/sessions') },
    registered: new Set(['known']), now: () => now, log, ...(timeoutMs === undefined ? {} : { timeoutMs }),
  })
}

it('从两种记录读身份和尾部，跳过旧文件、登记过的会话、明确结束以及子会话', async () => {
  const big = 'x'.repeat(100_000)
  const a = fixture('.claude/projects/work/a.jsonl', [claude('claude-live'), { type: 'assistant', text: big }])
  const b = fixture('.codex/sessions/2026/11/26/rollout-new.jsonl', [
    codex('codex-live'), big, { type: 'event_msg', payload: { type: 'task_complete' } },
  ])
  fixture('.claude/projects/work/closed.jsonl', [claude('claude-ended'), big, { type: 'system', subtype: 'session_end' }])
  fixture('.codex/sessions/2026/11/26/rollout-ended.jsonl', [codex('codex-ended'), big, { type: 'event_msg', payload: { type: 'session_end' } }])
  fixture('.claude/projects/work/known.jsonl', [claude('known')])
  fixture('.claude/projects/work/old.jsonl', [claude('old')], now - PRESESSION_RECENT_MS - 1000)
  fixture('.claude/projects/work/no-cwd.jsonl', [{ type: 'user', sessionId: 'no-cwd' }])
  fixture('.claude/projects/work/no-id.jsonl', [{ type: 'user', cwd: '/work' }])
  fixture('.claude/projects/work/a/subagents/agent.jsonl', [claude('subagent')])

  const log = vi.fn()
  expect(await scan(log)).toEqual(expect.arrayContaining([
    expect.objectContaining({ path: a, sessionId: 'claude-live', cwd: '/work/claude', source: 'claude' }),
    expect.objectContaining({ path: b, sessionId: 'codex-live', cwd: '/work/codex', source: 'codex' }),
  ]))
  expect(await scan(log)).toHaveLength(2)
  expect(log).not.toHaveBeenCalled()
})

it('到时停止并只记一行，根目录读不出来也只记一行', async () => {
  for (let i = 0; i < 20; i++) fixture(`.claude/projects/work/${i}.jsonl`, [claude(String(i))])
  const timeout = vi.fn()
  await scan(timeout, 0)
  expect(timeout).toHaveBeenCalledExactlyOnceWith('scan incomplete: timeout=true unreadable=0')
  fixture('.codex/sessions', [])
  const log = vi.fn()
  await scan(log)
  expect(log).toHaveBeenCalledExactlyOnceWith('scan incomplete: timeout=false unreadable=1')
})

// 2026-12-13 合并队列的 Windows 轮红过一次:沙盒里开机前就开着的那个会话没被认出来。主脑 12-09 的日志里也有一行
// `scan incomplete: timeout=true`,那台只有两百来个记录文件,读一遍用不了几十毫秒。
// 原因:预算原来是从发起扫描那一刻按墙上时间算的。daemon 启动时扫描一发起,后面别的模块还在同步地启动,
// 事件循环被占住;等它空出来,到点的定时器先于「文件读完了」被处理,扫描就在一个文件都没读到的时候被判了超时。
it('事件循环被别的事占住的时间不算进预算:发起以后卡住比预算还久,照样读得出来', async () => {
  fixture('.claude/projects/work/a.jsonl', [claude('open-before-hook')])
  const log = vi.fn()
  // 预算 60 毫秒太紧:忙的 CI 机器上,占住以后光读文件就可能花掉它。占住的时间仍然比预算长。
  const pending = scan(log, 750)
  const until = performance.now() + 1500
  while (performance.now() < until) { /* 同步占住事件循环,像启动时排在后面的模块那样 */ }
  expect((await pending).map(s => s.sessionId)).toEqual(['open-before-hook'])
  expect(log).not.toHaveBeenCalled()
})

it('事件循环空着、真的读不完时,仍然按预算停下并记一行', async () => {
  fixture('.claude/projects/work/a.jsonl', [claude('readable')])
  mkdirSync(join(home, '.codex/sessions/never-lists'), { recursive: true })
  const log = vi.fn()
  const started = performance.now()
  const found = await scan(log, 80)
  const took = performance.now() - started
  expect(found.map(s => s.sessionId)).toEqual(['readable'])
  expect(log).toHaveBeenCalledExactlyOnceWith('scan incomplete: timeout=true unreadable=0')
  expect(took).toBeGreaterThanOrEqual(70)
  expect(took).toBeLessThan(1500)
})

