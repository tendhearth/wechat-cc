import { makeThreadsStore } from './threads-store'
import { describe, expect, it } from 'vitest'
import { openSqlite } from './runtime/sqlite'
import { migrations, openTestDb, openDb, openWechatDb, renameMigrated, runMigrations, withLockRetry } from './db'
import type { Db } from './db'
import { existsSync, mkdirSync, mkdtempSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { removeTempDir } from './test-temp'

/**
 * 一个真正走到第 n 版的库(第三批 3e 迁移第 3 步):用前 n 个真迁移建出来,再把 user_version 记成 n。
 * 以前这几条测试手写一个「声称自己在 v9 / v26」的假库,表和真 v9 / v26 不一样 —— 迁移体里那批「表在不在」的守卫就是为
 * 这些假库加的。改从真迁移起步以后,测的就是用户真正走的那条升级路。
 */
/** M2c(v95)删了一起做的三张旧表;测更早那几条迁移、要看那几张表的,只迁到 v94。 */
const THROUGH_V94 = migrations.slice(0, 94)
/** M3c(v99)删了 turn_records;测更早那几条迁移、要看这张表的,只迁到 v98。 */
const THROUGH_V98 = migrations.slice(0, 98)

function migratedTo(n: number): Db {
  const db = openSqlite(':memory:') as unknown as Db
  db.exec('PRAGMA foreign_keys = ON;')
  for (const m of migrations.slice(0, n)) m(db)
  db.exec(`PRAGMA user_version = ${n};`)
  return db
}

describe('withLockRetry', () => {
  const noop = () => {}

  it('retries a "database is locked" failure and returns once it succeeds', () => {
    let calls = 0
    const r = withLockRetry(() => {
      calls++
      if (calls < 3) throw new Error('database is locked')
      return 42
    }, { attempts: 5, sleep: noop })
    expect(r).toBe(42)
    expect(calls).toBe(3) // failed twice, succeeded on the third
  })

  it('rethrows a non-lock error immediately without retrying', () => {
    let calls = 0
    expect(() => withLockRetry(() => { calls++; throw new Error('disk I/O error') }, { attempts: 5, sleep: noop }))
      .toThrow('disk I/O error')
    expect(calls).toBe(1)
  })

  it('gives up after `attempts` locked failures and rethrows the last', () => {
    let calls = 0
    expect(() => withLockRetry(() => { calls++; throw new Error('database is locked') }, { attempts: 3, sleep: noop }))
      .toThrow('database is locked')
    expect(calls).toBe(3)
  })
})

describe('openDb', () => {
  it('returns a database with all migrations applied', () => {
    const db = openTestDb()
    const v = db.query('PRAGMA user_version').get() as { user_version: number }
    expect(v.user_version).toBeGreaterThan(0)
    // schema for v1: session_state table exists
    const tables = db.query("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>
    expect(tables.map(t => t.name)).toContain('session_state')
  })

  it('is idempotent: re-opening an existing file does not re-run migrations', () => {
    const dir = mkdtempSync(join(tmpdir(), 'db-test-'))
    try {
      const path = join(dir, 'test.db')
      const db1 = openDb({ path })
      const v1 = (db1.query('PRAGMA user_version').get() as { user_version: number }).user_version
      db1.exec("INSERT INTO session_state(bot_id, first_seen_expired_at) VALUES ('b1', '2026-01-01T00:00:00Z')")
      db1.close()

      const db2 = openDb({ path })
      const v2 = (db2.query('PRAGMA user_version').get() as { user_version: number }).user_version
      expect(v2).toBe(v1)
      const row = db2.query("SELECT bot_id FROM session_state WHERE bot_id='b1'").get() as { bot_id: string } | null
      expect(row?.bot_id).toBe('b1')
      db2.close()
    } finally {
      removeTempDir(dir)
    }
  })

  it('enables WAL', () => {
    const dir = mkdtempSync(join(tmpdir(), 'db-test-wal-'))
    try {
      const db = openDb({ path: join(dir, 'wal.db') })
      const mode = db.query('PRAGMA journal_mode').get() as { journal_mode: string }
      expect(mode.journal_mode.toLowerCase()).toBe('wal')
      db.close()
    } finally {
      removeTempDir(dir)
    }
  })

  // Windows CI 上 db.test 这几条清理时 EBUSY、重试 21 轮也删不掉,直到撞 20s 超时:不是盘慢,
  // 是 close() 根本没关上 —— 迁移跑了 30 来条不同的 SQL,挤出 bun:sqlite 查询缓存(20 条)的
  // 语句没 finalize,close_v2 只把连接挂成僵尸,句柄留到 GC。严格关(sqlite3_close)在还有
  // 未 finalize 的语句时会抛 "database is locked",所以这条在 macOS / Linux 上也能看出来。
  it('close() really releases the file: no statement left unfinalized after migrations and many distinct queries', () => {
    const dir = mkdtempSync(join(tmpdir(), 'db-test-close-'))
    try {
      const db = openDb({ path: join(dir, 'close.db') })
      for (let i = 0; i < 40; i++) db.query(`SELECT ${i} AS n`).get()
      const kept = db.prepare('SELECT 1 AS one')
      kept.get()
      expect(() => db.close(true)).not.toThrow()
    } finally {
      removeTempDir(dir)
    }
  })

  // 上一条的弱引用有个缝(2026-10-28,Windows CI native-continue「Hook timed out」那次查出来的):
  // GC 已经把语句收走、FinalizationRegistry 已经把它从登记里拿掉,原生那头却要等 JSC 懒清扫才
  // sqlite3_finalize —— 这时 close() 两头都够不着它,连接照样变僵尸。工作台跑过一轮的测试几乎条条中。
  // 这里造垃圾逼出几次小 GC、让出一拍让登记的回调跑完,正好卡在那个缝里。修之前本机 20 次里十几次抛
  // database is locked;GC 时机因机器而异,所以按次数判、留两次余量,没修时远远超过。
  it('close() still releases the file when GC already dropped statements whose native side is not finalized yet', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'db-test-close-gc-'))
    try {
      let locked = 0
      for (let run = 0; run < 20; run++) {
        const db = openSqlite(join(dir, `gc-${run}.db`), { create: true })
        ;(() => { for (let i = 0; i < 200; i++) db.query(`SELECT ${i} AS n`).get() })()
        ;(() => { const junk: { i: number }[] = []; for (let i = 0; i < 200_000; i++) junk.push({ i }); return junk.length })()
        await new Promise(resolve => setTimeout(resolve, 10))
        try { db.close(true) } catch { locked++; db.close() }
      }
      expect(locked).toBeLessThanOrEqual(2)
    } finally {
      removeTempDir(dir)
    }
  })
})

describe('renameMigrated', () => {
  it('renames the file to <file>.migrated', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rm-'))
    try {
      const file = join(dir, 'legacy.json')
      writeFileSync(file, '{}')
      renameMigrated(file)
      expect(existsSync(file)).toBe(false)
      expect(existsSync(`${file}.migrated`)).toBe(true)
    } finally {
      removeTempDir(dir)
    }
  })

  it('swallows ENOENT when the file is already gone (concurrent first-boot race)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rm-'))
    try {
      const file = join(dir, 'legacy.json')
      // Simulate "another process already renamed it" — file does not exist.
      expect(() => renameMigrated(file)).not.toThrow()
    } finally {
      removeTempDir(dir)
    }
  })
})

describe('migration v10 — sessions.chat_id', () => {
  it('adds chat_id column with _legacy default for pre-existing rows', () => {
    const db = migratedTo(9)
    db.exec(`
      INSERT INTO sessions(alias, provider, session_id, last_used_at)
        VALUES ('_default', 'claude', 'sess1', '${new Date().toISOString()}');
    `)

    runMigrations(db, migrations)

    const cols = db.query("PRAGMA table_info('sessions')").all() as Array<{ name: string }>
    expect(cols.map(c => c.name)).toContain('chat_id')

    const row = db.query("SELECT chat_id FROM sessions WHERE alias = '_default'").get() as { chat_id: string }
    expect(row.chat_id).toBe('_legacy')

    const ver = db.query('PRAGMA user_version').get() as { user_version: number }
    expect(ver.user_version).toBeGreaterThanOrEqual(10)
  })

  it('legacy rows older than 1 day are cleaned up', () => {
    const db = migratedTo(9)
    const oldTs = new Date(Date.now() - 2 * 86_400_000).toISOString()
    db.exec(`
      INSERT INTO sessions(alias, provider, session_id, last_used_at) VALUES
        ('_default', 'claude', 'old_sess', '${oldTs}'),
        ('_default', 'codex',  'fresh',    '${new Date().toISOString()}');
    `)
    runMigrations(db, migrations)
    const remaining = db.query<{ session_id: string }, []>('SELECT session_id FROM sessions').all()
    expect(remaining.map(r => r.session_id)).toContain('fresh')
    expect(remaining.map(r => r.session_id)).not.toContain('old_sess')
  })
})

describe('migration v12 — a2a_events table', () => {
  it('creates a2a_events table with expected columns', () => {
    const db = openDb({ path: ':memory:' })
    const cols = db.query<{ name: string }, []>(
      "SELECT name FROM pragma_table_info('a2a_events')"
    ).all()
    const names = cols.map(c => c.name).sort()
    expect(names).toEqual(['agent_id', 'direction', 'http_status', 'id', 'status', 'text', 'ts', 'urgency'])
  })

  it('PRAGMA user_version is at least 12 after v12 (latest migrations applied)', () => {
    const db = openDb({ path: ':memory:' })
    const v = (db.query('PRAGMA user_version').get() as { user_version: number }).user_version
    expect(v).toBeGreaterThanOrEqual(12)
  })

  it('agent_ts index exists', () => {
    const db = openDb({ path: ':memory:' })
    const idx = db.query<{ name: string }, []>(
      "SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='a2a_events'"
    ).all()
    expect(idx.find(i => i.name === 'a2a_events_agent_ts')).toBeDefined()
  })
})

describe('migration v27/v28 — customer review completed elsewhere and analysis coverage', () => {
  it('upgrades v26 review feedback without losing items or evidence', () => {
    const db = migratedTo(26)
    db.exec(`
      INSERT INTO customer_reviews(id, contact_id, contact_display_name, range_from, range_to, status, provider, created_at, updated_at)
        VALUES ('r1', 'c1', '客户一', '2026-01-01', '2026-01-31', 'ready', 'claude', '2026-01-01', '2026-01-01');
      INSERT INTO customer_review_items VALUES ('r1','k1','发送报价','open',NULL,'high','confirmed',NULL,'2026-01-01','2026-01-01');
      INSERT INTO customer_review_evidence VALUES ('r1','k1','e1','commitment','2026-01-01','me');
      INSERT INTO customer_review_feedback VALUES ('c1','k1','confirmed',NULL,'2026-01-01');
    `)

    runMigrations(db, migrations)

    const version = db.query('PRAGMA user_version').get() as { user_version: number }
    expect(version.user_version).toBe(migrations.length)
    expect(db.query('SELECT commitment FROM customer_review_items').get()).toMatchObject({ commitment: '发送报价' })
    expect(db.query('SELECT evidence_key FROM customer_review_evidence').get()).toMatchObject({ evidence_key: 'e1' })
    expect(db.query("SELECT name FROM sqlite_master WHERE name = 'customer_review_analysis_issues'").get()).toMatchObject({ name: 'customer_review_analysis_issues' })
    expect(() => db.prepare(`
      INSERT INTO customer_review_feedback(contact_id, source_key, review_status, corrected_text, updated_at)
      VALUES ('c1', 'k2', 'completed_elsewhere', NULL, '2026-01-02')
    `).run()).not.toThrow()
    db.close()
  })
})

describe('migration v13 — events.kind adds memory_deleted + memory_path column', () => {
  it('extends events.kind CHECK to include memory_deleted', () => {
    const db = openDb({ path: ':memory:' })
    // Should succeed (kind allowed)
    expect(() => db.exec(
      "INSERT INTO events(id, chat_id, ts, kind, trigger, reasoning) " +
      "VALUES ('evt_a', 'chat1', '2026-05-26T00:00:00.000Z', 'memory_deleted', 'mcp_tool_call', 'user said forget')"
    )).not.toThrow()
  })

  it('rejects kind values outside the union (CHECK still active)', () => {
    const db = openDb({ path: ':memory:' })
    expect(() => db.exec(
      "INSERT INTO events(id, chat_id, ts, kind, trigger, reasoning) " +
      "VALUES ('evt_b', 'chat1', '2026-05-26T00:00:00.000Z', 'not_a_real_kind', 'mcp_tool_call', 'whatever')"
    )).toThrow()
  })

  it('preserves pre-v13 rows through the table recreate, and adds memory_path nullable TEXT column', () => {
    const db = openDb({ path: ':memory:' })
    // Insert a row with a pre-existing kind
    db.exec(
      "INSERT INTO events(id, chat_id, ts, kind, trigger, reasoning) " +
      "VALUES ('evt_legacy', 'chat1', '2026-05-25T00:00:00.000Z', 'milestone', 'manual', 'old row preserved')"
    )
    // The migration ran on openDb (all-in-one). Validate the schema:
    const cols = db.query<{ name: string; type: string; notnull: number }, []>(
      "SELECT name, type, [notnull] FROM pragma_table_info('events')"
    ).all()
    const mp = cols.find(c => c.name === 'memory_path')
    expect(mp).toBeDefined()
    expect(mp!.type).toBe('TEXT')
    expect(mp!.notnull).toBe(0)
    // And the legacy row survived
    const row = db.query<{ reasoning: string }, []>(
      "SELECT reasoning FROM events WHERE id = 'evt_legacy'"
    ).get()
    expect(row?.reasoning).toBe('old row preserved')
  })
})

describe('migration v13→v14 upgrade — events data preserved', () => {
  it('preserves pre-v14 rows through the table recreate, memory_path intact', () => {
    // 用前 13 个真迁移走到 v13(3e 迁移第 3 步:以前这里手写了一个只有 events 表的假 v13 库,说「SQLite 撤不回 DDL」——
    // 但撤不回不用撤,只跑前 13 个就是真的 v13)。之后只有 v14 起的那些会跑。
    const db = migratedTo(13)
    // Insert a row using the memory_deleted kind and a non-null memory_path
    db.exec(
      "INSERT INTO events(id, chat_id, ts, kind, trigger, reasoning, memory_path) " +
      "VALUES ('evt_pre14', 'chat1', '2026-06-01T00:00:00.000Z', 'memory_deleted', 'mcp_tool_call', 'user said forget', '/foo/bar.md')"
    )
    // Run remaining migrations (only v14 applies, since user_version=13)
    runMigrations(db, migrations)
    // The row must have survived the CHECK rebuild
    const row = db.query<{ reasoning: string; memory_path: string | null }, []>(
      "SELECT reasoning, memory_path FROM events WHERE id = 'evt_pre14'"
    ).get()
    expect(row?.reasoning).toBe('user said forget')
    expect(row?.memory_path).toBe('/foo/bar.md')
    // And threads_extracted must now be accepted as a valid kind
    expect(() => db.exec(
      "INSERT INTO events(id, chat_id, ts, kind, trigger, reasoning) " +
      "VALUES ('evt_new', 'chat1', '2026-06-11T00:00:00.000Z', 'threads_extracted', 'introspect', 'extracted threads')"
    )).not.toThrow()
  })
})

describe('dialogue migration', () => {
  it('creates messages / threads / thread_extract_state tables', () => {
    const db = openTestDb()
    db.exec(`INSERT INTO messages(id, chat_id, ts, direction, kind, text, source)
             VALUES ('m1', 'c1', '2026-06-11T00:00:00Z', 'in', 'text', 'hi', 'live')`)
    db.exec(`INSERT INTO threads(id, chat_id, title, facets, created_ts, last_active)
             VALUES ('t1', 'c1', '排产', '["task"]', '2026-06-11T00:00:00Z', '2026-06-11T00:00:00Z')`)
    db.exec(`INSERT INTO thread_extract_state(chat_id, extracted_to_ts)
             VALUES ('c1', '2026-06-11T00:00:00Z')`)
    expect(db.query('SELECT COUNT(*) c FROM messages').get()).toEqual({ c: 1 })
  })

  it('messages.direction is constrained to in/out', () => {
    const db = openTestDb()
    expect(() => db.exec(
      `INSERT INTO messages(id, chat_id, ts, direction, kind, text, source)
       VALUES ('m2', 'c1', '2026-06-11T00:00:00Z', 'sideways', 'text', 'x', 'live')`,
    )).toThrow()
  })

  it('events accepts the new threads_extracted kind and still accepts old kinds', () => {
    const db = openTestDb()
    db.exec(`INSERT INTO events(id, chat_id, ts, kind, trigger, reasoning)
             VALUES ('e1', 'c1', '2026-06-11T00:00:00Z', 'threads_extracted', 'introspect', 'r')`)
    db.exec(`INSERT INTO events(id, chat_id, ts, kind, trigger, reasoning)
             VALUES ('e2', 'c1', '2026-06-11T00:00:00Z', 'observation_written', 'cron', 'r')`)
    expect(db.query('SELECT COUNT(*) c FROM events').get()).toEqual({ c: 2 })
  })

  it('events rows survive the CHECK rebuild', () => {
    const db = openTestDb()
    const cols = db.query(`SELECT name FROM pragma_table_info('events')`).all() as Array<{ name: string }>
    expect(cols.map(c => c.name)).toContain('observation_id')
  })
})

describe('migration v11 — participants column', () => {
  it('adds nullable TEXT participants column to conversations', () => {
    const db = openDb({ path: ':memory:' })
    const cols = db.query<{ name: string; type: string; notnull: number }, []>(
      "SELECT name, type, [notnull] FROM pragma_table_info('conversations')"
    ).all()
    const col = cols.find(c => c.name === 'participants')
    expect(col).toBeDefined()
    expect(col!.type).toBe('TEXT')
    expect(col!.notnull).toBe(0)
  })

  it('pre-v11 rows hydrate with NULL participants', () => {
    const db = openDb({ path: ':memory:' })
    db.exec(
      "INSERT INTO conversations(chat_id, mode_kind, mode_provider, mode_primary, updated_at) " +
      "VALUES ('legacy-chat', 'chatroom', NULL, NULL, '2026-05-22T00:00:00.000Z')"
    )
    const row = db.query<{ participants: string | null }, []>(
      "SELECT participants FROM conversations WHERE chat_id = 'legacy-chat'"
    ).get()
    expect(row).toBeDefined()
    expect(row!.participants).toBeNull()
  })
})

describe('migration v24 — social_seek redacted columns', () => {
  it('adds nullable redacted_topic / redacted_city columns to social_seek (before v43 retirement)', () => {
    // Build a db at exactly v23 (before v24, before v43 drops the tables)
    const db = openSqlite(':memory:')
    db.exec('PRAGMA foreign_keys = ON;')
    for (let i = 0; i < 24; i++) migrations[i]!(db)
    db.exec('PRAGMA user_version = 24;')
    const cols = db.query<{ name: string }, []>("PRAGMA table_info('social_seek')").all()
    const names = cols.map(c => c.name)
    expect(names).toContain('redacted_topic')
    expect(names).toContain('redacted_city')
  })

  it('PRAGMA user_version is at least 24', () => {
    const db = openTestDb()
    const v = (db.query('PRAGMA user_version').get() as { user_version: number }).user_version
    expect(v).toBeGreaterThanOrEqual(24)
  })
})

// Regression for issue #79 — "desktop-v1.3.7 升级即崩: no such table: social_relay".
//
// The customer-review branch (45a52114, 2026-07-25) was cut from a tree whose
// migrations ended at v18 and numbered its own three as v19/v20/v21. Mainline
// meanwhile had v19–v25 (social/penpal), so the merge renumbered customer
// review to v26–v28. A database that ran the branch build therefore records
// user_version=21 meaning "customer-review analysis metadata done", while the
// released runner reads 21 as "social forwarding hop done" and resumes at v22
// — which ALTERs social_relay, a table that database never created.
//
// Officially-released installs are NOT affected: v1–v21 are byte-identical
// between desktop-v1.3.2 and today apart from one comment. Only databases that
// passed through that pre-merge branch build carry the mismatch.
describe('issue #79 — database left mid-schema by the customer-review branch build', () => {
  const SOCIAL_TABLES = [
    'social_seek', 'social_echo', 'social_pledge', 'social_relay',
    'social_seen_intent', 'penpal_channel', 'penpal_letter',
  ]

  // A database in exactly the shape the branch build left behind: every
  // customer_review_* table present and populated, every social_* and
  // penpal_* table absent, user_version parked at 21.
  //
  // 2026-11-05(v102 删 matters.status):以前是「全量迁移再 DROP 掉 social 表」,那样的库里已经有 v60+ 才有的表
  // (matters 等),重放 v19+ 时 v60 往删过列的 matters 里插 status 就炸 —— 真机上不会有这种库(分支版停在 v21,
  // 根本没有 matters)。改成从真迁移造:主线 v1–v18 + 分支那三个客户回顾迁移(主线编号 v26–v28),停在 21。
  function branchBuildDb() {
    const db = migratedTo(18)
    for (const m of migrations.slice(25, 28)) m(db)
    db.exec(`
      INSERT INTO customer_reviews
        (id, contact_id, contact_display_name, range_from, range_to, status,
         provider, model, source_message_count, source_first_at, source_last_at,
         error_code, created_at, updated_at, completed_at)
      VALUES ('r1', 'c1', 'Alice', '2026-01-01', '2026-02-01', 'ready',
              'claude', 'opus', 12, NULL, NULL, NULL, '2026-01-01', '2026-01-01', NULL);
    `)
    for (const t of SOCIAL_TABLES) db.exec(`DROP TABLE IF EXISTS ${t};`)
    db.exec('PRAGMA user_version = 21;')
    return db
  }

  it('runMigrations no longer dies on `no such table: social_relay`', () => {
    const db = branchBuildDb()
    expect(() => runMigrations(db, migrations)).not.toThrow()
  })

  it('restores every missing social/penpal table (though v43 later drops social ones)', () => {
    const db = branchBuildDb()
    runMigrations(db, migrations)
    const present = db
      .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table'")
      .all()
      .map(r => r.name)
    // v19-v25 restore the social tables, but v43 drops them. So we check that
    // penpal tables (which survive v43) are present, and social tables are gone.
    expect(present).toContain('penpal_channel')
    expect(present).toContain('penpal_letter')
    for (const t of ['social_seek', 'social_echo', 'social_pledge', 'social_relay', 'social_seen_intent']) {
      expect(present).not.toContain(t)
    }
  })

  it('keeps the customer-review rows the branch build had already written', () => {
    const db = branchBuildDb()
    runMigrations(db, migrations)
    const row = db
      .query<{ id: string; contact_display_name: string }, []>('SELECT id, contact_display_name FROM customer_reviews')
      .get()
    expect(row).toEqual({ id: 'r1', contact_display_name: 'Alice' })
  })

  it('leaves the database fully migrated afterwards', () => {
    const db = branchBuildDb()
    runMigrations(db, migrations)
    const fresh = (openTestDb().query('PRAGMA user_version').get() as { user_version: number }).user_version
    const healed = (db.query('PRAGMA user_version').get() as { user_version: number }).user_version
    expect(healed).toBe(fresh)
  })

  it('upgrades a genuine desktop-v1.3.2 database normally — the repair must not fire', () => {
    // The release line's own user_version=21: social tables present at their
    // v21 shape (no v22+ columns), no customer_review_* at all.
    //
    // 2026-09-01:原来的写法是「先全量迁移,再手工 DROP 掉 v22–v25 加的东西」。
    // 那份手工清单每加一条动 social_*/penpal_* 的迁移就会烂掉一次(v32 就把它
    // 弄红了),而且烂法是「重复的列名」这种看不出因果的报错。改成直接跑
    // migrations[0..20] —— 那就是 1.3.2 真正装出来的库,不需要维护任何清单。
    const db = openSqlite(':memory:')
    db.exec('PRAGMA foreign_keys = ON;')
    for (let i = 0; i < 21; i++) migrations[i]!(db)
    db.exec('PRAGMA user_version = 21;')

    expect(() => runMigrations(db, migrations)).not.toThrow()

    const v = (db.query('PRAGMA user_version').get() as { user_version: number }).user_version
    expect(v).toBe(migrations.length)
    // v22 ran for real: penpal_channel and penpal_letter tables exist.
    // (v43 later drops social_relay, so we can't check that anymore.)
    const tables = db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table'").all().map(t => t.name)
    expect(tables).toContain('penpal_channel')
    expect(tables).toContain('penpal_letter')
  })

  it('leaves an already-healthy fully-migrated database alone', () => {
    const db = openTestDb()
    const before = (db.query('PRAGMA user_version').get() as { user_version: number }).user_version
    expect(() => runMigrations(db, migrations)).not.toThrow()
    const after = (db.query('PRAGMA user_version').get() as { user_version: number }).user_version
    expect(after).toBe(before)
  })
})

// 2026-10 变异基线:#79 修复的两道签名(customer_reviews 在、social_echo 不在)各自换成 false 都不红 ——
// 上面「真 1.3.2 库」那条两道同时不满足,去掉哪一道都还有另一道兜着。这里各造一个只差一道的库。
describe('issue #79 — 修复的签名两道缺一不可', () => {
  const version = (db: Db) => (db.query('PRAGMA user_version').get() as { user_version: number }).user_version

  it('没有 customer_reviews(不是那个分支建的库)⇒ 不回退:就算社交表也不在,也照原样往下跑、原样报错', () => {
    // 真的 v1–v18,user_version 却记成 21:缺社交表,但也没有客户回顾 —— 不是 #79 那批库,修复不认它、不猜。
    const db = migratedTo(18)
    db.exec('PRAGMA user_version = 21;')
    expect(() => runMigrations(db, migrations)).toThrow(/social_relay/)
    expect(version(db)).toBe(21)
  })

  it('社交表在(正式发布的 1.3.2 库,又多了客户回顾表)⇒ 不回退,从 v22 正常往下跑', () => {
    // 回退到 v18 会把 v19–v21 在已有的社交表上重跑一遍;正式发布的库一个字节都不许这样碰。
    const db = migratedTo(21)
    migrations[25]!(db) // v26:客户回顾表(CREATE TABLE IF NOT EXISTS,之后 v26 再跑一次是空操作)
    db.exec('PRAGMA user_version = 21;')
    expect(() => runMigrations(db, migrations)).not.toThrow()
    expect(version(db)).toBe(migrations.length)
  })
})

describe('openDb — 外键约束是开着的', () => {
  it('子表指向一条不存在的父行 ⇒ 写入被拒', () => {
    const db = openTestDb()
    expect((db.query('PRAGMA foreign_keys').get() as { foreign_keys: number }).foreign_keys).toBe(1)
    expect(() => db.exec(
      "INSERT INTO workbench_wechat_subscriptions (task_id, owner_chat_id, account_id, enabled, generation, created_at, updated_at) VALUES ('no-such-task', 'c', 'a', 1, 1, 0, 0)",
    )).toThrow(/FOREIGN KEY/)
  })
})

describe('migration v41 — reminders back-fills columns the old June schema lacked', () => {
  it('adds last_attempt_at/last_error/attempts to a pre-v29 reminders table', () => {
    // Reproduce the "no such column: last_attempt_at" boot error: a database
    // that ran June's feat/reminders (a reminders table without the backoff
    // columns) already has the table, so v29's CREATE TABLE IF NOT EXISTS
    // skips it and the columns never arrive. user_version=29 marks v29 done.
    // 真的 v1–v28,再加六月 feat/reminders 那张缺退避列的旧表 —— 这才是那批真机上的样子(3e 迁移第 3 步:以前整个库只有这一张表)。
    const db = migratedTo(28)
    db.exec(`
      CREATE TABLE reminders (
        id         TEXT PRIMARY KEY NOT NULL,
        chat_id    TEXT NOT NULL,
        due_at     TEXT NOT NULL,
        text       TEXT NOT NULL,
        created_at TEXT NOT NULL,
        status     TEXT NOT NULL DEFAULT 'pending'
      ) STRICT;
      PRAGMA user_version = 29;
    `)
    db.exec(
      "INSERT INTO reminders (id, chat_id, due_at, text, created_at) VALUES ('r1','c1','2026-08-20T10:00:00.000Z','hi','2026-08-20T09:00:00.000Z')",
    )

    expect(() => runMigrations(db, migrations)).not.toThrow()

    const cols = new Set(
      db.query<{ name: string }, []>('PRAGMA table_info(reminders)').all().map((r) => r.name),
    )
    expect(cols.has('last_attempt_at')).toBe(true)
    expect(cols.has('last_error')).toBe(true)
    expect(cols.has('attempts')).toBe(true)
    // The healed column is writable — the sweeper's stamping UPDATE no longer throws.
    expect(() =>
      db.exec("UPDATE reminders SET attempts = attempts + 1, last_attempt_at = '2026-08-20T10:01:00.000Z' WHERE id = 'r1'"),
    ).not.toThrow()
    // The pre-existing row survived the migration.
    const row = db.query<{ attempts: number }, []>("SELECT attempts FROM reminders WHERE id = 'r1'").get()
    expect(row?.attempts).toBe(1)
  })

  it('is a no-op on a fresh database where v29 already created the columns', () => {
    const db = openTestDb()
    expect(() => runMigrations(db, migrations)).not.toThrow()
    const cols = new Set(
      db.query<{ name: string }, []>('PRAGMA table_info(reminders)').all().map((r) => r.name),
    )
    expect(cols.has('last_attempt_at')).toBe(true)
  })
})

describe('migration v42 — heals the Atelier-branch v35 tool_calls collision', () => {
  it('adds tool_calls when user_version advanced past the skipped official v35', () => {
    const db = migratedTo(98)
    db.exec('ALTER TABLE turn_records DROP COLUMN tool_calls; PRAGMA user_version = 41;')

    expect(() => runMigrations(db, THROUGH_V98)).not.toThrow()

    const cols = db.query<{ name: string }, []>("PRAGMA table_info('turn_records')").all().map(c => c.name)
    expect(cols).toContain('tool_calls')
    const version = db.query<{ user_version: number }, []>('PRAGMA user_version').get()?.user_version
    expect(version).toBe(98)
    db.close()
  })
})

describe('旧社交表退役(spec 2026-09-04-wish-postcard §3)', () => {
  const tables = (db: Db) => new Set(db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name))
  it('全迁移库里没有四张社交表和 seen_intent;penpal/journal 还在', () => {
    const db = openDb({ path: ':memory:' })
    const t = tables(db)
    for (const n of ['social_seek', 'social_echo', 'social_pledge', 'social_relay', 'social_seen_intent']) expect(t.has(n), n).toBe(false)
    for (const n of ['penpal_channel', 'penpal_letter', 'journal', 'a2a_events']) expect(t.has(n), n).toBe(true)
  })
  it('迁移条数与 user_version 一致(位置契约)', () => {
    const db = openDb({ path: ':memory:' })
    expect((db.query('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(migrations.length)
  })
})


// 跑完整条迁移阶梯,CI 慢机上实测 7.5s,默认 5s 会假红。
// 真文件库、全部迁移跑两遍:Windows runner 上 32s(10-10 #323 的 windows 红),给 60s。
it('upgrades a real v46 database retaining task history, native identity and approved artifacts',{timeout:60_000},()=>{
  const dir=mkdtempSync(join(tmpdir(),'workbench-v46-')),path=join(dir,'state.db')
  try {
    const prior=openSqlite(path)
    prior.exec('PRAGMA foreign_keys=ON')
    for(const migration of migrations.slice(0,46))migration(prior)
    prior.exec('PRAGMA user_version=46')
    prior.query('INSERT INTO workbench_tasks(id,title,path,provider_id,owner_chat_id,session_id,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)').run('deadbeef','old task','/missing/project','codex','owner','native-session','completed',1,2)
    prior.query('INSERT INTO workbench_events(task_id,kind,text,created_at) VALUES(?,?,?,?)').run('deadbeef','user','old request',3)
    prior.query('INSERT INTO workbench_artifacts(id,task_id,name,mime,size,sha256,storage_path,created_at,approved_at) VALUES(?,?,?,?,?,?,?,?,?)').run('artifact-id','deadbeef','report.md','text/plain',7,'a'.repeat(64),'/immutable/file',4,5)
    const oldTask=prior.query('SELECT * FROM workbench_tasks').get(),oldEvents=prior.query('SELECT * FROM workbench_events').all(),oldArtifacts=prior.query('SELECT * FROM workbench_artifacts').all()
    prior.close()
    for(let i=0;i<2;i++) {
      const upgraded=openDb({path})
      try {
        expect(upgraded.query('SELECT * FROM workbench_tasks').get()).toEqual({...oldTask as object,archived_at:null,matter_id:(oldTask as {id:string}).id,execution_choice_json:'{"defaults":"provider","model":null,"reasoningEffort":null}',seq:0,workspace_kind:'project',writer_groups:null})
        // 时间线 v93 搬进了 matter_items,v95 删了旧表:历史还在,在新家里(M2c)。
        expect(upgraded.query("SELECT matter_id,kind,status,json_extract(payload_json,'$.text') AS text,created_at FROM matter_items").all()).toEqual(oldEvents.map(row=>{const e=row as {task_id:string;text:string;created_at:number};return{matter_id:e.task_id,kind:'user_message',status:'completed',text:e.text,created_at:e.created_at}}))
        expect(upgraded.query('SELECT * FROM workbench_artifacts').all()).toEqual(oldArtifacts)
      } finally {upgraded.close()}
    }
  } finally {removeTempDir(dir)}
})


it('upgrades v51 with separate durable control receipts while preserving task history and text inputs',()=>{
  const db=openSqlite(':memory:')
  try{
    for(const migration of migrations.slice(0,51))migration(db)
    db.exec('PRAGMA user_version=51')
    db.query('INSERT INTO workbench_tasks(id,title,path,provider_id,owner_chat_id,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)').run('deadbeef','task','/project','claude','owner','completed',1,2)
    db.query('INSERT INTO workbench_events(task_id,kind,text,created_at,run_id) VALUES(?,?,?,?,?)').run('deadbeef','user','original input',3,'run-original')
    db.query('INSERT INTO workbench_live_inputs(id,task_id,run_id,text,status,created_at) VALUES(?,?,?,?,?,?)').run('input-one','deadbeef','run-original','supplement','delivered',4)
    const tasks=db.query('SELECT * FROM workbench_tasks').all(),events=db.query('SELECT * FROM workbench_events').all(),inputs=db.query('SELECT * FROM workbench_live_inputs').all()
    runMigrations(db, THROUGH_V94)
    db.query('INSERT INTO workbench_control_receipts(id,task_id,run_id,action,text_hash,created_at) VALUES(?,?,?,?,?,?)').run('stop-one','deadbeef','run-original','stop','hash',5)
    runMigrations(db, THROUGH_V94)
    expect(db.query('SELECT * FROM workbench_tasks').all()).toEqual(tasks.map(row=>({...row as object,matter_id:(row as {id:string}).id,execution_choice_json:'{"defaults":"provider","model":null,"reasoningEffort":null}',seq:0,workspace_kind:'project',writer_groups:null})))
    expect(db.query('SELECT * FROM workbench_events').all()).toEqual(events.map(row=>({...row as object,attachments_json:'[]',seq:0})))
    expect(db.query('SELECT * FROM workbench_live_inputs').all()).toEqual(inputs.map(row=>({...row as object,attachments_json:'[]',execution_json:null})))
    expect(db.query('SELECT * FROM workbench_control_receipts').all()).toHaveLength(1)
  }finally{db.close()}
})

it('upgrades v52 with staged attachments and empty refs on existing messages and inputs',()=>{
  const db=openSqlite(':memory:')
  try{
    for(const migration of migrations.slice(0,52))migration(db)
    db.exec('PRAGMA user_version=52')
    db.query('INSERT INTO workbench_tasks(id,title,path,provider_id,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?)').run('deadbeef','task','/project','claude','completed',1,2)
    db.query('INSERT INTO workbench_events(task_id,kind,text,created_at,run_id) VALUES(?,?,?,?,?)').run('deadbeef','user','original',3,'run-original')
    db.query('INSERT INTO workbench_live_inputs(id,task_id,run_id,text,status,created_at) VALUES(?,?,?,?,?,?)').run('input-one','deadbeef','run-original','supplement','held',4)
    runMigrations(db, THROUGH_V94);runMigrations(db, THROUGH_V94)
    expect(db.query('SELECT attachments_json FROM workbench_events').get()).toEqual({attachments_json:'[]'})
    expect(db.query('SELECT attachments_json FROM workbench_live_inputs').get()).toEqual({attachments_json:'[]'})
    expect(db.query("SELECT name FROM sqlite_master WHERE name='workbench_attachments'").get()).toEqual({name:'workbench_attachments'})
  }finally{db.close()}
})

it('adds request_event_id to a workbench_handoffs table that predates the column',()=>{
  // 真机 2026-09-15:这张表是在源码还没有 request_event_id 时建的,而 v49 用的是
  // `CREATE TABLE IF NOT EXISTS` —— 对已存在的表是空操作,所以这一列再也补不上,
  // store.detail() 的 HANDOFF_SELECT 每次都炸,工作台一个任务都显示不了。
  // 新建库拿不到这个形状,所以这条必须自己造旧表。
  const db=openSqlite(':memory:')
  try{
    for(const migration of migrations.slice(0,49))migration(db)
    db.exec('DROP TABLE workbench_handoffs')
    db.exec(`CREATE TABLE workbench_handoffs (
      id TEXT PRIMARY KEY, source_task_id TEXT NOT NULL REFERENCES workbench_tasks(id),
      target_task_id TEXT NOT NULL REFERENCES workbench_tasks(id),
      purpose TEXT NOT NULL CHECK(purpose IN ('review','revision')), request TEXT NOT NULL,
      packet_sha256 TEXT NOT NULL, artifact_refs_json TEXT NOT NULL, quote_json TEXT,
      created_at INTEGER NOT NULL, source_native_id TEXT, target_native_id TEXT,
      packet_json TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE
    ) STRICT`)
    for(const id of ['srctask1','tgttask1'])db.query('INSERT INTO workbench_tasks(id,title,path,provider_id,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?)').run(id,'t','/p','claude','completed',1,2)
    db.query('INSERT INTO workbench_handoffs(id,source_task_id,target_task_id,purpose,request,packet_sha256,artifact_refs_json,quote_json,created_at,source_native_id,target_native_id,packet_json,token_hash) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run('h1','srctask1','tgttask1','review','看一下','sha','[]',null,3,null,null,'{}','tok')
    db.exec('PRAGMA user_version=49')
    runMigrations(db, migrations);runMigrations(db, migrations)
    const columns=db.query<{name:string},[]>('PRAGMA table_info(workbench_handoffs)').all().map(column=>column.name)
    expect(columns).toContain('request_event_id')
    // 补列不能把既有交接记录洗掉。
    expect(db.query('SELECT id,request,request_event_id AS e FROM workbench_handoffs').all()).toEqual([{id:'h1',request:'看一下',e:null}])
  }finally{db.close()}
})

it('upgrades v53 with provider defaults, native import defaults and nullable queued execution snapshots',()=>{
  const db=openSqlite(':memory:')
  try{
    for(const migration of migrations.slice(0,53))migration(db)
    db.exec('PRAGMA user_version=53')
    for(const id of ['deadbeef','feedbeef'])db.query('INSERT INTO workbench_tasks(id,title,path,provider_id,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?)').run(id,'task','/project','claude','completed',1,2)
    db.query('INSERT INTO workbench_sources(id,task_id,provider_id,native_id,cwd,imported_at,snapshot_sha256,observed_fingerprint,selected_message_count,truncated,snapshot_json,pages_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run('source','feedbeef','claude','native-original','/project',3,'sha','fingerprint',0,0,'{}','[]')
    db.query('INSERT INTO workbench_live_inputs(id,task_id,run_id,text,status,created_at) VALUES(?,?,?,?,?,?)').run('input','deadbeef','run','queued','held',4)
    const oldTasks=db.query<Record<string,unknown>,[]>('SELECT * FROM workbench_tasks ORDER BY id').all()
    runMigrations(db, THROUGH_V94);runMigrations(db, THROUGH_V94)
    const tasks=db.query<Record<string,unknown>,[]>('SELECT * FROM workbench_tasks ORDER BY id').all()
    expect(tasks).toEqual(oldTasks.map(row=>({...row,matter_id:row.id,execution_choice_json:JSON.stringify({defaults:row.id==='feedbeef'?'native':'provider',model:null,reasoningEffort:null}),seq:0,workspace_kind:'project',writer_groups:null})))
    expect(db.query('SELECT execution_json FROM workbench_live_inputs').get()).toEqual({execution_json:null})
    expect(db.query("SELECT name FROM sqlite_master WHERE name='workbench_run_execution'").get()).toEqual({name:'workbench_run_execution'})
    // Repair replay must not overwrite an accepted native task choice.
    db.query('UPDATE workbench_tasks SET execution_choice_json=? WHERE id=?').run('{"defaults":"native","model":"chosen","reasoningEffort":"high"}','feedbeef')
    migrations[53]!(db)
    expect(db.query('SELECT execution_choice_json FROM workbench_tasks WHERE id=?').get('feedbeef')).toEqual({execution_choice_json:'{"defaults":"native","model":"chosen","reasoningEffort":"high"}'})
  }finally{db.close()}
})

it('upgrades v67 without assigning staged legacy attachments to a new owner',()=>{
  const db=openSqlite(':memory:')
  try{
    db.exec('PRAGMA foreign_keys=ON')
    for(const migration of migrations.slice(0,67))migration(db)
    db.exec('PRAGMA user_version=67')
    db.query('INSERT INTO workbench_tasks(id,title,path,provider_id,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?)').run('deadbeef','old','/project','claude','completed',1,2)
    db.query('INSERT INTO workbench_attachments(id,draft_id,task_id,upload_task_id,name,mime,size,sha256,storage_path,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)').run('old-attachment','old-draft',null,null,'old.txt','text/plain',3,'old-hash','/private/blob',3)
    const prior=db.query('SELECT * FROM workbench_attachments').get()
    runMigrations(db, migrations);runMigrations(db, migrations)
    expect(db.query('SELECT * FROM workbench_attachments').get()).toEqual({...prior as object,owner_key:null})
    expect(db.query('SELECT workspace_kind FROM workbench_tasks').get()).toEqual({workspace_kind:'project'})
    expect(db.query('SELECT * FROM workbench_entry_requests').all()).toEqual([])
  } finally {db.close()}
})

it('v61: workbench_tasks / workbench_events 都有 seq 列,事件表有 (task_id, seq) 索引', () => {
  const db = migratedTo(94)
  const cols = (t: string) => db.query<{ name: string }, []>(`PRAGMA table_info(${t})`).all().map(c => c.name)
  expect(cols('workbench_tasks')).toContain('seq')
  expect(cols('workbench_events')).toContain('seq')
  const idx = db.query<{ name: string }, []>("PRAGMA index_list('workbench_events')").all().map(i => i.name)
  expect(idx).toContain('workbench_events_task_seq')
  db.close()
})

it('v62: workbench_review_marks 表存在,主键为 (task_id, artifact_sha256, path)', () => {
  const db = openTestDb()
  const cols = db.query<{ name: string; pk: number }, []>("PRAGMA table_info(workbench_review_marks)").all()
  expect(cols.map(c => c.name)).toEqual(['task_id', 'artifact_sha256', 'path', 'after_sha256', 'mark', 'comment', 'created_at'])
  expect(cols.filter(c => c.pk > 0).map(c => c.name)).toEqual(['task_id', 'artifact_sha256', 'path'])
  db.close()
})

it('v63 migrates old task folders into durable projects without changing sessions or history',()=>{
 const db=openSqlite(':memory:')
 try{
  db.exec('PRAGMA foreign_keys=ON')
  for(const migration of migrations.slice(0,62))migration(db)
  db.exec("INSERT INTO workbench_tasks(id,title,path,provider_id,status,created_at,updated_at,session_id) VALUES ('aaaaaaaa','first','/old/site','codex','completed',1,2,'native-one'),('bbbbbbbb','second','/old/site','claude','completed',3,4,'native-two'); PRAGMA user_version=62")
  runMigrations(db, migrations)
  expect(db.query('SELECT path FROM workbench_projects').all()).toEqual([{path:'/old/site'}])
  expect(db.query('SELECT session_id FROM workbench_tasks ORDER BY id').all()).toEqual([{session_id:'native-one'},{session_id:'native-two'}])
  const before=db.query('SELECT * FROM workbench_projects').all();runMigrations(db, migrations)
  expect(db.query('SELECT * FROM workbench_projects').all()).toEqual(before)
 }finally{db.close()}
})

it('creates durable resumable upload state without rewriting legacy material',()=>{
  const db=openTestDb()
  try{expect(db.query('SELECT * FROM workbench_attachment_uploads').all()).toEqual([])}finally{db.close()}
})

it('v70 creates the chat-matter say receipts table empty (phone requestId dedupe)',()=>{
  const db=openTestDb()
  try{expect(db.query('SELECT * FROM matter_say_receipts').all()).toEqual([])}finally{db.close()}
})

it('v99 删掉 turn_records(M3c):迁到最新就没有这张表;重放不抛',()=>{
  const db=migratedTo(98)
  try{
    runMigrations(db, migrations)
    expect(db.query("SELECT name FROM sqlite_master WHERE type='table' AND name='turn_records'").get()).toBeNull()
    db.exec('PRAGMA user_version = 98'); expect(()=>runMigrations(db, migrations)).not.toThrow()
  }finally{db.close()}
})

it('v71 adds the reply-delivery columns to turn_records (spec 2026-10-03 §4.10)',()=>{
  const db=migratedTo(98)
  try{
    const cols=(db.query("PRAGMA table_info('turn_records')").all() as {name:string}[]).map(c=>c.name)
    expect(cols).toEqual(expect.arrayContaining(['delivery','bubbles','attachments','narration_segments']))
  }finally{db.close()}
})

it('v72 adds the nullable extras column to messages (app reply attachments + narration)',()=>{
  const db=openTestDb()
  try{
    const cols=(db.query("PRAGMA table_info('messages')").all() as {name:string;notnull:number}[])
    expect(cols.find(c=>c.name==='extras')).toMatchObject({notnull:0})
  }finally{db.close()}
})

it('v79 adds worktree script/port columns, a unique port index and the script approvals table',()=>{
  const db=openTestDb()
  try{
    const cols=(db.query("PRAGMA table_info('workbench_worktrees')").all() as {name:string;notnull:number}[])
    for(const name of ['script_sha','port','script_groups','setup_at'])expect(cols.find(c=>c.name===name)).toMatchObject({notnull:0})
    const add=(id:string,port:number|null)=>db.query('INSERT INTO workbench_worktrees(task_id,project_path,repo_root,root,branch,created_at,port) VALUES(?,?,?,?,?,?,?)').run(id,'/p','/p','/r/'+id,'cc/'+id,1,port)
    add('a',null);add('b',null);add('c',47100)
    expect(()=>add('d',47100)).toThrow()
    expect(db.query('SELECT * FROM workbench_script_approvals').all()).toEqual([])
  }finally{db.close()}
})

it('v81 creates workbench_rewinds with the applying/done/failed/needs_owner state check and a task index',()=>{
  const db=openTestDb()
  try{
    db.query("INSERT INTO workbench_tasks(id,title,path,provider_id,status,created_at,updated_at) VALUES('t1','t','/p','claude','completed',1,1)").run()
    const add=(id:string,state:string,point='end')=>db.query("INSERT INTO workbench_rewinds(id,task_id,target_artifact_id,target_point,target_commit,prior_head,backup_ref,backup_commit,discarded_json,state,created_at) VALUES(?,'t1','a',?,'c','h','refs/tendhearth/rewind/t1/1','b','[]',?,1)").run(id,point,state)
    add('r1','applying');add('r2','done');add('r3','failed');add('r6','needs_owner')
    expect(()=>db.query("UPDATE workbench_rewinds SET resolution='maybe' WHERE id='r6'").run()).toThrow()
    db.query("UPDATE workbench_rewinds SET resolution='keep' WHERE id='r6'").run()
    expect(()=>add('r4','undone')).toThrow()
    expect(()=>add('r5','done','middle')).toThrow()
    const cols=(db.query("PRAGMA table_info('workbench_rewinds')").all() as {name:string;notnull:number}[])
    for(const name of ['notice_sent_at','undone_at','resolution'])expect(cols.find(c=>c.name===name)).toMatchObject({notnull:0})
    expect((db.query("PRAGMA index_list('workbench_rewinds')").all() as {name:string}[]).map(i=>i.name)).toContain('workbench_rewinds_task')
    db.query("DELETE FROM workbench_tasks WHERE id='t1'").run()
    expect(db.query('SELECT * FROM workbench_rewinds').all()).toEqual([])
  }finally{db.close()}
})

it('v83 creates review comment + hunk tables with state checks, a task index and task cascade',()=>{
  const db=openTestDb()
  try{
    db.query("INSERT INTO workbench_tasks(id,title,path,provider_id,status,created_at,updated_at) VALUES('t1','t','/p','claude','completed',1,1)").run()
    const comment=(id:string,state:string)=>db.query("INSERT INTO workbench_review_comments(id,task_id,artifact_id,artifact_sha256,path,hunk_index,hunk_sha256,quote,body,state,created_at,updated_at) VALUES(?,'t1','a','s','f.ts',0,'h','q','b',?,1,1)").run(id,state)
    comment('c1','draft');comment('c2','sent')
    expect(()=>comment('c3','resolved')).toThrow()
    expect(()=>comment('c1','draft')).toThrow()
    const hunk=(i:number,state:string)=>db.query("INSERT INTO workbench_review_hunks(task_id,artifact_sha256,path,hunk_index,hunk_sha256,state,created_at) VALUES('t1','s','f.ts',?,'h',?,1)").run(i,state)
    hunk(0,'reverted');hunk(1,'restored')
    expect(()=>hunk(2,'accepted')).toThrow()
    expect(()=>hunk(0,'restored')).toThrow()
    // STRICT:整数列不收文本
    expect(()=>db.query("INSERT INTO workbench_review_hunks(task_id,artifact_sha256,path,hunk_index,hunk_sha256,state,created_at) VALUES('t1','s','f.ts','x','h','reverted',1)").run()).toThrow()
    const cols=(db.query("PRAGMA table_info('workbench_review_comments')").all() as {name:string;notnull:number}[])
    for(const name of ['row_start','row_end','side','line_start','line_end','sent_request_id','sent_at','resolved_at'])expect(cols.find(c=>c.name===name)).toMatchObject({notnull:0})
    expect((db.query("PRAGMA index_list('workbench_review_comments')").all() as {name:string}[]).map(i=>i.name)).toContain('workbench_review_comments_task')
    expect(()=>db.query("INSERT INTO workbench_review_hunks(task_id,artifact_sha256,path,hunk_index,hunk_sha256,state,created_at) VALUES('nope','s','f.ts',0,'h','reverted',1)").run()).toThrow()
    db.query("DELETE FROM workbench_tasks WHERE id='t1'").run()
    expect(db.query('SELECT * FROM workbench_review_comments').all()).toEqual([])
    expect(db.query('SELECT * FROM workbench_review_hunks').all()).toEqual([])
  }finally{db.close()}
})

it('v84 creates speech_log (CC 主动开口的外发账) with origin / outcome checks, a chat index, STRICT, and no text column',()=>{
  const db=openTestDb()
  try{
    const ins=(origin:string,outcome:string)=>db.query("INSERT INTO speech_log(at,kind,origin,chat_id,outcome,reason,channel) VALUES(1,'companion',?,'c',?,NULL,NULL)").run(origin,outcome)
    for(const o of ['blocking','requested','report','initiative'])ins(o,'allowed')
    for(const o of ['deferred','dropped','failed'])ins('initiative',o)
    expect(()=>ins('urgent','allowed')).toThrow()
    expect(()=>ins('initiative','sent')).toThrow()
    expect(()=>db.query("INSERT INTO speech_log(at,kind,origin,chat_id,outcome) VALUES('x','k','report','c','allowed')").run()).toThrow()
    const cols=(db.query("PRAGMA table_info('speech_log')").all() as {name:string}[]).map(c=>c.name)
    expect(cols).toEqual(['id','at','kind','origin','chat_id','outcome','reason','channel','ref','spoken_at','delivery_state'])   // ref:v103 追加(S3a)
    expect((db.query("PRAGMA index_list('speech_log')").all() as {name:string}[]).map(i=>i.name)).toContain('speech_log_chat_at')
  }finally{db.close()}
})

describe('v85 — permission_decisions 的 surface 放开 chat(重建表)', () => {
  it('从真 v84 升上来:每一行原样留着、chat 能写进去、索引还在', () => {
    const db = migratedTo(84)
    const ins = db.query('INSERT INTO permission_decisions(id,at,surface,provider,project,tool,summary,verdict,by_,rule_id,reason,scope) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
    const rows = [
      [7, 1_700_000_000_000, 'terminal', 'claude', '/w/proj', 'Bash', 'git status', 'allow', 'rule', 's1', '看状态不用问', 'sess-1'],
      [8, 1_700_000_000_500, 'workbench', 'codex', null, 'fileChange', 'src/a.ts', 'allow', 'review', null, '初审:低风险', 'task-9'],
      [42, 1_700_000_001_000, 'terminal', 'claude', '/w/other', 'Bash', 'rm -rf x', 'deny', 'rule', 'no-rm', '规则拒绝', 'sess-2'],
    ] as const
    for (const r of rows) ins.run(...r)
    expect(() => ins.run(43, 1, 'chat', 'claude', null, 't', 's', 'allow', 'rule', 'r', 'x', 'chat:a')).toThrow()
    runMigrations(db, migrations)
    const after = db.query('SELECT id,at,surface,provider,project,tool,summary,verdict,by_,rule_id,reason,scope FROM permission_decisions ORDER BY id').all() as Record<string, unknown>[]
    expect(after.map(r => Object.values(r))).toEqual(rows.map(r => [...r]))
    ins.run(43, 1_700_000_002_000, 'chat', 'gemini', null, 'mcp__wechat__memory_delete', 'memory_delete', 'allow', 'rule', 'mem', '删记忆不用问', 'chat:owner')
    expect(db.query("SELECT COUNT(*) AS n FROM permission_decisions WHERE surface='chat'").get()).toEqual({ n: 1 })
    expect(() => ins.run(44, 1, 'phone', 'claude', null, 't', 's', 'allow', 'rule', 'r', 'x', 'p')).toThrow()
    expect(db.query("SELECT name FROM sqlite_master WHERE type='index' AND name='permission_decisions_at' AND tbl_name='permission_decisions'").get()).toEqual({ name: 'permission_decisions_at' })
    expect(db.query("SELECT name FROM sqlite_master WHERE name LIKE 'permission_decisions_v85%'").all()).toEqual([])
  })
})

describe('v87 — 记忆一个源的三张表(G2)', () => {
  it('从真 v86 升上来:旧数据不动、三张表建好,约束和外键都在', () => {
    const db = migratedTo(86)
    db.query("INSERT INTO openai_chat_sessions(id,chat_id,alias,path,config_hash,revision,messages_json,state,created_at,updated_at) VALUES('s1','c1','ds','/w','h',0,'[]','ready',1,1)").run()
    runMigrations(db, migrations)
    expect(db.query('PRAGMA user_version').get()).toEqual({ user_version: migrations.length })
    expect(db.query('SELECT id, state FROM openai_chat_sessions').all()).toEqual([{ id: 's1', state: 'ready' }])
    const ins = db.query("INSERT INTO memory_facts(chat_id,key,doc,subject,text,status,source,created_at,updated_at,replaces) VALUES(?,?,?,'owner',?,?,'import',1,1,?)")
    ins.run('c1', 'c:aa01', 'memory', '年糕是狸花猫', 'retracted', null)
    ins.run('c1', 'o:k1', 'owner', '年糕是橘猫', 'active', 1)
    ins.run('c2', 'o:k1', 'owner', '另一个对话可以用同一个 key', 'active', null)
    expect(() => ins.run('c1', 'o:k1', 'owner', '同一个对话 key 不许重复', 'active', null)).toThrow()
    expect(() => ins.run('c1', 'm:01', 'notes', 'x', 'active', null)).toThrow()
    expect(() => ins.run('c1', 'm:02', 'memory', 'x', 'deleted', null)).toThrow()
    expect(() => ins.run('c1', 'm:03', 'memory', 'x', 'active', 999)).toThrow()
    expect(db.query("SELECT scope, ord FROM memory_facts WHERE key='c:aa01'").get()).toEqual({ scope: 'chat', ord: 0 })
    const ev = db.query("INSERT INTO memory_fact_events(fact_id,chat_id,ts,action,actor) VALUES(?,?,1,'added','import')")
    ev.run(1, 'c1'); ev.run(2, 'c1')
    expect(() => ev.run(99, 'c1')).toThrow()
    expect(db.query('SELECT MAX(seq) AS rev FROM memory_fact_events WHERE chat_id = ?').get('c1')).toEqual({ rev: 2 })
    db.query("INSERT INTO memory_derived(chat_id,kind,body,input_rev,generated_at) VALUES('c1','overview','x',2,1)").run()
    expect(() => db.query("INSERT INTO memory_derived(chat_id,kind,body,input_rev,generated_at) VALUES('c1','overview','y',3,2)").run()).toThrow()
    db.close()
  })
})

// 2026-10 变异基线第二轮:runner 外围活着的变异(重试之间的等待、建状态目录、只吞 ENOENT、#79 修复只给主库)。
describe('withLockRetry — 两次重试之间等一下,最后一次失败之后不等', () => {
  it('锁住 3 次全失败 ⇒ 等 2 次,每次按 delayMs', () => {
    const waits: number[] = []
    expect(() => withLockRetry(() => { throw new Error('SQLITE_BUSY: database is busy') }, { attempts: 3, delayMs: 7, sleep: ms => waits.push(ms) }))
      .toThrow(/busy/)
    expect(waits).toEqual([7, 7])
  })
  it('不传 delayMs ⇒ 每次等 250ms;第二次就成功 ⇒ 只等一次', () => {
    const waits: number[] = []
    let calls = 0
    expect(withLockRetry(() => { if (++calls < 2) throw new Error('database is locked'); return 'ok' }, { sleep: ms => waits.push(ms) })).toBe('ok')
    expect(waits).toEqual([250])
  })
})

describe('openDb — 状态目录', () => {
  it('父目录不在 ⇒ 逐级建出来,权限 0700(别的用户读不到库)', () => {
    const root = mkdtempSync(join(tmpdir(), 'db-test-dir-'))
    try {
      const dir = join(root, 'a', 'b')
      const db = openDb({ path: join(dir, 'x.db') })
      db.close()
      expect(existsSync(join(dir, 'x.db'))).toBe(true)
      // Windows 没有 POSIX 权限位,只看建出来了
      if (process.platform !== 'win32') expect(statSync(dir).mode & 0o777).toBe(0o700)
    } finally {
      removeTempDir(root)
    }
  })
  it('openWechatDb ⇒ 库就是 <stateDir>/wechat-cc.db,迁移跑完', () => {
    const root = mkdtempSync(join(tmpdir(), 'db-test-wechat-'))
    try {
      const db = openWechatDb(root)
      expect((db.query('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(migrations.length)
      db.close()
      expect(existsSync(join(root, 'wechat-cc.db'))).toBe(true)
    } finally {
      removeTempDir(root)
    }
  })
  it('busy_timeout 是 5 秒(CLI 和 daemon 同时写时不立刻报 locked)', () => {
    const db = openTestDb()
    const row = db.query('PRAGMA busy_timeout').get() as Record<string, number>
    expect(Object.values(row)[0]).toBe(5000)
  })
})

describe('renameMigrated — 只吞 ENOENT', () => {
  it('改名因为别的原因失败(目标是个非空目录)⇒ 往上抛,不当成「已经搬过了」', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rm-'))
    try {
      const file = join(dir, 'legacy')
      mkdirSync(file)
      mkdirSync(join(`${file}.migrated`, 'occupied'), { recursive: true })
      expect(() => renameMigrated(file)).toThrow()
      expect(existsSync(file)).toBe(true)
    } finally {
      removeTempDir(dir)
    }
  })
})

describe('runMigrations — #79 修复只认主库那份迁移表', () => {
  it('知识库自己的迁移表:库长得像 #79(v21、有 customer_reviews、没社交表)也不回退', () => {
    const db = openTestDb()
    for (const t of ['social_seek', 'social_echo', 'social_pledge', 'social_relay', 'social_seen_intent']) db.exec(`DROP TABLE IF EXISTS ${t};`)
    db.exec('PRAGMA user_version = 21;')
    const ran: number[] = []
    const list = Array.from({ length: 23 }, (_, i) => () => { ran.push(i + 1) })
    runMigrations(db, list)
    expect(ran).toEqual([22, 23]) // 回退到 v18 的话会从 v19 跑起
    expect((db.query('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(23)
  })
})

describe('runMigrations — 重建被外键指着的表(withoutForeignKeys)', () => {
  const base = (db: Db) => db.exec(`CREATE TABLE p(id TEXT PRIMARY KEY, k TEXT CHECK(k IN ('a'))) STRICT;
    CREATE TABLE c(pid TEXT NOT NULL REFERENCES p(id)) STRICT;`)
  const rebuild = (db: Db) => db.exec(`CREATE TABLE p_v2(id TEXT PRIMARY KEY, k TEXT CHECK(k IN ('a','b'))) STRICT;
    INSERT INTO p_v2 SELECT * FROM p; DROP TABLE p; ALTER TABLE p_v2 RENAME TO p;`)
  const seeded = () => {
    const db = openSqlite(':memory:') as unknown as Db
    db.exec('PRAGMA foreign_keys = ON;')
    runMigrations(db, [base])
    db.exec("INSERT INTO p VALUES('1','a'); INSERT INTO c VALUES('1');")
    return db
  }
  it('带标记 ⇒ 关外键跑完、子表照旧指着新表、外键重新打开', () => {
    const db = seeded()
    runMigrations(db, [base, Object.assign((d: Db) => rebuild(d), { withoutForeignKeys: ['p'] as const })])
    expect(db.query('PRAGMA user_version').get()).toEqual({ user_version: 2 })
    expect(db.query('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 })
    expect(db.query("SELECT sql FROM sqlite_master WHERE name='c'").get()).toEqual({ sql: 'CREATE TABLE c(pid TEXT NOT NULL REFERENCES p(id)) STRICT' })
    db.exec("INSERT INTO p VALUES('2','b'); INSERT INTO c VALUES('2');")
    expect(() => db.exec("INSERT INTO c VALUES('nope')")).toThrow()
  })
  it('不带标记 ⇒ 外键开着,重建在 DROP 那一步就失败(这就是为什么要标记)', () => {
    const db = seeded()
    expect(() => runMigrations(db, [base, rebuild])).toThrow()
    expect(db.query('PRAGMA user_version').get()).toEqual({ user_version: 1 })
  })
  it('重建后有子行指不到新表 ⇒ 整条回滚、版本不动、外键照样打开', () => {
    const db = seeded()
    const lossy = Object.assign((d: Db) => d.exec(`CREATE TABLE p_v2(id TEXT PRIMARY KEY, k TEXT) STRICT;
      DROP TABLE p; ALTER TABLE p_v2 RENAME TO p;`), { withoutForeignKeys: ['p'] as const })
    expect(() => runMigrations(db, [base, lossy])).toThrow(/foreign_key_check/)
    expect(db.query('PRAGMA user_version').get()).toEqual({ user_version: 1 })
    expect(db.query('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 })
    expect(db.query("SELECT sql FROM sqlite_master WHERE name='p'").get()).toEqual({ sql: "CREATE TABLE p(id TEXT PRIMARY KEY, k TEXT CHECK(k IN ('a'))) STRICT" })
  })
  it('别的表本来就有的悬空外键不拦这一次重建(只核被重建的那几张)', () => {
    const db = seeded()
    db.exec("CREATE TABLE q(id TEXT PRIMARY KEY) STRICT; CREATE TABLE r(qid TEXT REFERENCES q(id)) STRICT; PRAGMA foreign_keys=OFF; INSERT INTO r VALUES('ghost'); PRAGMA foreign_keys=ON;")
    runMigrations(db, [base, Object.assign((d: Db) => rebuild(d), { withoutForeignKeys: ['p'] as const })])
    expect(db.query('PRAGMA user_version').get()).toEqual({ user_version: 2 })
  })
})

describe('v92 — 一件事 → 一轮 → 一步(M1)', () => {
  const upgraded = () => {
    const db = migratedTo(91)
    const matter = db.query('INSERT INTO matters(id,kind,title,project_path,status,owner_chat_id,created_at,updated_at,origin_matter_id,origin_message_id,origin_surface) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
    matter.run('0000000a', 'chat', '聊天', null, 'replied', 'owner@im.wechat', 1, 10, null, null, 'wechat')
    matter.run('0000000b', 'task', '修登录', '/w/app', 'open', null, 2, 20, '0000000a', 'msg-1', 'desktop')
    matter.run('0000000c', 'task', '写文档', '/w/doc', 'done', null, 3, 30, null, null, null)
    matter.run('0000000d', 'task', '旧的', '/w/old', 'archived', null, 4, 40, null, null, null)
    matter.run('0000000e', 'task', '被停的', '/w/x', 'done', null, 5, 50, null, null, null)
    matter.run('0000000f', 'chat', '归档的聊天', null, 'archived', 'g@chatroom', 6, 60, null, null, null)
    const task = db.query('INSERT INTO workbench_tasks(id,title,path,provider_id,status,created_at,updated_at,matter_id,archived_at) VALUES(?,?,?,?,?,?,?,?,?)')
    task.run('0000000b', '修登录', '/w/app', 'codex', 'running', 2, 20, '0000000b', null)
    task.run('0000000c', '写文档', '/w/doc', 'claude', 'completed', 3, 30, '0000000c', null)
    task.run('0000000d', '旧的', '/w/old', 'claude', 'failed', 4, 40, '0000000d', 400)
    task.run('0000000e', '被停的', '/w/x', 'claude', 'cancelled', 5, 50, '0000000e', null)
    db.exec(`INSERT INTO matter_bindings(matter_id,surface,surface_key,last_seen_at) VALUES('0000000a','wechat','owner@im.wechat',10);
      INSERT INTO matter_sessions(matter_id,provider_id,session_id,role,created_at) VALUES('0000000b','codex','s-1','main',20);`)
    // 只跑到 v92:status 列 v102 删了,这里核的是 v92 自己留下的形状(v102 的见下面它自己那一组)
    runMigrations(db, migrations.slice(0, 92))
    return db
  }
  it('老行一行不少:原来的列原样,kind 不变,发起方都是主人', () => {
    const db = upgraded()
    expect(db.query('PRAGMA user_version').get()).toEqual({ user_version: 92 })
    expect(db.query('SELECT id,kind,initiator,title,project_path,status,owner_chat_id,created_at,updated_at,origin_matter_id,origin_message_id,origin_surface FROM matters ORDER BY id').all()).toEqual([
      { id: '0000000a', kind: 'chat', initiator: 'owner', title: '聊天', project_path: null, status: 'replied', owner_chat_id: 'owner@im.wechat', created_at: 1, updated_at: 10, origin_matter_id: null, origin_message_id: null, origin_surface: 'wechat' },
      { id: '0000000b', kind: 'task', initiator: 'owner', title: '修登录', project_path: '/w/app', status: 'open', owner_chat_id: null, created_at: 2, updated_at: 20, origin_matter_id: '0000000a', origin_message_id: 'msg-1', origin_surface: 'desktop' },
      { id: '0000000c', kind: 'task', initiator: 'owner', title: '写文档', project_path: '/w/doc', status: 'done', owner_chat_id: null, created_at: 3, updated_at: 30, origin_matter_id: null, origin_message_id: null, origin_surface: null },
      { id: '0000000d', kind: 'task', initiator: 'owner', title: '旧的', project_path: '/w/old', status: 'archived', owner_chat_id: null, created_at: 4, updated_at: 40, origin_matter_id: null, origin_message_id: null, origin_surface: null },
      { id: '0000000e', kind: 'task', initiator: 'owner', title: '被停的', project_path: '/w/x', status: 'done', owner_chat_id: null, created_at: 5, updated_at: 50, origin_matter_id: null, origin_message_id: null, origin_surface: null },
      { id: '0000000f', kind: 'chat', initiator: 'owner', title: '归档的聊天', project_path: null, status: 'archived', owner_chat_id: 'g@chatroom', created_at: 6, updated_at: 60, origin_matter_id: null, origin_message_id: null, origin_surface: null },
    ])
  })
  it('统一状态按来源推:任务看工作台的状态,对话看旧状态;归档单独一列', () => {
    const db = upgraded()
    expect(db.query('SELECT id,state,archived_at FROM matters ORDER BY id').all()).toEqual([
      { id: '0000000a', state: 'open', archived_at: null },
      { id: '0000000b', state: 'working', archived_at: null },
      { id: '0000000c', state: 'done', archived_at: null },
      { id: '0000000d', state: 'failed', archived_at: 400 },
      { id: '0000000e', state: 'cancelled', archived_at: null },
      { id: '0000000f', state: 'open', archived_at: 60 },
    ])
  })
  it('指着 matters 的子表、来源不可改的触发器、索引都还在', () => {
    const db = upgraded()
    expect(db.query('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 })
    expect(db.query('PRAGMA foreign_key_check').all()).toEqual([])
    expect(() => db.exec("INSERT INTO matter_bindings(matter_id,surface,surface_key,last_seen_at) VALUES('nope','wechat','x',1)")).toThrow()
    expect(() => db.exec("UPDATE matters SET origin_surface='app' WHERE id='0000000a'")).toThrow(/matter_origin_immutable/)
    const names = (db.query("SELECT name FROM sqlite_master WHERE tbl_name='matters' AND type IN ('index','trigger') AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[]).map(r => r.name)
    expect(names).toEqual(['matters_origin', 'matters_origin_surface_once', 'matters_updated'])
    expect(db.query("SELECT name FROM sqlite_master WHERE name LIKE 'matters_v%'").all()).toEqual([])
  })
  it('新的 kind 与发起方能写,陌生值不能', () => {
    const db = upgraded()
    const ins = db.query("INSERT INTO matters(id,kind,initiator,title,state,status,created_at,updated_at) VALUES(?,?,?,'x',?,'open',1,1)")
    ins.run('00000010', 'terminal', 'owner', 'working')
    ins.run('00000011', 'act', 'cc', 'open')
    ins.run('00000012', 'chat', 'peer', 'open')
    expect(() => ins.run('00000013', 'companion', 'cc', 'open')).toThrow()
    expect(() => ins.run('00000014', 'act', 'stranger', 'open')).toThrow()
    expect(() => ins.run('00000015', 'act', 'cc', 'replied')).toThrow()
  })
  it('一轮一步两张表:外键、每件事里 seq 唯一、同一把 item_key 只一行、游标全库唯一', () => {
    const db = upgraded()
    const turn = db.query("INSERT INTO matter_turns(id,matter_id,seq,executor,status,started_at,cursor) VALUES(?,?,?,'codex','running',1,?)")
    turn.run('t1', '0000000b', 1, 1)
    expect(() => turn.run('t2', '0000000b', 1, 2)).toThrow()
    expect(() => turn.run('t3', 'nope', 1, 3)).toThrow()
    const item = db.query("INSERT INTO matter_items(matter_id,turn_id,seq,kind,status,item_key,payload_json,created_at,updated_at,cursor) VALUES(?,?,?,?,'started',?,'{}',1,1,?)")
    item.run('0000000b', 't1', 1, 'tool_call', 'k1', 4)
    expect(() => item.run('0000000b', 't1', 2, 'tool_call', 'k1', 5)).toThrow()
    item.run('0000000b', 't1', 2, 'tool_call', null, 6)
    item.run('0000000b', 't1', 3, 'tool_call', null, 7)
    expect(() => item.run('0000000b', 't1', 4, 'tool_call', null, 7)).toThrow()
    expect(() => item.run('0000000b', 't1', 5, 'reasoning', null, 8)).toThrow()
    expect(() => item.run('0000000b', 'nope', 6, 'system', null, 9)).toThrow()
    expect(db.query('SELECT value FROM matter_log_cursor').all()).toEqual([{ value: 0 }])
  })
})

describe('v93 — 一起做的时间线搬进 matter_items(M2)', () => {
  const upgraded = () => {
    const db = migratedTo(92)
    const task = db.query("INSERT INTO workbench_tasks(id,title,path,provider_id,status,created_at,updated_at,matter_id,seq) VALUES(?,?,'/w','claude',?,1,1,?,?)")
    db.query("INSERT INTO matters(id,kind,title,status,created_at,updated_at) VALUES('0000000a','task','有 matter 的','open',1,1)").run()
    task.run('0000000a', '有 matter 的', 'running', '0000000a', 9)
    task.run('0000000b', '没挂 matter 的老任务', 'completed', null, 2)
    db.query("INSERT INTO workbench_sources(id,task_id,provider_id,native_id,cwd,imported_at,snapshot_sha256,observed_fingerprint,selected_message_count,truncated,snapshot_json,pages_json) VALUES('src-1','0000000a','claude','n1','/w',1,'s','f',1,0,'{}','[]')").run()
    const ev = db.query('INSERT INTO workbench_events(id,task_id,kind,text,created_at,source_id,run_id,event_key,activity_json,attachments_json,seq) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
    ev.run(3, '0000000a', 'user', '帮我修登录', 100, 'src-1', null, null, null, '[]', 1)
    ev.run(5, '0000000a', 'tool_call', '读 a.ts', 101, null, 'run-1', '["tool_call","c1"]', '{"id":"c1","type":"read","status":"running","label":"读 a.ts"}', '[]', 4)
    ev.run(6, '0000000a', 'text', '好了', 102, null, 'run-1', '["text","m1"]', null, '[{"id":"a1","name":"x.png"}]', 5)
    ev.run(7, '0000000a', 'tool_call', '跑测试', 103, null, 'run-1', '["tool_call","c2"]', '{"id":"c2","type":"exec","status":"cancelled","label":"跑测试"}', '[]', 6)
    ev.run(8, '0000000b', 'system', '旧的', 50, null, null, null, null, '[]', 2)
    db.query("INSERT INTO workbench_handoffs(id,source_task_id,target_task_id,purpose,request,packet_sha256,artifact_refs_json,created_at,request_event_id,packet_json,token_hash) VALUES('h1','0000000a','0000000b','review','看看','p','[]',1,6,'{}','t1')").run()
    runMigrations(db, migrations.slice(0, 93))
    return db
  }
  it('每条事件搬成一步:id 不变、每件事里按 id 排 seq、payload 只存有的字段、步的状态跟着工具调用走', () => {
    const db = upgraded()
    expect(db.query('SELECT id,matter_id,turn_id,seq,kind,status,item_key,message_id,payload_json,created_at,updated_at FROM matter_items ORDER BY id').all()).toEqual([
      { id: 3, matter_id: '0000000a', turn_id: null, seq: 1, kind: 'user_message', status: 'completed', item_key: null, message_id: null, payload_json: '{"text":"帮我修登录","v":1,"sourceId":"src-1"}', created_at: 100, updated_at: 100 },
      { id: 5, matter_id: '0000000a', turn_id: null, seq: 2, kind: 'tool_call', status: 'started', item_key: '["run-1","[\\"tool_call\\",\\"c1\\"]"]', message_id: null, payload_json: '{"text":"读 a.ts","v":4,"runId":"run-1","activity":{"id":"c1","type":"read","status":"running","label":"读 a.ts"}}', created_at: 101, updated_at: 101 },
      { id: 6, matter_id: '0000000a', turn_id: null, seq: 3, kind: 'agent_message', status: 'completed', item_key: '["run-1","[\\"text\\",\\"m1\\"]"]', message_id: null, payload_json: '{"text":"好了","v":5,"runId":"run-1","attachments":[{"id":"a1","name":"x.png"}]}', created_at: 102, updated_at: 102 },
      { id: 7, matter_id: '0000000a', turn_id: null, seq: 4, kind: 'tool_call', status: 'failed', item_key: '["run-1","[\\"tool_call\\",\\"c2\\"]"]', message_id: null, payload_json: '{"text":"跑测试","v":6,"runId":"run-1","activity":{"id":"c2","type":"exec","status":"cancelled","label":"跑测试"}}', created_at: 103, updated_at: 103 },
      { id: 8, matter_id: '0000000b', turn_id: null, seq: 1, kind: 'system', status: 'completed', item_key: null, message_id: null, payload_json: '{"text":"旧的","v":2}', created_at: 50, updated_at: 50 },
    ])
  })
  it('没挂 matter 的老任务先补一件事;游标接着搬过来的最后一个往下数', () => {
    const db = upgraded()
    expect(db.query("SELECT id,kind,state,status FROM matters WHERE id='0000000b'").get()).toEqual({ id: '0000000b', kind: 'task', state: 'done', status: 'done' })
    expect(db.query("SELECT matter_id FROM workbench_tasks WHERE id='0000000b'").get()).toEqual({ matter_id: '0000000b' })
    const cursors = (db.query('SELECT cursor FROM matter_items ORDER BY id').all() as { cursor: number }[]).map(r => r.cursor)
    expect(cursors).toEqual([1, 2, 3, 4, 5])
    expect(db.query('SELECT value FROM matter_log_cursor').get()).toEqual({ value: 5 })
  })
  it('交接记的那条请求指向搬过来的步(外键改指 matter_items);旧表这一版还留着(M2c 才删)', () => {
    const db = upgraded()
    expect(db.query("SELECT request_event_id FROM workbench_handoffs WHERE id='h1'").get()).toEqual({ request_event_id: 6 })
    expect(db.query('PRAGMA foreign_key_check').all()).toEqual([])
    expect(() => db.query("UPDATE workbench_handoffs SET request_event_id=999 WHERE id='h1'").run()).toThrow()
    expect(db.query("SELECT sql FROM sqlite_master WHERE name='workbench_handoffs'").get()).toEqual({ sql: expect.stringContaining('REFERENCES matter_items(id)') })
    expect(db.query("SELECT name FROM sqlite_master WHERE name IN ('workbench_handoffs_source','workbench_handoffs_target','workbench_events') ORDER BY name").all())
      .toEqual([{ name: 'workbench_events' }, { name: 'workbench_handoffs_source' }, { name: 'workbench_handoffs_target' }])
  })
  it('搬之前已有同 id、属于别的事的步 ⇒ 整条迁移报错,不悄悄跳过(Codex 评审 P1)', () => {
    const db = migratedTo(92)
    db.query("INSERT INTO matters(id,kind,title,status,created_at,updated_at) VALUES('0000000a','task','a','open',1,1),('0000000c','chat','c','open',1,1)").run()
    db.query("INSERT INTO workbench_tasks(id,title,path,provider_id,status,created_at,updated_at,matter_id) VALUES('0000000a','a','/w','claude','completed',1,1,'0000000a')").run()
    db.query("INSERT INTO workbench_events(id,task_id,kind,text,created_at,seq) VALUES(1,'0000000a','user','x',1,1)").run()
    db.query("INSERT INTO matter_items(id,matter_id,seq,kind,status,payload_json,created_at,updated_at,cursor) VALUES(1,'0000000c',1,'system','completed','{}',1,1,1)").run()
    expect(() => runMigrations(db, migrations.slice(0, 93))).toThrow(/v93/)
    expect(db.query('PRAGMA user_version').get()).toEqual({ user_version: 92 })
  })
})

describe('v94 — 一起做的执行设置与用量搬进 matter_turns(M2b)', () => {
  const choice = '{"defaults":"provider","model":"opus","reasoningEffort":null}'
  const upgraded = () => {
    const db = migratedTo(93)
    const matter = db.query("INSERT INTO matters(id,kind,title,state,status,created_at,updated_at) VALUES(?,'task',?,?,'open',1,1)")
    const task = db.query("INSERT INTO workbench_tasks(id,title,path,provider_id,status,created_at,updated_at,matter_id) VALUES(?,?,'/w',?,?,1,?,?)")
    matter.run('0000000a', '做完的', 'done'); task.run('0000000a', '做完的', 'claude', 'completed', 900, '0000000a')
    matter.run('0000000b', '还在跑的', 'working'); task.run('0000000b', '还在跑的', 'cursor', 'running', 950, '0000000b')
    const run = db.query('INSERT INTO workbench_run_execution(run_id,task_id,choice_json,effective_json,created_at,observed_at) VALUES(?,?,?,?,?,?)')
    run.run('run-1', '0000000a', choice, '{"model":"claude-opus-4","source":"native_response"}', 100, 105)
    run.run('run-2', '0000000a', choice, null, 300, null)
    run.run('run-3', '0000000b', '{"defaults":"native","model":null,"reasoningEffort":null}', null, 500, null)
    const usage = db.query('INSERT INTO workbench_turn_usage(task_id,run_id,turn_seq,provider_id,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,reasoning_tokens,cost_usd,duration_ms,at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
    usage.run('0000000a', 'run-1', 1, 'claude', 100, 20, null, null, null, null, 30, 130)
    usage.run('0000000a', 'run-1', 2, 'claude', 50, 5, 300, null, null, null, 10, 200)
    usage.run('0000000a', 'run-2', 1, 'claude', 7, 1, null, null, null, 0.5, null, 320)
    runMigrations(db, THROUGH_V94)
    return db
  }
  it('每行用量一轮(做完);run 没有用量 ⇒ 补一轮,最后一条跟着任务的状态;设置抄进 policy;模型取实际的', () => {
    const db = upgraded()
    expect(db.query('SELECT id,matter_id,seq,run_id,executor,model,status,usage_json,policy_json,started_at,ended_at FROM matter_turns ORDER BY cursor').all()).toEqual([
      { id: 'v94:run-1:1', matter_id: '0000000a', seq: 1, run_id: 'run-1', executor: 'claude', model: 'claude-opus-4', status: 'completed', usage_json: '{"input":100,"output":20}',
        policy_json: `{"choice":${choice},"effective":{"model":"claude-opus-4","source":"native_response"},"observedAt":105}`, started_at: 100, ended_at: 130 },
      { id: 'v94:run-1:2', matter_id: '0000000a', seq: 2, run_id: 'run-1', executor: 'claude', model: 'claude-opus-4', status: 'completed', usage_json: '{"input":50,"output":5,"cacheRead":300}',
        policy_json: `{"choice":${choice},"effective":{"model":"claude-opus-4","source":"native_response"},"observedAt":105}`, started_at: 190, ended_at: 200 },
      { id: 'v94:run-2:1', matter_id: '0000000a', seq: 3, run_id: 'run-2', executor: 'claude', model: 'opus', status: 'completed', usage_json: '{"input":7,"output":1,"costUsd":0.5}',
        policy_json: `{"choice":${choice}}`, started_at: 300, ended_at: 320 },
      { id: 'v94:run-3:0', matter_id: '0000000b', seq: 1, run_id: 'run-3', executor: 'cursor', model: null, status: 'interrupted', usage_json: null,
        policy_json: '{"choice":{"defaults":"native","model":null,"reasoningEffort":null}}', started_at: 500, ended_at: 950 },
    ])
    expect(db.query('SELECT value FROM matter_log_cursor').get()).toEqual({ value: 4 })
  })
  it('重放不重复搬;旧表这一版还留着(M2c 才删)', () => {
    const db = upgraded()
    db.exec('PRAGMA user_version=93')
    runMigrations(db, THROUGH_V94)
    expect(db.query('SELECT COUNT(*) AS n FROM matter_turns').get()).toEqual({ n: 4 })
    expect(db.query("SELECT name FROM sqlite_master WHERE name IN ('workbench_run_execution','workbench_turn_usage') ORDER BY name").all())
      .toEqual([{ name: 'workbench_run_execution' }, { name: 'workbench_turn_usage' }])
  })
})

describe('v95 — 删掉一起做搬家前的三张表(M2c)', () => {
  const OLD = ['workbench_events', 'workbench_run_execution', 'workbench_turn_usage']
  const left = (db: Db) => db.query(`SELECT name FROM sqlite_master WHERE name IN (${OLD.map(() => '?').join(',')})`).all(...OLD)
  it('三张表与它们的索引都没了;搬过来的步和轮还在;外键完好', () => {
    const db = migratedTo(94)
    db.query("INSERT INTO matters(id,kind,title,state,status,created_at,updated_at) VALUES('0000000a','task','t','done','done',1,1)").run()
    db.query("INSERT INTO matter_items(matter_id,seq,kind,status,payload_json,created_at,updated_at,cursor) VALUES('0000000a',1,'system','completed','{}',1,1,1)").run()
    runMigrations(db, migrations)
    expect(left(db)).toEqual([])
    expect(db.query("SELECT name FROM sqlite_master WHERE name LIKE 'workbench_events%' OR name LIKE 'workbench_run_execution%' OR name LIKE 'workbench_turn_usage%'").all()).toEqual([])
    expect(db.query('SELECT COUNT(*) AS n FROM matter_items').get()).toEqual({ n: 1 })
    expect(db.query('PRAGMA foreign_key_check').all()).toEqual([])
  })
  it('重跑一次不报错(删过的表 IF EXISTS)', () => {
    const db = migratedTo(migrations.length)
    db.exec('PRAGMA user_version = 94')
    runMigrations(db, migrations)
    expect(left(db)).toEqual([])
    expect(db.query('PRAGMA user_version').get()).toEqual({ user_version: migrations.length })
  })
})

describe('v96 — 一件事最后一次有动静的游标(P1a)', () => {
  it('新列默认 0;存量按这件事已有轮 / 步里最大的游标补;重跑只往大里补', () => {
    const db = migratedTo(95)
    const m = db.query("INSERT INTO matters(id,kind,title,state,status,created_at,updated_at) VALUES(?,'task','t','open','open',1,1)")
    m.run('0000000a'); m.run('0000000b'); m.run('0000000c')
    db.query("INSERT INTO matter_items(matter_id,seq,kind,status,payload_json,created_at,updated_at,cursor) VALUES('0000000a',1,'system','completed','{}',1,1,3),('0000000a',2,'system','completed','{}',1,1,7)").run()
    db.query("INSERT INTO matter_turns(id,matter_id,seq,executor,status,started_at,cursor) VALUES('t1','0000000b',1,'claude','completed',1,9)").run()
    runMigrations(db, migrations)
    expect(db.query('SELECT id,cursor FROM matters ORDER BY id').all()).toEqual([{ id: '0000000a', cursor: 7 }, { id: '0000000b', cursor: 9 }, { id: '0000000c', cursor: 0 }])
    db.exec("UPDATE matters SET cursor=20 WHERE id='0000000a'; PRAGMA user_version = 95")
    runMigrations(db, migrations)
    expect(db.query("SELECT cursor FROM matters WHERE id='0000000a'").get()).toEqual({ cursor: 20 })
  })
})

describe('v100 — cli_sessions 收成指针(M4d 第 2 步)', () => {
  const COLS_AFTER = ['session_id', 'source', 'cwd', 'machine', 'transcript_path', 'origin_agent', 'last_event_at', 'last_prompt_at', 'created_at', 'terminal_json']
  it('删掉 status / last_summary / pending_*;别的列、行、索引原样;重放不抛', () => {
    const db = migratedTo(99)
    db.query(`INSERT INTO cli_sessions(session_id,source,cwd,machine,transcript_path,origin_agent,status,last_event_at,last_prompt_at,last_summary,pending_tool,pending_summary,pending_at,created_at)
      VALUES('s1','claude','/w','mac','/t.jsonl','hand-1','waiting',5,4,'好了','Bash','ls',5,1),('s2','codex','/v',NULL,NULL,NULL,'ended',9,NULL,NULL,NULL,NULL,NULL,2)`).run()
    runMigrations(db, migrations)
    expect(db.query<{ name: string }, []>('PRAGMA table_info(cli_sessions)').all().map(c => c.name)).toEqual(COLS_AFTER)
    expect(db.query('SELECT * FROM cli_sessions ORDER BY session_id').all()).toEqual([
      { session_id: 's1', source: 'claude', cwd: '/w', machine: 'mac', transcript_path: '/t.jsonl', origin_agent: 'hand-1', last_event_at: 5, last_prompt_at: 4, created_at: 1, terminal_json: null },
      { session_id: 's2', source: 'codex', cwd: '/v', machine: null, transcript_path: null, origin_agent: null, last_event_at: 9, last_prompt_at: null, created_at: 2, terminal_json: null },
    ])
    expect(db.query<{ name: string }, []>("PRAGMA index_list('cli_sessions')").all().map(i => i.name)).toContain('idx_cli_sessions_last_event')
    const matters = db.query('SELECT COUNT(*) AS n FROM matters').get()
    db.exec('PRAGMA user_version = 99')
    runMigrations(db, migrations)
    expect(db.query('SELECT COUNT(*) AS n FROM cli_sessions').get()).toEqual({ n: 2 })
    expect(db.query('SELECT COUNT(*) AS n FROM matters').get()).toEqual(matters)
    expect(db.query('PRAGMA foreign_key_check').all()).toEqual([])
    db.close()
  })
  it('还没有那件事的老会话:按列补建 —— ended ⇒ done;其余 ⇒ open、不开轮不挂卡;有最近一句 ⇒ 一步 agent_message;已经有的不另建', () => {
    const db = migratedTo(99)
    db.exec(`INSERT INTO matters(id,kind,title,state,status,origin_surface,created_at,updated_at) VALUES('0000000a','terminal','have','working','open','cli',1,1);
      INSERT INTO matter_bindings(matter_id,surface,surface_key,last_seen_at) VALUES('0000000a','cli','HAVE',1);
      INSERT INTO matters(id,kind,title,state,status,origin_surface,created_at,updated_at) VALUES('0000000b','terminal','said','open','open','cli',1,1);
      INSERT INTO matter_bindings(matter_id,surface,surface_key,last_seen_at) VALUES('0000000b','cli','SAID',1);
      INSERT INTO matter_items(matter_id,seq,kind,status,payload_json,created_at,updated_at,cursor) VALUES('0000000a',1,'user_message','completed','{}',1,1,1),('0000000b',1,'agent_message','completed','{"text":"步里那句"}',1,1,2);
      UPDATE matter_log_cursor SET value = 41 WHERE id = 1;`)
    const ins = db.query(`INSERT INTO cli_sessions(session_id,source,cwd,status,last_event_at,last_summary,pending_tool,pending_at,created_at) VALUES(?,?,?,?,?,?,?,?,?)`)
    ins.run('HAVE', 'claude', '/w/have', 'running', 10, '列里那句', null, null, 1)
    ins.run('SAID', 'claude', '/w/said', 'idle', 11, '列里旧的', null, null, 1)
    ins.run('E', 'claude', '/Users/me/blog', 'ended', 20, '收尾了', null, null, 2)
    ins.run('I', 'codex', 'C:\\w\\proj', 'idle', 30, '**改好了**', null, null, 3)
    ins.run('W', 'claude', '', 'waiting', 40, null, 'Bash', 40, 4)
    // 只跑到 v100:下面还核 matters.status(v102 才删)
    runMigrations(db, migrations.slice(0, 100))
    const of = (sid: string) => db.query<{ id: string; kind: string; title: string; project_path: string | null; state: string; status: string; origin_surface: string; created_at: number; updated_at: number; cursor: number }, [string]>(
      "SELECT m.id,m.kind,m.title,m.project_path,m.state,m.status,m.origin_surface,m.created_at,m.updated_at,m.cursor FROM matters m JOIN matter_bindings b ON b.matter_id=m.id WHERE b.surface='cli' AND b.surface_key=?").get(sid)!
    expect(of('HAVE')).toMatchObject({ id: '0000000a', title: 'have', state: 'working' })
    expect(of('E')).toMatchObject({ kind: 'terminal', title: 'blog', project_path: '/Users/me/blog', state: 'done', status: 'open', origin_surface: 'cli', created_at: 2, updated_at: 20 })
    expect(of('I')).toMatchObject({ title: 'proj', state: 'open' })
    expect(of('W')).toMatchObject({ title: 'claude', project_path: null, state: 'open' })
    const items = (sid: string) => db.query<{ seq: number; kind: string; status: string; payload_json: string; turn_id: string | null; cursor: number }, [string]>('SELECT seq,kind,status,payload_json,turn_id,cursor FROM matter_items WHERE matter_id=? ORDER BY seq').all(of(sid).id)
    expect(items('E')).toEqual([{ seq: 1, kind: 'agent_message', status: 'completed', payload_json: JSON.stringify({ text: '收尾了' }), turn_id: null, cursor: 42 }])
    expect(items('I').map(i => JSON.parse(i.payload_json))).toEqual([{ text: '**改好了**' }])
    expect(items('W')).toEqual([])
    expect(of('E').cursor).toBe(42)
    // 已经有那件事、还没有一步最后一句 ⇒ 列里那句排在最后记一步(第 1 步读时 COALESCE 的那一句);已经有的不加
    expect(items('HAVE').map(i => [i.seq, i.kind, i.payload_json, i.cursor])).toEqual([[1, 'user_message', '{}', 1], [2, 'agent_message', JSON.stringify({ text: '列里那句' }), 44]])
    expect(items('SAID').map(i => i.payload_json)).toEqual([JSON.stringify({ text: '步里那句' })])
    expect(db.query('SELECT COUNT(*) AS n FROM matter_turns').get()).toEqual({ n: 0 })
    expect(db.query('SELECT value FROM matter_log_cursor').get()).toEqual({ value: 44 })
    expect(db.query('PRAGMA foreign_key_check').all()).toEqual([])
    db.close()
  })
})

describe('v102 — 删掉 matters.status(M6e,不可逆)', () => {
  const upgraded = () => {
    const db = migratedTo(101)
    const matter = db.query('INSERT INTO matters(id,kind,title,state,archived_at,status,origin_matter_id,origin_surface,created_at,updated_at,cursor) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
    matter.run('0000000a', 'task', '答完了', 'open', null, 'replied', null, 'desktop', 1, 10, 3)        // 最近一轮已收、没有 ready 步 ⇒ 补一步
    matter.run('0000000b', 'task', '双写过', 'open', null, 'replied', null, null, 2, 20, 6)              // 已经有 ready 步 ⇒ 不重复
    matter.run('0000000c', 'task', '又在跑', 'working', null, 'replied', null, null, 3, 30, 7)           // 最近一轮在跑 ⇒ 列的式子也不算 replied,不补
    matter.run('0000000d', 'chat', '归档没时间', 'open', null, 'archived', '0000000a', null, 4, 40, 0)  // 只在列里归档 ⇒ archived_at = updated_at
    matter.run('0000000e', 'chat', '只在列里做完', 'open', null, 'done', null, null, 5, 50, 0)          // ⇒ state = done
    matter.run('0000000f', 'task', '照旧', 'failed', 60, 'archived', null, 'wechat', 6, 60, 0)          // 已经对得上 ⇒ 一字不动
    const task = db.query("INSERT INTO workbench_tasks(id,title,path,provider_id,status,created_at,updated_at,matter_id) VALUES(?,'t','/w','claude','running',1,1,?)")
    for (const id of ['0000000a', '0000000b', '0000000c']) task.run(id, id)
    const turn = db.query("INSERT INTO matter_turns(id,matter_id,seq,executor,status,started_at,cursor) VALUES(?,?,?,'claude',?,1,?)")
    turn.run('ta1', '0000000a', 1, 'completed', 1); turn.run('ta2', '0000000a', 2, 'completed', 2)
    turn.run('tb1', '0000000b', 1, 'completed', 4)
    turn.run('tc1', '0000000c', 1, 'completed', 5); turn.run('tc2', '0000000c', 2, 'running', 7)
    db.exec(`INSERT INTO matter_items(matter_id,turn_id,seq,kind,status,item_key,payload_json,created_at,updated_at,cursor) VALUES
        ('0000000a','ta2',1,'agent_message','completed',NULL,'{}',1,1,3),
        ('0000000b','tb1',1,'system','completed','ready:tb1','{"ready":true}',1,1,6);
      UPDATE matter_log_cursor SET value = 7 WHERE id = 1;
      INSERT INTO matter_bindings(matter_id,surface,surface_key,last_seen_at) VALUES('0000000d','wechat','owner@im.wechat',40);`)
    runMigrations(db, migrations)
    return db
  }
  it('列没了;行一行不少、别的列原样;只在列里的归档 / 做完先搬过去', () => {
    const db = upgraded()
    expect(db.query('PRAGMA user_version').get()).toEqual({ user_version: migrations.length })
    expect(db.query<{ name: string }, []>('PRAGMA table_info(matters)').all().map(c => c.name)).toEqual(
      ['id', 'kind', 'initiator', 'title', 'project_path', 'state', 'archived_at', 'owner_chat_id', 'created_at', 'updated_at', 'origin_matter_id', 'origin_message_id', 'origin_surface', 'cursor'])
    expect(db.query('SELECT id,state,archived_at,origin_matter_id,origin_surface,created_at,updated_at FROM matters ORDER BY id').all()).toEqual([
      { id: '0000000a', state: 'open', archived_at: null, origin_matter_id: null, origin_surface: 'desktop', created_at: 1, updated_at: 10 },
      { id: '0000000b', state: 'open', archived_at: null, origin_matter_id: null, origin_surface: null, created_at: 2, updated_at: 20 },
      { id: '0000000c', state: 'working', archived_at: null, origin_matter_id: null, origin_surface: null, created_at: 3, updated_at: 30 },
      { id: '0000000d', state: 'open', archived_at: 40, origin_matter_id: '0000000a', origin_surface: null, created_at: 4, updated_at: 40 },
      { id: '0000000e', state: 'done', archived_at: null, origin_matter_id: null, origin_surface: null, created_at: 5, updated_at: 50 },
      { id: '0000000f', state: 'failed', archived_at: 60, origin_matter_id: null, origin_surface: 'wechat', created_at: 6, updated_at: 60 },
    ])
  })
  it('只在列里的 replied ⇒ 最近一轮补一步 ready(seq 接着排、游标取下一个);已经有的不重复;最近一轮在跑的不补', () => {
    const db = upgraded()
    expect(db.query("SELECT matter_id,turn_id,seq,item_key,payload_json,cursor FROM matter_items WHERE kind='system' ORDER BY matter_id").all()).toEqual([
      { matter_id: '0000000a', turn_id: 'ta2', seq: 2, item_key: 'ready:ta2', payload_json: '{"ready":true}', cursor: 8 },
      { matter_id: '0000000b', turn_id: 'tb1', seq: 1, item_key: 'ready:tb1', payload_json: '{"ready":true}', cursor: 6 },
    ])
    expect(db.query('SELECT value FROM matter_log_cursor').get()).toEqual({ value: 8 })
    expect(db.query("SELECT id,cursor FROM matters WHERE id IN ('0000000a','0000000b') ORDER BY id").all()).toEqual([{ id: '0000000a', cursor: 8 }, { id: '0000000b', cursor: 6 }])
  })
  it('外键、子表、来源不可改的触发器、索引都还在;重放什么都不做', () => {
    const db = upgraded()
    expect(db.query('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 })
    expect(db.query('PRAGMA foreign_key_check').all()).toEqual([])
    expect(db.query('SELECT COUNT(*) AS n FROM matter_bindings').get()).toEqual({ n: 1 })
    expect(() => db.exec("INSERT INTO matter_bindings(matter_id,surface,surface_key,last_seen_at) VALUES('nope','wechat','x',1)")).toThrow()
    expect(() => db.exec("UPDATE matters SET origin_surface='app' WHERE id='0000000a'")).toThrow(/matter_origin_immutable/)
    const names = (db.query("SELECT name FROM sqlite_master WHERE tbl_name='matters' AND type IN ('index','trigger') AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[]).map(r => r.name)
    expect(names).toEqual(['matters_origin', 'matters_origin_surface_once', 'matters_updated', 't4_matters_delete', 't4_matters_update', 'terminal_participation_matter_end'])
    expect(db.query("SELECT name FROM sqlite_master WHERE name LIKE 'matters_v%'").all()).toEqual([])
    const before = db.query('SELECT * FROM matters ORDER BY id').all()
    db.exec('PRAGMA user_version = 101')
    runMigrations(db, migrations)
    expect(db.query('SELECT * FROM matters ORDER BY id').all()).toEqual(before)
    expect(db.query("SELECT COUNT(*) AS n FROM matter_items WHERE kind='system'").get()).toEqual({ n: 2 })
  })
})

describe('v103 — speech_log 与 matter_report_outbox 加 ref(S3a)', () => {
  it('matter_report_outbox 多一列 ref(空);旧行原样', () => {
    const db = migratedTo(102)
    db.exec(`INSERT INTO matters(id,kind,title,state,created_at,updated_at,cursor) VALUES('m1','task','t','open',1,1,0),('c1','chat','c','open',1,1,0);
      INSERT INTO matter_report_outbox(matter_id,origin_matter_id,text,status,attempts,next_at,created_at) VALUES('m1','c1','x','pending',0,1,1);`)
    runMigrations(db, migrations)
    expect(db.query('SELECT matter_id,text,ref FROM matter_report_outbox').all()).toEqual([{ matter_id: 'm1', text: 'x', ref: null }])
  })
  it('旧行原样、ref 是空;新列可写;有部分索引;重放什么都不做', () => {
    const db = migratedTo(102)
    db.query("INSERT INTO speech_log(at,kind,origin,chat_id,outcome,reason,channel) VALUES(1,'matter_report','report','o@im.wechat','allowed',NULL,'app')").run()
    runMigrations(db, migrations)
    expect(db.query('PRAGMA user_version').get()).toEqual({ user_version: migrations.length })
    expect(db.query('SELECT kind,outcome,channel,ref FROM speech_log').all()).toEqual([{ kind: 'matter_report', outcome: 'allowed', channel: 'app', ref: null }])
    db.query("INSERT INTO speech_log(at,kind,origin,chat_id,outcome,reason,channel,ref) VALUES(2,'permission_ask','blocking','o@im.wechat','allowed',NULL,'app','ask:m:r')").run()
    expect(db.query("SELECT name FROM sqlite_master WHERE type='index' AND name='speech_log_ref'").all()).toEqual([{ name: 'speech_log_ref' }])
    db.exec('PRAGMA user_version = 102')
    runMigrations(db, migrations)
    expect(db.query('SELECT COUNT(*) AS n FROM speech_log').get()).toEqual({ n: 2 })
  })
})

describe('v104 — 话题升格(T1):aliases / topic_entries / 新水位', () => {
  it('老话题原样留着,aliases 先填成只有它自己用的 tags;老水位不动、新水位从空开始;重放什么都不做', () => {
    const db = migratedTo(103)
    db.exec(`INSERT INTO threads(id,chat_id,title,summary,facets,tags,private,status,episodes,created_ts,last_active)
      VALUES('thr_a','c1','bx网络工具的产品架构','s','["task"]','["bx","产品开发"]',0,'active','[]','2026-01-01T00:00:00Z','2026-01-02T00:00:00Z'),
            ('thr_b','c1','坏行','','["task"]','not-json',0,'active','[]','2026-01-01T00:00:00Z','2026-01-02T00:00:00Z'),
            ('thr_c','c1','writter','','["task"]','["产品开发"]',0,'active','[]','2026-01-01T00:00:00Z','2026-01-02T00:00:00Z'),
            ('thr_d','c2','别的对话','','["task"]','["bx"]',0,'active','[]','2026-01-01T00:00:00Z','2026-01-02T00:00:00Z');
      INSERT INTO thread_extract_state(chat_id,extracted_to_ts) VALUES('c1','2026-11-05T01:01:04.643Z');`)
    runMigrations(db, migrations)
    expect(db.query('PRAGMA user_version').get()).toEqual({ user_version: migrations.length })
    expect(db.query("SELECT description FROM threads WHERE id='thr_a'").get()).toEqual({ description: 's' })
    expect(db.query('SELECT id,title,tags,aliases FROM threads ORDER BY id').all()).toEqual([
      { id: 'thr_a', title: 'bx网络工具的产品架构', tags: '["bx","产品开发"]', aliases: '["bx"]' },
      { id: 'thr_b', title: '坏行', tags: 'not-json', aliases: '[]' },
      { id: 'thr_c', title: 'writter', tags: '["产品开发"]', aliases: '[]' },
      { id: 'thr_d', title: '别的对话', tags: '["bx"]', aliases: '["bx"]' },
    ])
    expect(db.query('SELECT chat_id,extracted_to_ts,entries_to_ts,work_cursor,consolidated_to_ts FROM thread_extract_state').all())
      .toEqual([{ chat_id: 'c1', extracted_to_ts: '2026-11-05T01:01:04.643Z', entries_to_ts: null, work_cursor: 0, consolidated_to_ts: null }])
    db.exec(`INSERT INTO topic_entries(id,thread_id,kind,line,source,created_ts,updated_ts) VALUES('e1','thr_a','commitment','答应装 bx','chat','t','t')`)
    expect(() => db.exec(`INSERT INTO topic_entries(id,thread_id,kind,line,source,created_ts,updated_ts) VALUES('e2','thr_a','note','x','chat','t','t')`)).toThrow()
    expect(() => db.exec(`INSERT INTO topic_entries(id,thread_id,kind,line,source,created_ts,updated_ts) VALUES('e3','nope','fact','x','chat','t','t')`)).toThrow()
    db.exec(`UPDATE threads SET aliases='["bx","x"]' WHERE id='thr_a'`)
    db.exec('PRAGMA user_version = 103')
    runMigrations(db, migrations)
    expect(db.query("SELECT aliases FROM threads WHERE id='thr_a'").get()).toEqual({ aliases: '["bx","x"]' })
    expect(db.query('SELECT COUNT(*) AS n FROM topic_entries').get()).toEqual({ n: 1 })
  })
})

describe('v105 — matter_topics(T3)', () => {
  it('一件事可以挂几个话题、同一对只一行;话题删了跟着删;重放什么都不做', () => {
    const db = migratedTo(104)
    db.exec(`INSERT INTO threads(id,chat_id,title,summary,facets,tags,private,status,episodes,created_ts,last_active)
      VALUES('t1','c','bx','','["task"]','[]',0,'active','[]','x','x'),('t2','c','服务器','','["task"]','[]',0,'active','[]','x','x')`)
    runMigrations(db, migrations)
    db.exec(`INSERT INTO matter_topics(matter_id,thread_id,attached_ts) VALUES('m1','t1','x'),('m1','t2','x')`)
    expect(() => db.exec(`INSERT INTO matter_topics(matter_id,thread_id,attached_ts) VALUES('m1','t1','y')`)).toThrow()
    expect(() => db.exec(`INSERT INTO matter_topics(matter_id,thread_id,attached_ts) VALUES('m1','nope','y')`)).toThrow()
    db.exec(`DELETE FROM threads WHERE id='t1'`)
    expect(db.query('SELECT thread_id, written_back_cursor FROM matter_topics').all()).toEqual([{ thread_id: 't2', written_back_cursor: 0 }])
    db.exec('PRAGMA user_version = 104')
    runMigrations(db, migrations)
    expect(db.query('SELECT COUNT(*) AS n FROM matter_topics').get()).toEqual({ n: 1 })
  })
})

describe('v106 — topic bubbles', () => {
  it('从真 v105 升级不打开历史话题,可重放,版本准确', () => {
    const db = migratedTo(105)
    db.exec(`INSERT INTO threads(id,chat_id,title,summary,facets,tags,private,status,episodes,created_ts,last_active)
      VALUES('t1','owner','旧话题','','[]','[]',1,'active','[]','x','x')`)
    runMigrations(db, migrations)
    expect(db.query('PRAGMA user_version').get()).toEqual({ user_version: migrations.length })
    expect(db.query('SELECT * FROM topic_bubbles').all()).toEqual([])
    db.exec(`INSERT INTO topic_bubbles(thread_id) VALUES('t1')`)
    expect(db.query('SELECT state,activity_revision FROM topic_bubbles').get()).toEqual({ state: 'closed', activity_revision: 0 })
    db.exec('PRAGMA user_version=105')
    runMigrations(db, migrations)
    expect(db.query('SELECT COUNT(*) AS n FROM topic_bubbles').get()).toEqual({ n: 1 })
    db.close()
  })
})

it('v107 adds delivery evidence without inventing historical success; replay preserves it', () => {
  const db = migratedTo(106)
  try {
    db.query("INSERT INTO speech_log(at,kind,origin,chat_id,outcome,channel) VALUES(1,'letter','initiative','owner','allowed','wechat')").run()
    runMigrations(db, migrations)
    expect(db.query('SELECT spoken_at,delivery_state FROM speech_log').all()).toEqual([{ spoken_at: null, delivery_state: 'legacy_unknown' }])
    expect((db.query("PRAGMA index_list('speech_log')").all() as { name: string }[]).map(i => i.name)).toContain('speech_log_initiative_spoken')
    migrations[106]!(db)
    expect(db.query('SELECT spoken_at,delivery_state FROM speech_log').all()).toEqual([{ spoken_at: null, delivery_state: 'legacy_unknown' }])
  } finally { db.close() }
})

it('v108 preserves both S2 lanes and their retry fields when adding reservations', () => {
  const db = migratedTo(107)
  try {
    db.query("INSERT INTO speech_pending(id,lane,chat_id,kind,body,ref,created_at,next_at,attempts,first_failed_at,expires_at,status) VALUES('s','say','owner','sticker','body','sticker:a',10,20,2,11,100,'pending'),('p','push','owner','matter_report','{}','turn:a:1',12,22,3,13,200,'overflow')").run()
    const before = db.query('SELECT * FROM speech_pending ORDER BY id').all()
    runMigrations(db, migrations)
    expect(db.query('SELECT * FROM speech_pending ORDER BY id').all()).toEqual(before)
    migrations[107]!(db)
    expect(db.query('SELECT * FROM speech_pending ORDER BY id').all()).toEqual(before)
  } finally { db.close() }
})

describe('fresh migration commit budget', () => {
  it('builds the identical schema in at most five durable transactions', () => {
    const db = openSqlite(':memory:')
    const reference = openSqlite(':memory:')
    try {
      db.exec('PRAGMA foreign_keys=ON')
      reference.exec('PRAGMA foreign_keys=ON')
      let transactions = 0
      const transaction = db.transaction.bind(db)
      db.transaction = ((fn: () => unknown) => {
        transactions++
        return transaction(fn)
      }) as typeof db.transaction
      runMigrations(db, migrations)
      // Slow disks pay per commit, so count commits instead of wall time.
      expect(transactions).toBeLessThanOrEqual(5)
      for (const m of migrations) m(reference)
      const schema = "SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name"
      expect(db.query(schema).all()).toEqual(reference.query(schema).all())
      expect(db.query('PRAGMA user_version').get()).toEqual({ user_version: migrations.length })
      expect(db.query('PRAGMA foreign_key_check').all()).toEqual([])
      expect(db.query('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 })
    } finally { db.close(); reference.close() }
  })

  it('rolls back the whole fresh batch and retries from its durable version', () => {
    const db = openSqlite(':memory:')
    const list = [migrations[0]!, () => { throw new Error('interrupted') }]
    try {
      expect(() => runMigrations(db, list)).toThrow('interrupted')
      expect(db.query('PRAGMA user_version').get()).toEqual({ user_version: 0 })
      expect(db.query("SELECT name FROM sqlite_master WHERE name='sessions'").get()).toBeNull()
      runMigrations(db, migrations)
      expect(db.query('PRAGMA user_version').get()).toEqual({ user_version: migrations.length })
    } finally { db.close() }
  })

  it('keeps per-version commits for an existing schema even at version zero', () => {
    const db = openSqlite(':memory:')
    try {
      migrations[0]!(db)
      expect(() => runMigrations(db, [migrations[0]!, () => { throw new Error('interrupted') }])).toThrow('interrupted')
      expect(db.query('PRAGMA user_version').get()).toEqual({ user_version: 1 })
    } finally { db.close() }
  })
})

it('v110 upgrades v109 without changing speech history and replay preserves audit evidence', () => {
  const db = migratedTo(109)
  try {
    db.query("INSERT INTO speech_log(at,kind,origin,chat_id,outcome) VALUES(1,'letter','initiative','owner','allowed')").run()
    const before = db.query('SELECT * FROM speech_log').all()
    runMigrations(db, migrations)
    db.query("INSERT INTO speech_audit_events(at,source,chat_id,ref,outcome) VALUES(1,'letter','owner','letter:x','deferred')").run()
    db.query('INSERT INTO speech_audit_coverage VALUES(1,1)').run()
    migrations[109]!(db)
    expect(db.query('SELECT * FROM speech_log').all()).toEqual(before)
    expect(db.query('SELECT COUNT(*) AS n FROM speech_audit_events').get()).toEqual({ n: 1 })
    expect(db.query('SELECT started_at FROM speech_audit_coverage').get()).toEqual({ started_at: 1 })
  } finally { db.close() }
})


it('v111 preserves v110 topic history and replay preserves derived evidence',async()=>{
  const db=migratedTo(110)
  try {
    const raw=makeThreadsStore(db)
    const topic=await raw.create({chatId:'owner',title:'保留',summary:'原摘要',facets:['task'],tags:[],private:false,episodes:[]})
    const original=await raw.addEntry({threadId:topic,kind:'fact',line:'原条目'})
    const before={threads:db.query('SELECT * FROM threads').all(),entries:db.query('SELECT * FROM topic_entries').all()}
    runMigrations(db,migrations)
    expect(db.query('SELECT * FROM threads').all()).toEqual(before.threads)
    expect(db.query('SELECT * FROM topic_entries').all()).toEqual(before.entries)
    expect(db.query('SELECT * FROM topic_entry_sources').all()).toEqual([])
    const derived=await raw.addEntry({threadId:topic,kind:'fact',line:'派生条目',derivedFrom:[original]})
    migrations[110]!(db)
    expect(db.query('SELECT * FROM topic_entry_sources').all()).toEqual([{entry_id:derived,source_id:original}])
    expect(db.query('PRAGMA foreign_key_check').all()).toEqual([])
  } finally {db.close()}
})


it('v112 upgrades a real v110 database without changing old work or topic data',()=>{
  const db=migratedTo(110)
  try{
    db.query("INSERT INTO matters(id,kind,title,owner_chat_id,created_at,updated_at) VALUES('12345678','task','旧事','owner',1,2)").run()
    db.query("INSERT INTO matter_sessions VALUES('12345678','codex','old-session','main',1)").run()
    const before=db.query('SELECT * FROM matters').all(),sessions=db.query('SELECT * FROM matter_sessions').all()
    runMigrations(db,migrations.slice(0,112))
    expect(db.query('PRAGMA user_version').get()).toEqual({user_version:112})
    expect(db.query('SELECT * FROM matters').all()).toEqual(before)
    expect(db.query('SELECT * FROM matter_sessions').all()).toEqual(sessions)
    expect(db.query('SELECT * FROM matter_notes').all()).toEqual([])
    expect(db.query('SELECT * FROM matter_agents').all()).toEqual([])
    migrations[111]!(db)
    expect(db.query('PRAGMA foreign_key_check').all()).toEqual([])
  }finally{db.close()}
})

it('v113 only adds approved relay plans and ordered legs, preserves v112 data and replays safely',()=>{
  const db=migratedTo(112)
  try{
    db.query("INSERT INTO matters(id,kind,title,owner_chat_id,created_at,updated_at) VALUES('12345678','task','旧事','owner',1,2)").run()
    const before=db.query('SELECT * FROM matters').all()
    runMigrations(db,migrations)
    expect(db.query("SELECT name FROM sqlite_master WHERE name IN ('matter_plans','matter_plan_legs') ORDER BY name").all()).toEqual([{name:'matter_plan_legs'},{name:'matter_plans'}])
    db.query("INSERT INTO matter_plans VALUES('12345678','approved',3,3)").run()
    db.query("INSERT INTO matter_plan_legs VALUES('12345678',1,'codex','先做','running','run-1',0,NULL)").run()
    expect(()=>db.query("INSERT INTO matter_plan_legs VALUES('12345678',1,'claude','重复','pending',NULL,0,NULL)").run()).toThrow()
    expect(()=>db.query("INSERT INTO matter_plan_legs VALUES('12345678',7,'claude','越界','pending',NULL,0,NULL)").run()).toThrow()
    expect(()=>db.query("UPDATE matter_plan_legs SET state='done'").run()).toThrow()
    expect(()=>db.query("UPDATE matter_plans SET state='proposed'").run()).toThrow()
    expect(db.query('SELECT * FROM matters').all()).toEqual(before)
    migrations[112]!(db)
    expect(db.query('SELECT run_id FROM matter_plan_legs').all()).toEqual([{run_id:'run-1'}])
    db.query("DELETE FROM matters WHERE id='12345678'").run()
    expect(db.query('SELECT * FROM matter_plans').all()).toEqual([])
    expect(db.query('SELECT * FROM matter_plan_legs').all()).toEqual([])
    expect(db.query('PRAGMA foreign_key_check').all()).toEqual([])
  }finally{db.close()}
})

it('v116 从真实 v115 升级，唯一活跃关系与重放不改变历史',()=>{
  const db=migratedTo(115)
  try{
    db.query("INSERT INTO matters(id,kind,title,state,owner_chat_id,created_at,updated_at) VALUES('11111111','terminal','source','open','owner',1,1),('22222222','task','target','open','owner',1,1)").run()
    runMigrations(db,migrations)
    const insert=(id:string,gen:number)=>db.query('INSERT INTO terminal_participations(id,matter_id,session_id,source_matter_id,run_id,generation,author,attached_at) VALUES(?,?,?,?,?,?,?,?)').run(id,'22222222','full-session-id','11111111',id,gen,'claude',1)
    insert('p1',1)
    expect(()=>insert('p2',2)).toThrow()
    db.query('UPDATE terminal_participations SET detached_at=2 WHERE id=?').run('p1')
    insert('p2',2)
    migrations[115]!(db)
    expect(db.query('SELECT id,generation,detached_at FROM terminal_participations ORDER BY generation').all()).toEqual([{id:'p1',generation:1,detached_at:2},{id:'p2',generation:2,detached_at:null}])
    expect(db.query('PRAGMA foreign_key_check').all()).toEqual([])
  }finally{db.close()}
})

it.each([0, 118])('creates the notebook tables when migrating from version %i', version => {
  const db = migratedTo(version)
  try {
    runMigrations(db, migrations)
    expect(db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'notebook_%' ORDER BY name").all())
      .toEqual([{ name: 'notebook_deleted_writes' }, { name: 'notebook_deletions' }, { name: 'notebook_entries' }, { name: 'notebook_settings' }])
  } finally { db.close() }
})

it('adds strict map placements when upgrading a real v119 database', () => {
  const db = migratedTo(119)
  try {
    const table = () => db.query("SELECT name, strict FROM pragma_table_list WHERE name='place_map_pins'").get()
    expect(table()).toBeNull()
    runMigrations(db, migrations)
    expect(table()).toEqual({ name:'place_map_pins', strict:1 })
    expect(db.query('PRAGMA user_version').get()).toEqual({ user_version:migrations.length })
    const insert = db.query("INSERT INTO place_map_pins VALUES ('p:test','e:entry',?,?)")
    expect(() => insert.run('unknown', '2026-11-21')).toThrow()
    insert.run('open', '2026-11-21')
    expect(() => insert.run('done', '2026-11-22')).toThrow()
  } finally { db.close() }
})

it('adds one strict outline row per place when upgrading a real v120 database', () => {
  const db = migratedTo(120)
  try {
    const table = () => db.query("SELECT name, strict FROM pragma_table_list WHERE name='place_outlines'").get()
    expect(table()).toBeNull()
    db.query("INSERT INTO place_map_pins VALUES ('p:test','e:old','done','2026-11-21')").run()
    runMigrations(db, migrations)
    expect(table()).toEqual({ name:'place_outlines', strict:1 })
    expect(db.query('PRAGMA user_version').get()).toEqual({ user_version:migrations.length })
    expect(db.query('SELECT branch FROM place_map_pins').get()).toEqual({branch:'done'})
    const add = db.query("INSERT INTO place_outlines(place_key,state,fingerprint,started_ts) VALUES ('p:test',?,'test','2026-11-21')")
    expect(() => add.run('unknown')).toThrow()
    add.run('running')
    expect(() => add.run('ready')).toThrow()
    expect(db.query('SELECT result_json, call_day, error, finished_ts FROM place_outlines').get()).toEqual({
      result_json:'', call_day:'', error:'', finished_ts:'',
    })
  } finally { db.close() }
})

it('adds the strict recap table after v121 and removes its row when the session is pruned', () => {
  const db = migratedTo(121)
  try {
    const table = () => db.query("SELECT name, strict FROM pragma_table_list WHERE name='terminal_recaps'").get()
    expect(table()).toBeNull()
    db.query("INSERT INTO cli_sessions(session_id,source,cwd,last_event_at,created_at) VALUES('recap','codex','/work/fixture',1,1)").run()
    runMigrations(db, migrations)
    expect(table()).toEqual({ name: 'terminal_recaps', strict: 1 })
    expect(db.query('PRAGMA user_version').get()).toEqual({ user_version: migrations.length })
    expect(() => db.query("INSERT INTO terminal_recaps(session_id,source) VALUES('recap','unknown')").run()).toThrow()
    db.query("INSERT INTO terminal_recaps(session_id) VALUES('recap')").run()
    expect(db.query('SELECT text,call_day,call_count FROM terminal_recaps').get()).toEqual({ text: null, call_day: '', call_count: 0 })
    db.query("DELETE FROM cli_sessions WHERE session_id='recap'").run()
    expect(db.query('SELECT 1 FROM terminal_recaps').get()).toBeNull()
  } finally { db.close() }
})

it('v123 adds nullable terminal location to existing sessions and can be replayed', () => {
  const db = migratedTo(122)
  try {
    db.exec("INSERT INTO cli_sessions(session_id,source,cwd,last_event_at,created_at) VALUES('old','claude','/work',42,1)")
    runMigrations(db, migrations)
    expect(db.query('PRAGMA user_version').get()).toEqual({ user_version: migrations.length })
    expect(db.query("SELECT cwd,terminal_json FROM cli_sessions WHERE session_id='old'").get()).toEqual({ cwd: '/work', terminal_json: null })
    migrations[122]!(db)
    expect(db.query("SELECT COUNT(*) AS count FROM pragma_table_info('cli_sessions') WHERE name='terminal_json'").get()).toEqual({ count: 1 })
    const empty = openSqlite(':memory:') as unknown as Db
    try { expect(() => migrations[122]!(empty)).not.toThrow() } finally { empty.close() }
  } finally { db.close() }
})

it('v124 adds parallel members without changing a v123 sequential plan',()=>{
  const db=migratedTo(123)
  try{
    db.exec(`INSERT INTO matters(id,kind,title,owner_chat_id,created_at,updated_at) VALUES
      ('12345678','task','旧事','owner',1,2),('87654321','task','一版','owner',1,2);
      INSERT INTO matter_plans VALUES('12345678','approved',3,3);
      INSERT INTO matter_plan_legs VALUES('12345678',1,'codex','先做','running','run-1',0,NULL);`)
    const before=db.query('SELECT * FROM matter_plan_legs').all()
    runMigrations(db,migrations)
    expect(db.query('SELECT * FROM matter_plan_legs').all()).toEqual(before)
    expect(db.query('SELECT * FROM matter_plan_candidates').all()).toEqual([])
    const insert=db.query(`INSERT INTO matter_plan_candidates(matter_id,position,ordinal,executor,task_id,run_id,status,chosen) VALUES
      ('12345678',?,?,'codex',?,?,'completed',?)`)
    insert.run(1,1,'87654321','candidate-1',1)
    expect(()=>insert.run(1,2,null,null,1)).toThrow()
    expect(()=>insert.run(2,1,null,null,0)).toThrow()
    expect(()=>insert.run(1,4,null,null,0)).toThrow()
    db.exec(`INSERT INTO matter_plan_comparisons(matter_id,position,text) VALUES('12345678',1,'对照');
      INSERT INTO matter_plan_choice_receipts VALUES('receipt-1','hash','87654321','已合回');`)
    migrations[123]!(db)
    expect(db.query('SELECT task_id,run_id FROM matter_plan_candidates').all()).toEqual([{task_id:'87654321',run_id:'candidate-1'}])
    expect(db.query('SELECT revision,text,enqueued,dispatch_pending FROM matter_plan_comparisons').all()).toEqual([{revision:1,text:'对照',enqueued:0,dispatch_pending:0}])
    expect(db.query('SELECT task_id,reply FROM matter_plan_choice_receipts').all()).toEqual([{task_id:'87654321',reply:'已合回'}])
    db.exec("DELETE FROM matters WHERE id='87654321'")
    expect(db.query('SELECT task_id FROM matter_plan_candidates').all()).toEqual([{task_id:null}])
    db.exec("DELETE FROM matters WHERE id='12345678'")
    expect(db.query('SELECT * FROM matter_plan_candidates').all()).toEqual([])
    expect(db.query('SELECT * FROM matter_plan_comparisons').all()).toEqual([])
    expect(db.query('PRAGMA foreign_key_check').all()).toEqual([])
  }finally{db.close()}
})

it('v125 adds an empty phone join ledger to an existing database', () => {
  const db = migratedTo(124)
  try {
    runMigrations(db, migrations)
    expect(db.query('PRAGMA user_version').get()).toEqual({ user_version: migrations.length })
    expect(db.query('SELECT account_id, request_id, request_hash, check_code, used_at, expires_at FROM phone_join_seen').all()).toEqual([])
  } finally { db.close() }
})

it('v126 keeps existing notebook rows, references and row order, and can be replayed', () => {
  const db = migratedTo(125)
  try {
    db.exec(`INSERT INTO notebook_entries (id, author, body, created_at, ref_id, struck_at, origin, client_id) VALUES
      ('line', 'owner', 'old note', 1, NULL, 2, 'app', 'queued'),
      ('reply', 'cc', 'old reply', 3, 'line', NULL, 'desktop', NULL)`)
    const read = () => db.query('SELECT rowid, * FROM notebook_entries ORDER BY rowid').all()
    const before = read()
    runMigrations(db, migrations)
    expect(read()).toEqual(before)
    expect(db.query('SELECT * FROM notebook_deleted_writes').all()).toEqual([])
    expect(db.query('PRAGMA foreign_key_check').all()).toEqual([])
    migrations[125]!(db)
    expect(read()).toEqual(before)
  } finally { db.close() }
})

it('v127 replays v126 write IDs into deletion sync without touching surviving entries', () => {
  const db = migratedTo(126)
  try {
    db.exec(`INSERT INTO notebook_deleted_writes VALUES ('offline-write');
      INSERT INTO notebook_entries (id, author, body, created_at, origin) VALUES ('survivor', 'owner', 'present', 1, 'app');`)
    runMigrations(db, migrations)
    migrations[126]!(db)
    expect(db.query('SELECT id, client_id FROM notebook_deletions').all()).toEqual([{ id: null, client_id: 'offline-write' }])
    expect(db.query('SELECT id, body FROM notebook_entries').all()).toEqual([{ id: 'survivor', body: 'present' }])
  } finally { db.close() }
})

it('v128 adds empty standing goals without promoting existing matters', () => {
  const db = migratedTo(127)
  try {
    db.query("INSERT INTO matters(id,kind,title,owner_chat_id,created_at,updated_at) VALUES('deadbeef','task','旧事项','owner',1,2)").run()
    runMigrations(db,migrations)
    expect(db.query('SELECT id,title FROM matters WHERE id=?').get('deadbeef')).toEqual({id:'deadbeef',title:'旧事项'})
    expect(db.query('SELECT * FROM standing_goals').all()).toEqual([])
    expect(db.query('SELECT * FROM standing_goal_rounds').all()).toEqual([])
    expect(db.query('PRAGMA foreign_key_check').all()).toEqual([])
  } finally { db.close() }
})

it('v129 preserves existing goal rounds without giving them a pending request or grant', () => {
  const db = migratedTo(128)
  try {
    db.exec(`INSERT INTO matters(id,kind,title,owner_chat_id,created_at,updated_at) VALUES('cafefeed','task','旧目标','owner',1,2);
      INSERT INTO standing_goals(id,matter_id,owner,source,original,definition,project_id,project_path,time_zone,next_at,updated_at)
      VALUES(1,'cafefeed','owner','desktop','改首页','{}','repo','/repo','UTC',0,0);
      INSERT INTO standing_goal_rounds(request_id,goal_id,version,sequence,day,machine_day,reserved_ms,started_at,settled_at,outcome,receipt)
      VALUES('old-round',1,1,1,'2026-11-30','2026-11-30',1,1,2,'decision','old receipt');`)
    runMigrations(db,migrations)
    migrations[128]!(db)
    expect(db.query('SELECT request_id,receipt,decision,approved_version,consumed_by FROM standing_goal_rounds').all()).toEqual([
      {request_id:'old-round',receipt:'old receipt',decision:null,approved_version:null,consumed_by:null},
    ])
  } finally { db.close() }
})

describe('migration v137 — 找回登记被清掉的终端会话', () => {
  const lost = () => {
    const db = migratedTo(136)
    let cursor = 0
    const matter = (id: string, session: string, path: string, turns: Array<{ executor: string; policy: object }>) => {
      db.query("INSERT INTO matters(id,kind,initiator,title,project_path,state,created_at,updated_at,origin_surface) VALUES(?,'terminal','owner',?,?,'done',1,9,'cli')").run(id, id, path)
      db.query("INSERT INTO matter_bindings(matter_id,surface,surface_key,last_seen_at) VALUES(?,'cli',?,9)").run(id, session)
      turns.forEach((t, i) => db.query("INSERT INTO matter_turns(id,matter_id,seq,run_id,executor,status,policy_json,started_at,cursor) VALUES(?,?,?,?,?,'completed',?,1,?)").run(`${id}-${i}`, id, i + 1, `${id}-${i}`, t.executor, JSON.stringify(t.policy), ++cursor))
    }
    return { db, matter }
  }
  const rows = (db: Db) => db.query('SELECT session_id,source,cwd,machine,origin_agent,last_event_at,created_at FROM cli_sessions ORDER BY session_id').all()

  it('照那件事记着的补回来:本机的、主人另一台电脑的;说不清的不补;已经有的不动', () => {
    const { db, matter } = lost()
    matter('m1', 's1', '/p', [{ executor: 'claude', policy: { cwd: '/old' } }, { executor: 'codex', policy: { cwd: '/p/sub', machine: 'mac' } }])
    matter('m2', 's2', '/.cc-computers/at/x', [{ executor: 'claude', policy: { machine: '笔记本', originAgent: 'hand' } }])
    db.query("INSERT INTO followed_matters(matter_id,hand_id,computer) VALUES('m2','hand','笔记本')").run()
    matter('m3', 's3', '/p', [])
    matter('m4', 's4', '/p', [{ executor: 'claude', policy: {} }])
    db.query("INSERT INTO cli_sessions(session_id,source,cwd,last_event_at,created_at) VALUES('s4','codex','/kept',5,5)").run()
    matter('m5', 's5', '/p', [{ executor: 'claude', policy: {} }])
    db.query("INSERT INTO matter_bindings(matter_id,surface,surface_key,last_seen_at) VALUES('m5','cli','s6',9)").run()
    runMigrations(db, migrations)
    expect(rows(db)).toEqual([
      { session_id: 's1', source: 'codex', cwd: '/p/sub', machine: 'mac', origin_agent: null, last_event_at: 9, created_at: 1 },
      { session_id: 's2', source: 'claude', cwd: '/.cc-computers/at/x', machine: '笔记本', origin_agent: 'hand', last_event_at: 9, created_at: 1 },
      { session_id: 's4', source: 'codex', cwd: '/kept', machine: null, origin_agent: null, last_event_at: 5, created_at: 5 },
    ])
  })
})
