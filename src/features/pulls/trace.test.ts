import { expect, it } from 'vitest'
import { openTestDb } from '../../lib/db'
import { makeTrace } from './trace'

const MIN = 60_000, T0 = 1_800_000_000_000
it('开出来以后马上写到链接的那条会话就是开它的;编号只差一位、主人自己贴的不算', () => {
  const db = openTestDb()
  db.exec('PRAGMA foreign_keys=OFF')
  let seq = 0
  // 每一步都晚进库(created_at),自己的时间(at)另算:另一台电脑上的会话就是这样补来的
  const step = (session: string, at: number, text: string, kind = 'agent_message') => {
    db.query("INSERT OR IGNORE INTO matter_bindings(matter_id,surface,surface_key,last_seen_at) VALUES(?,'cli',?,0)").run(`m-${session}`, session)
    db.query("INSERT INTO matter_items(matter_id,seq,kind,status,payload_json,created_at,updated_at,cursor) VALUES(?,?,?,'completed',?,?,?,?)").run(`m-${session}`, ++seq, kind, JSON.stringify({ text, at: T0 + at }), T0 + 90 * MIN, T0 + 90 * MIN, seq)
  }
  const t = makeTrace(db), of = (n: number, created = 0, repo = 'me/app') => { t.scan(T0 + created); return t.of(repo, n, T0 + created) }
  step('reviewer', 5 * MIN, '评审 https://github.com/me/app/pull/12/files 和 https://github.com/me/app/pull/120')
  step('owner', MIN, '看 https://github.com/me/app/pull/13', 'user_message')
  expect([of(12), of(120), of(1), of(13), of(12, 0, 'me/other')]).toEqual(['reviewer', 'reviewer', null, null, null])
  step('opener', 2 * MIN, '开好了 [PR #12](https://github.com/Me/App/pull/12)。')
  expect(of(12)).toBe('opener')
  // 开出来之前就写着这个编号的是猜的;半小时以后才提到的是看它的:都不算
  step('guess', -10 * MIN, 'https://github.com/me/app/pull/12'); step('late', 50 * MIN, 'https://github.com/me/app/pull/14')
  expect(of(1, -60 * MIN)).toBeNull(); expect([of(12), of(14)]).toEqual(['opener', null])
})

it('往后扫时先按编号走,不翻每条会话的历史', () => {
  const plan = openTestDb().query<{ detail: string }, []>(`EXPLAIN QUERY PLAN SELECT i.id FROM matter_items i CROSS JOIN matter_bindings b ON b.matter_id=i.matter_id AND b.surface='cli' WHERE i.id>1`).all().map(r => r.detail)
  expect(plan[0]).toContain('SEARCH i USING INTEGER PRIMARY KEY')
})
