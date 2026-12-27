import type { Migration } from './types'

// v137 — 找回登记被清掉的终端会话。以前结束 7 天(或 30 天没动静)就从 cli_sessions 删掉那一行,说过的话还在,
// 却再也对不上是哪条会话。照那件事自己记着的补回来:哪个工具、哪个文件夹、哪台电脑看它最后一轮;
// 主人另一台电脑跟过来的,来源以 followed_matters 为准。一轮都没有的说不出是哪个工具,不补。
// 一件事绑着几条会话的说不清谁是谁,也不补。
export const migration: Migration = db => {
  db.exec(`INSERT OR IGNORE INTO cli_sessions(session_id,source,cwd,machine,origin_agent,last_event_at,created_at)
    SELECT b.surface_key, t.executor,
      COALESCE(NULLIF(json_extract(t.policy_json,'$.cwd'),''), m.project_path, ''),
      COALESCE(f.computer, json_extract(t.policy_json,'$.machine')),
      COALESCE(f.hand_id, json_extract(t.policy_json,'$.originAgent')),
      m.updated_at, m.created_at
    FROM matter_bindings b
    JOIN matters m ON m.id=b.matter_id AND m.kind='terminal'
    JOIN matter_turns t ON t.id=(SELECT id FROM matter_turns WHERE matter_id=m.id ORDER BY seq DESC LIMIT 1)
    LEFT JOIN followed_matters f ON f.matter_id=m.id
    WHERE b.surface='cli' AND t.executor IN ('claude','codex','cursor','agy')
      AND (SELECT count(*) FROM matter_bindings x WHERE x.surface='cli' AND x.matter_id=m.id)=1
      AND NOT EXISTS (SELECT 1 FROM cli_sessions c WHERE c.session_id=b.surface_key)`)
}
