import type { Migration } from './types'

// v132 — 「地方」新旧两份并成一份(2026-12-20)。
// project_fingerprints:手送来的项目指纹(folderId = 那台电脑上路径的哈希前 12 位)对上家里的虚拟路径;
// 旧的「地方」存的是大脑还在那台电脑上时的本地路径,哈希对得上才算同一个项目。
// place_merges:每一次自动合并留一行,撤销时照原样放回;撤销过的那一对不再自动合。
export const migration: Migration = db => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS project_fingerprints (
      folder_id TEXT NOT NULL,
      root TEXT NOT NULL,
      hand_id TEXT NOT NULL,
      seen_at INTEGER NOT NULL,
      PRIMARY KEY (folder_id, root)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS place_merges (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      from_key TEXT NOT NULL,
      from_root TEXT NOT NULL,
      from_name TEXT NOT NULL,
      from_position INTEGER NOT NULL,
      from_hidden INTEGER NOT NULL,
      from_seen_at INTEGER,
      into_key TEXT NOT NULL,
      into_root TEXT NOT NULL,
      into_prior_json TEXT,
      merged_at INTEGER NOT NULL,
      undone_at INTEGER
    ) STRICT;
  `)
  // 已经到家的、没有远端仓库的项目:文件夹哈希就在虚拟路径里(/.cc-computers/at/<手>/<folderId>/<名字>)。
  const at = /^\/\.cc-computers\/at\/([^/]+)\/([a-f0-9]{12})\/[^/]+$/
  const ins = db.query('INSERT OR IGNORE INTO project_fingerprints(folder_id, root, hand_id, seen_at) VALUES (?, ?, ?, 0)')
  const roots = db.query<{ root: string }, []>(`
    SELECT project_path AS root FROM matters WHERE project_path LIKE '/.cc-computers/at/%'
    UNION SELECT root FROM places WHERE root LIKE '/.cc-computers/at/%'`).all()
  for (const { root } of roots) {
    const m = at.exec(root)
    if (m) ins.run(m[2]!, root, m[1]!)
  }
}
