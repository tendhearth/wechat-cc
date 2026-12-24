import type { Migration } from './types'

// v135 — 话题当骨架 3c(设计稿 2026-12-20-topics-as-backbone-design.md §2、§3、§5):
// place_questions:「地方」里拿不准的那一行要问主人的一件事。link = 这个文件夹是不是某个话题;rename = 话题要不要改叫某个文件夹名。
//   state:open 在问;later 主人说先不管(30 天后才可能再问);no 主人说不是(永不再问这一对);yes 答了是。
// topic_renames:话题改名的流水,正面那一行下面「原来叫 X」灰字用(30 天)。
export const migration: Migration = db => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS place_questions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      root TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('link','rename')),
      topic_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
      proposed_title TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('open','later','no','yes')),
      asked_at INTEGER NOT NULL,
      answered_at INTEGER,
      UNIQUE(root, kind, topic_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS topic_renames (
      topic_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
      old_title TEXT NOT NULL,
      new_title TEXT NOT NULL,
      at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS topic_renames_topic ON topic_renames(topic_id, at);
    CREATE INDEX IF NOT EXISTS topic_renames_at ON topic_renames(at);
    CREATE INDEX IF NOT EXISTS place_questions_open ON place_questions(id) WHERE state = 'open';
  `)
}
