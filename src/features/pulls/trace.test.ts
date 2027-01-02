import { expect, it } from 'vitest'
import { openTestDb } from '../../lib/db'
import { makeTrace } from './trace'

it('最早写到链接的那条会话就是开它的;后来评审它的不算,编号只差一位的不算', () => {
  const db = openTestDb()
  db.exec('PRAGMA foreign_keys=OFF')
  let seq = 0
  const step = (session: string, text: string, kind = 'agent_message') => {
    db.query("INSERT OR IGNORE INTO matter_bindings(matter_id,surface,surface_key,last_seen_at) VALUES(?,'cli',?,0)").run(`m-${session}`, session)
    db.query("INSERT INTO matter_items(matter_id,seq,kind,status,payload_json,created_at,updated_at,cursor) VALUES(?,?,?,'completed',?,?,?,?)").run(`m-${session}`, ++seq, kind, JSON.stringify({ text }), 1000, 1000, seq)
  }
  step('opener', '开好了 [PR #12](https://github.com/Me/App/pull/12)。')
  step('reviewer', '评审 https://github.com/me/app/pull/12/files 和 https://github.com/me/app/pull/120')
  step('owner', '看 https://github.com/me/app/pull/13', 'user_message')
  const t = makeTrace(db); t.scan(500)
  expect([t.of('me/app', 12), t.of('me/app', 120), t.of('me/app', 1), t.of('me/app', 13), t.of('me/other', 12)]).toEqual(['opener', 'reviewer', null, null, null])
  step('later', '又开了 https://github.com/me/app/pull/14'); t.scan(500)
  expect(t.of('me/app', 14)).toBe('later'); expect(t.of('me/app', 12)).toBe('opener')
})
