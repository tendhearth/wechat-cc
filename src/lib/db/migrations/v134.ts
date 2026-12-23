import type { Migration } from './types'

// v134 — 话题当骨架 3b(设计稿 2026-12-20-topics-as-backbone-design.md §4):
// topic_merges:每一次话题合并一条。snapshot_json 存合并前被合话题的整行、会被级联删掉的行
// (matter_topics / topic_bubbles / topic_recall_refs)、留下那个话题合并前的样子、搬过去的条目 id,拆开时按它还原。
// topic_merge_refusals:主人拆开过的一对(a_id < b_id),之后不再自动合。
export const migration: Migration = db => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS topic_merges (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      chat_id TEXT NOT NULL,
      from_id TEXT NOT NULL,
      into_id TEXT NOT NULL,
      how TEXT NOT NULL CHECK(how IN ('auto','owner')),
      reason TEXT NOT NULL DEFAULT '',
      merged_at INTEGER NOT NULL,
      undone_at INTEGER,
      snapshot_json TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS topic_merges_chat ON topic_merges(chat_id, merged_at);
    CREATE TABLE IF NOT EXISTS topic_merge_refusals (
      chat_id TEXT NOT NULL,
      a_id TEXT NOT NULL,
      b_id TEXT NOT NULL,
      at INTEGER NOT NULL,
      PRIMARY KEY (chat_id, a_id, b_id)
    ) STRICT;
  `)
}
