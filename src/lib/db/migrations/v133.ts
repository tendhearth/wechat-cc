import type { Migration } from './types'

// v133 — 话题当骨架 3a(设计稿 2026-12-20-topics-as-backbone-design.md §1):
// folder_topics:一个项目根挂在哪个话题上(auto = 证据唯一自动挂;owner = 主人定的);标题 / 私人标记随挂账刷新。
// folder_topic_refusals:主人撤销过 / 说过「不是」的那一对,之后不再自动挂。
// place_merges.reason:legacy(旧大脑留下的行)/ unlabeled(/-/ 那种行)/ topic(文件夹行并进话题行)。
export const migration: Migration = db => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS folder_topics (
      root TEXT PRIMARY KEY,
      topic_id TEXT NOT NULL,
      topic_title TEXT NOT NULL,
      topic_private INTEGER NOT NULL CHECK(topic_private IN (0,1)),
      how TEXT NOT NULL CHECK(how IN ('auto','owner')),
      at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS folder_topic_refusals (
      root TEXT NOT NULL,
      topic_id TEXT NOT NULL,
      at INTEGER NOT NULL,
      PRIMARY KEY (root, topic_id)
    ) STRICT;
  `)
  // 重放迁移不能再加一次列
  const has = db.query<{ name: string }, []>("PRAGMA table_info('place_merges')").all().some(c => c.name === 'reason')
  if (!has) db.exec(`ALTER TABLE place_merges ADD COLUMN reason TEXT NOT NULL DEFAULT 'legacy'`)
}
