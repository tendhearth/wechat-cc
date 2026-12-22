/**
 * Migration smoke test — populates a fake state dir with every legacy
 * file format we ever shipped, then constructs each SQLite-backed store
 * with `migrateFromFile` pointing at it and asserts:
 *
 *   1. All 7 legacy files are renamed to `*.migrated` after first
 *      construction.
 *   2. The SQLite db has the expected rows for each store (counts +
 *      sample reads through the public API).
 *   3. The 7 schema tables all exist (PRAGMA user_version = 9 — v9
 *      adds identity columns to conversations without changing the table set).
 *   4. Re-constructing the same stores against the same db is a no-op
 *      (idempotent — the rename leaves no source to re-import).
 *
 * This is the "before-release" check we promised in PR #13's release
 * note. Per-store unit tests cover individual migration paths in
 * isolation; this test exercises the cross-store wiring an upgrading
 * user actually hits on first daemon boot.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { migrations, openTestDb, type Db } from './db'
import { makeSessionStateStore } from '../adapters/store/session-state'
import { makeSessionStore } from '../adapters/store/session-store'
import { makeConversationStore } from '../adapters/store/conversation-store'
import { makeActivityStore } from '../daemon/activity/store'
import { makeMilestonesStore } from '../daemon/milestones/store'
import { makeObservationsStore } from '../daemon/observations/store'
import { makeEventsStore } from '../daemon/events/store'

interface ChatFixture {
  chatId: string
  events: number
  observations: number
  milestones: number
  activityDays: number
}

const CHAT_A: ChatFixture = { chatId: 'chat_a', events: 3, observations: 2, milestones: 1, activityDays: 4 }
const CHAT_B: ChatFixture = { chatId: 'chat_b', events: 1, observations: 1, milestones: 0, activityDays: 2 }

describe('full state-dir migration — upgrading-user smoke', () => {
  let stateDir: string
  let db: Db

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), 'wechat-state-mig-'))
    fixtureLegacyFiles(stateDir, [CHAT_A, CHAT_B])
    // In-memory db: no .db-wal / .db-shm files to leak Windows handles
    // (Windows file locking treats those as busy after `db.close()` for
    // a few ms, racing rmSync). The migration logic only reads JSON
    // from disk and writes into the db — the db itself doesn't need
    // to be a real file for this test.
    db = openTestDb()
  })

  afterEach(() => {
    db.close()
    rmSync(stateDir, { recursive: true, force: true })
  })

  it('opens a fresh db with every current migration and the expected tables', () => {
    const v = (db.query('PRAGMA user_version').get() as { user_version: number }).user_version
    // v14 (dialogue real data): messages / threads / thread_extract_state tables added;
    // events.kind widened with 'threads_extracted'.
    // v15 (turn observability): turn_records table added.
    // v16 (sleep/wake dedup): handled_messages table added.
    // v17 (poison-message bound): message_attempts table added.
    // v18 (connection heartbeat): per-account last-successful-poll timestamp table added.
    // v19 (agent-social 觅食台 state): social_seek + social_echo tables added.
    // v20 (async foraging spine): social_echo reveal columns + social_pledge table added.
    // v21 (forwarding hop): social_echo relay columns + social_relay + social_seen_intent tables added.
    // v22 (匿名笔友通道 A): penpal_channel + penpal_letter tables + social_relay handle columns added.
    // v23 (mailbox plumbing B, additive): penpal_channel gains a nullable peer_mailbox column
    // (no new tables — the set below is unchanged from v22).
    // v24 (派心愿 propose→confirm, P4): social_seek gains nullable redacted_topic /
    // redacted_city columns (no new tables — the set below is unchanged from v22).
    // v25 (async discovery): social_seen_intent gains a nullable origin_agent_id column
    // (no new tables — the set below is unchanged from v24).
    // v26-v28 (customer review): tasks/evidence, completed-elsewhere feedback,
    // and safe analysis coverage metadata.
    // v29 (reminders): per-chat reminders with minute-precise due times.
    // v30 (cross-session FTS): session_turns_fts (FTS5 virtual table + its
    // five shadow tables) + session_fts_state incremental watermark.
    // v31 (config-surface audit): events.kind CHECK widened with
    // 'config_changed' — no new tables.
    // v32 (揭晓送达): social_echo / social_pledge 各加一列
    // self_reveal_delivered_at — no new tables.
    // v33 (明信片欠账): social_pledge 加 echo_blurb / echo_degree /
    // echo_queued_at / echo_delivered_at — no new tables.
    // v34 (介绍人欠账): social_relay 加 echo_* 四列 + upstream/downstream_completed_at
    // — no new tables.
    // v35 (工具可见性): turn_records 加 tool_calls — no new tables.
    // v36 (打猎战利品): hunt_catch table added.
    // v37 (串门见闻): hunt_catch 加 kind — no new tables.
    // v38 (明信片): hunt_catch 加 image_svg — no new tables.
    // v39 (社交信封): penpal_letter 加 kind / payload — no new tables.
    // v40 (伙伴日志): hunt_catch 改名 journal — table set changes, count doesn't.
    // v41 (reminders 自愈): 补齐旧六月 schema 缺失的重试列 — no new tables.
    // v42 (Atelier 分支碰撞自愈): 补齐被跳过的 turn_records.tool_calls — no new tables.
    // v43 (旧社交表退役): 删除 social_seek / social_echo / social_pledge / social_relay / social_seen_intent.
    // v44 (per-chat model pin): conversations gains a nullable mode_model column — no new tables.
    // v46–49: tasks/artifacts, archive state, native sources and recorded handoffs.
    // v50: durable in-flight supplements, retained as unsent after restart.
    // v51–53: ordered activity, control receipts and task attachments.
    // v54: accepted per-run execution choices and native observations.
    // v55–58: creation receipts, WeChat notices, artifact deliveries and API transcripts.
    // v59: backfills the request_event_id column v49 never added to existing databases.
    // v60: matters(一件事)+ bindings + sessions,workbench_tasks.matter_id 回填。
    // v61: seq 列(实时事件流)
    // v62: workbench_review_marks(逐文件审阅标记)
    // v106: topic bubble tables; v107–108 add delivery evidence and rebuild speech_pending
    // in place, so the exact table list below includes T4a and no S4 temporary tables.
    // 断言总条数不写死字面量——每加一条迁移这里就得跟着改一次,而"这一版该有
    // 多少条"这件事已经由 migration-order.test.ts 的指纹锁看着了(那个锁最后
    // 一条断言就是 Math.max(...locked) === migrations.length),这里重复一遍
    // 只是重复且会腐烂,跟 db.test.ts 四处 toBe(migrations.length) 的写法一致。
    expect(v).toBe(migrations.length)
    const tables = db.query("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>
    // v65(投递队列,matter_report_outbox)加了这一版唯一的新表,它的 id 列是
    // AUTOINCREMENT,SQLite 因此也会自建 sqlite_sequence——这两个同样是三条
    // 迁移加完之后漏改的(跟上面 v 的字面量是同一处腐烂,一起修)。
    expect(tables.map(t => t.name)).toEqual([
      'a2a_events', 'activity', 'cli_sessions', 'connection_heartbeat', 'conversation_work_references', 'conversations', 'customer_review_analysis_issues', 'customer_review_evidence',
      'customer_review_feedback', 'customer_review_items', 'customer_reviews', 'events', 'folder_topic_refusals', 'folder_topics', 'follow_source', 'followed_matters', 'followed_project_memory', 'handled_messages', 'journal', 'kept_local', 'knowledge_extraction_state', 'knowledge_judge_state', 'matter_agents', 'matter_bindings', 'matter_items', 'matter_log_cursor', 'matter_notes', 'matter_plan_candidates', 'matter_plan_choice_receipts', 'matter_plan_comparisons', 'matter_plan_legs', 'matter_plans', 'matter_report_outbox', 'matter_say_receipts', 'matter_sessions', 'matter_shares', 'matter_talk', 'matter_topics', 'matter_turns', 'matters', 'memory_derived', 'memory_exports', 'memory_fact_events', 'memory_facts', 'memory_import', 'memory_source_revisions', 'message_attempts', 'messages',
      'milestones', 'notebook_deleted_writes', 'notebook_deletions', 'notebook_entries', 'notebook_settings', 'observations', 'openai_chat_sessions', 'own_computers', 'pending_cards', 'penpal_channel', 'penpal_letter', 'permission_decisions', 'phone_join_seen', 'place_map_pins', 'place_merges', 'place_outlines', 'place_questions', 'places', 'project_fingerprints', 'reminders', 'session_fts_state', 'session_state',
      'session_turns_fts', 'session_turns_fts_config', 'session_turns_fts_content', 'session_turns_fts_data',
      'session_turns_fts_docsize', 'session_turns_fts_idx',
      'sessions', 'speech_audit_coverage', 'speech_audit_events', 'speech_log', 'speech_pending', 'sqlite_sequence', 'standing_goal_operations', 'standing_goal_rounds', 'standing_goals', 'terminal_participations', 'terminal_reads', 'terminal_recaps', 'thread_extract_state', 'threads', 'topic_bubble_requests', 'topic_bubble_revisions', 'topic_bubbles', 'topic_entries', 'topic_entry_sources', 'topic_merge_aliases', 'topic_merge_refusals', 'topic_merges', 'topic_recall_refs', 'topic_renames',
      'workbench_api_sessions', 'workbench_artifact_deliveries', 'workbench_artifacts', 'workbench_attachment_uploads', 'workbench_attachments', 'workbench_control_receipts',
      'workbench_creation_receipts', 'workbench_entry_requests', 'workbench_goals', 'workbench_handoffs', 'workbench_live_inputs', 'workbench_projects', 'workbench_review_comments', 'workbench_review_hunks', 'workbench_review_marks', 'workbench_rewinds', 'workbench_script_approvals',
      'workbench_sources', 'workbench_tasks', 'workbench_wechat_notice_intents', 'workbench_wechat_notices', 'workbench_wechat_subscriptions', 'workbench_worktrees',
    ])
  })

  it('conversations table has user_id, account_id, last_user_name columns (v9)', () => {
    const cols = db.query("PRAGMA table_info('conversations')").all() as Array<{ name: string }>
    const names = cols.map(c => c.name)
    expect(names).toContain('user_id')
    expect(names).toContain('account_id')
    expect(names).toContain('last_user_name')
  })

  it('migrates session_state.json + sessions.json + conversations.json on first store construction', () => {
    const sessionState = makeSessionStateStore(db, { migrateFromFile: join(stateDir, 'session-state.json') })
    const sessions = makeSessionStore(db, { migrateFromFile: join(stateDir, 'sessions.json') })
    const conversations = makeConversationStore(db, { migrateFromFile: join(stateDir, 'conversations.json') })

    // session_state — 2 expired bots from the fixture.
    expect(sessionState.listExpired()).toHaveLength(2)
    const botA = sessionState.listExpired().find(b => b.id === 'bot-A')
    expect(botA?.last_reason).toBe('errcode=-14')

    // sessions — composite (alias, provider, chat_id) PK; legacy JSON has
    // no chat_id field, so migrated rows land under chat_id='_legacy'.
    // The fixture has 2 aliases:
    //   compass: claude session
    //   mobile:  codex session
    expect(sessions.get({ alias: 'compass', provider: 'claude', chatId: '_legacy' })?.session_id).toBe('sid-claude-1')
    expect(sessions.get({ alias: 'mobile', provider: 'codex', chatId: '_legacy' })?.session_id).toBe('sid-codex-1')
    expect(sessions.get({ alias: 'compass', provider: 'claude', chatId: '_legacy' })?.provider).toBe('claude')

    // conversations — 3 chats, 3 modes.
    expect(conversations.get(CHAT_A.chatId)?.mode).toEqual({ kind: 'solo', provider: 'claude' })
    expect(conversations.get(CHAT_B.chatId)?.mode).toEqual({ kind: 'parallel' })
    expect(conversations.get('chat_pt')?.mode).toEqual({ kind: 'primary_tool', primary: 'codex' })

    // All 3 top-level files are now .migrated.
    for (const fname of ['session-state.json', 'sessions.json', 'conversations.json']) {
      expect(existsSync(join(stateDir, fname))).toBe(false)
      expect(existsSync(join(stateDir, `${fname}.migrated`))).toBe(true)
    }
  })

  it('migrates per-chat jsonls (events / observations / milestones / activity) on first store construction', async () => {
    for (const chat of [CHAT_A, CHAT_B]) {
      const memRoot = join(stateDir, 'memory')
      const events = makeEventsStore(db, chat.chatId, { migrateFromFile: join(memRoot, chat.chatId, 'events.jsonl') })
      const observations = makeObservationsStore(db, chat.chatId, {
        ttlDays: 365_000,  // wide window so fixture rows aren't TTL-filtered
        migrateFromFile: join(memRoot, chat.chatId, 'observations.jsonl'),
      })
      const milestones = makeMilestonesStore(db, chat.chatId, { migrateFromFile: join(memRoot, chat.chatId, 'milestones.jsonl') })
      const activity = makeActivityStore(db, chat.chatId, { migrateFromFile: join(memRoot, chat.chatId, 'activity.jsonl') })

      expect(await events.list()).toHaveLength(chat.events)
      expect(await observations.listActive()).toHaveLength(chat.observations)
      expect(await milestones.list()).toHaveLength(chat.milestones)
      // Activity uses recentDays; pass a wide window since the fixture
      // dates are pinned to 2026-04 and the test runs in CI months later.
      expect(await activity.recentDays(365_000)).toHaveLength(chat.activityDays)

      // Each chat's 4 jsonls are now .migrated.
      for (const fname of ['events.jsonl', 'observations.jsonl', 'milestones.jsonl', 'activity.jsonl']) {
        const path = join(memRoot, chat.chatId, fname)
        expect(existsSync(path)).toBe(false)
        expect(existsSync(`${path}.migrated`)).toBe(true)
      }
    }
  })

  it('isolates per-chat data — chat_a events do not leak into chat_b reads', async () => {
    const memRoot = join(stateDir, 'memory')
    const eventsA = makeEventsStore(db, CHAT_A.chatId, { migrateFromFile: join(memRoot, CHAT_A.chatId, 'events.jsonl') })
    const eventsB = makeEventsStore(db, CHAT_B.chatId, { migrateFromFile: join(memRoot, CHAT_B.chatId, 'events.jsonl') })
    const a = await eventsA.list()
    const b = await eventsB.list()
    expect(a.map(e => e.id).every(id => id.startsWith('evt_a_'))).toBe(true)
    expect(b.map(e => e.id).every(id => id.startsWith('evt_b_'))).toBe(true)
    expect(a).toHaveLength(CHAT_A.events)
    expect(b).toHaveLength(CHAT_B.events)
  })

  it('is idempotent — second store construction is a no-op', async () => {
    // First pass: migrate everything.
    makeSessionStateStore(db, { migrateFromFile: join(stateDir, 'session-state.json') })
    makeSessionStore(db, { migrateFromFile: join(stateDir, 'sessions.json') })
    makeConversationStore(db, { migrateFromFile: join(stateDir, 'conversations.json') })
    for (const chat of [CHAT_A, CHAT_B]) {
      const memRoot = join(stateDir, 'memory')
      makeEventsStore(db, chat.chatId, { migrateFromFile: join(memRoot, chat.chatId, 'events.jsonl') })
      makeObservationsStore(db, chat.chatId, { migrateFromFile: join(memRoot, chat.chatId, 'observations.jsonl') })
      makeMilestonesStore(db, chat.chatId, { migrateFromFile: join(memRoot, chat.chatId, 'milestones.jsonl') })
      makeActivityStore(db, chat.chatId, { migrateFromFile: join(memRoot, chat.chatId, 'activity.jsonl') })
    }
    const beforeRowCounts = countAllRows(db)

    // Second pass: re-construct with the same options. All legacy files
    // are already renamed to .migrated, so the existsSync gate inside
    // each store's maybeImportLegacy returns early. No duplicate rows.
    makeSessionStateStore(db, { migrateFromFile: join(stateDir, 'session-state.json') })
    makeSessionStore(db, { migrateFromFile: join(stateDir, 'sessions.json') })
    makeConversationStore(db, { migrateFromFile: join(stateDir, 'conversations.json') })
    for (const chat of [CHAT_A, CHAT_B]) {
      const memRoot = join(stateDir, 'memory')
      makeEventsStore(db, chat.chatId, { migrateFromFile: join(memRoot, chat.chatId, 'events.jsonl') })
      makeObservationsStore(db, chat.chatId, { migrateFromFile: join(memRoot, chat.chatId, 'observations.jsonl') })
      makeMilestonesStore(db, chat.chatId, { migrateFromFile: join(memRoot, chat.chatId, 'milestones.jsonl') })
      makeActivityStore(db, chat.chatId, { migrateFromFile: join(memRoot, chat.chatId, 'activity.jsonl') })
    }
    const afterRowCounts = countAllRows(db)

    expect(afterRowCounts).toEqual(beforeRowCounts)
  })

  it('preserves a corrupt JSON file (no rename) so a fixer can inspect it', () => {
    const file = join(stateDir, 'session-state.json')
    writeFileSync(file, '{not valid json')
    const sessionState = makeSessionStateStore(db, { migrateFromFile: file })
    expect(sessionState.listExpired()).toEqual([])
    // Corrupt file is preserved — same posture as the per-store unit
    // tests cover individually, but worth exercising at the cross-
    // store level too because that's what an upgrading user with one
    // bad file actually hits.
    expect(existsSync(file)).toBe(true)
    expect(existsSync(`${file}.migrated`)).toBe(false)
  })
})

// ── fixture builders ─────────────────────────────────────────────────

function fixtureLegacyFiles(stateDir: string, chats: ChatFixture[]): void {
  // Top-level: session-state.json
  writeFileSync(
    join(stateDir, 'session-state.json'),
    JSON.stringify({
      version: 1,
      bots: {
        'bot-A': { status: 'expired', first_seen_expired_at: '2026-04-01T00:00:00.000Z', last_reason: 'errcode=-14' },
        'bot-B': { status: 'expired', first_seen_expired_at: '2026-04-02T00:00:00.000Z' },
      },
    }),
  )

  // Top-level: sessions.json — alias × provider.
  writeFileSync(
    join(stateDir, 'sessions.json'),
    JSON.stringify({
      version: 1,
      sessions: {
        compass: { session_id: 'sid-claude-1', last_used_at: '2026-04-10T00:00:00.000Z', provider: 'claude' },
        mobile: { session_id: 'sid-codex-1', last_used_at: '2026-04-11T00:00:00.000Z', provider: 'codex', summary: 'mobile chat', summary_updated_at: '2026-04-12T00:00:00.000Z' },
      },
    }),
  )

  // Top-level: conversations.json — covers all 4 mode kinds we ever shipped.
  writeFileSync(
    join(stateDir, 'conversations.json'),
    JSON.stringify({
      version: 1,
      conversations: {
        [CHAT_A.chatId]: { mode: { kind: 'solo', provider: 'claude' } },
        [CHAT_B.chatId]: { mode: { kind: 'parallel' } },
        chat_pt: { mode: { kind: 'primary_tool', primary: 'codex' } },
        chat_room: { mode: { kind: 'chatroom' } },
      },
    }),
  )

  // Per-chat memory dirs.
  for (const chat of chats) {
    const memDir = join(stateDir, 'memory', chat.chatId)
    mkdirSync(memDir, { recursive: true })

    // events.jsonl — id-prefixed by chat for cross-isolation testing.
    const eventLines: string[] = []
    for (let i = 0; i < chat.events; i++) {
      eventLines.push(JSON.stringify({
        id: `evt_${chat.chatId.slice(-1)}_${i}`,  // chat_a → evt_a_0; chat_b → evt_b_0
        ts: `2026-04-${String(20 + i).padStart(2, '0')}T08:00:00.000Z`,
        kind: 'cron_eval_skipped' as const,
        trigger: 'hourly',
        reasoning: `fixture event ${i} for ${chat.chatId}`,
      }))
    }
    writeFileSync(join(memDir, 'events.jsonl'), eventLines.join('\n') + (eventLines.length ? '\n' : ''))

    // observations.jsonl
    const obsLines: string[] = []
    for (let i = 0; i < chat.observations; i++) {
      obsLines.push(JSON.stringify({
        id: `obs_${chat.chatId.slice(-1)}_${i}`,
        ts: `2026-04-${String(15 + i).padStart(2, '0')}T08:00:00.000Z`,
        body: `fixture observation ${i}`,
        archived: false,
      }))
    }
    writeFileSync(join(memDir, 'observations.jsonl'), obsLines.join('\n') + (obsLines.length ? '\n' : ''))

    // milestones.jsonl
    const msLines: string[] = []
    for (let i = 0; i < chat.milestones; i++) {
      msLines.push(JSON.stringify({
        id: `ms_${chat.chatId.slice(-1)}_fixture_${i}`,
        ts: `2026-04-${String(10 + i).padStart(2, '0')}T08:00:00.000Z`,
        body: `fixture milestone ${i}`,
      }))
    }
    writeFileSync(join(memDir, 'milestones.jsonl'), msLines.join('\n') + (msLines.length ? '\n' : ''))

    // activity.jsonl
    const actLines: string[] = []
    for (let i = 0; i < chat.activityDays; i++) {
      const date = `2026-04-${String(20 + i).padStart(2, '0')}`
      actLines.push(JSON.stringify({
        date,
        first_msg_ts: `${date}T08:00:00.000Z`,
        msg_count: i + 1,
      }))
    }
    writeFileSync(join(memDir, 'activity.jsonl'), actLines.join('\n') + (actLines.length ? '\n' : ''))
  }
}

function countAllRows(db: Db): Record<string, number> {
  const tables = ['session_state', 'sessions', 'conversations', 'activity', 'milestones', 'observations', 'events']
  const out: Record<string, number> = {}
  for (const t of tables) {
    const row = db.query(`SELECT COUNT(*) as n FROM ${t}`).get() as { n: number }
    out[t] = row.n
  }
  return out
}
