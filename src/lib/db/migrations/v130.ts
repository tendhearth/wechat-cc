import type { Migration } from './types'

// v130 — 「一个 CC,几台电脑」第 1 步:主人自己另一台电脑上的会话跟到家里。
export const migration: Migration = db => {
  db.exec(`
    -- 家里用:哪几只手是主人自己的电脑,收到第几号。只能在家里这台写。
    CREATE TABLE IF NOT EXISTS own_computers (
      hand_id TEXT PRIMARY KEY,
      token_hash TEXT NOT NULL,
      source TEXT,
      through INTEGER NOT NULL DEFAULT 0,
      mark TEXT,
      added_at INTEGER NOT NULL
    );
    -- 家里用:哪些事是从那台跟过来的。记忆按它放行,撤销那台以后已经记下的照样在。
    CREATE TABLE IF NOT EXISTS followed_matters (
      matter_id TEXT PRIMARY KEY REFERENCES matters(id) ON DELETE CASCADE,
      hand_id TEXT NOT NULL,
      computer TEXT NOT NULL
    );
    -- 手上用:只留在这台的项目。released_*:取消时全库游标走到第几号、几点,在那之前的以后也不送。
    CREATE TABLE IF NOT EXISTS kept_local (
      root TEXT PRIMARY KEY,
      project_key TEXT,
      repo TEXT,
      marks TEXT NOT NULL,
      released_cursor INTEGER,
      released_at INTEGER,
      added_at INTEGER NOT NULL
    );
    -- 手上用:这份库的编号,和最近送的两批的记号。和家里记的对不上(库换过、退回过旧备份)就换一个编号,从头对。
    CREATE TABLE IF NOT EXISTS follow_source (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      token TEXT NOT NULL,
      marks TEXT NOT NULL DEFAULT '[]'
    );
    -- 按游标往后读(待送的会话、话题抽取)不用扫全表。
    CREATE INDEX IF NOT EXISTS matter_items_cursor ON matter_items(cursor);
    CREATE INDEX IF NOT EXISTS matter_turns_cursor ON matter_turns(cursor);
  `)
}
