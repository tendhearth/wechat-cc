import type { Migration } from './types'

// v131 — 「一个 CC,几台电脑」第 2 步:主人自己电脑上的项目近况只读缓存。
export const migration: Migration = db => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS followed_project_memory (
      project_key TEXT PRIMARY KEY,
      project_json TEXT NOT NULL,
      context TEXT NOT NULL,
      reason TEXT NOT NULL,
      fetched_at INTEGER NOT NULL
    );
  `)
}
