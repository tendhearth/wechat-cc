/**
 * topic-merges.ts —— 话题合并的记录与拆开(话题当骨架 3b,设计稿 2026-12-20-topics-as-backbone-design.md §4)。
 *
 * 合并仍由 threads-store.merge 一个事务做完(条目搬过去、被合话题那行删掉、旧 id 走 topic_merge_aliases)。
 * 动手前 snapshotMerge 把会改 / 会被级联删的东西全记下来,事务末尾 recordMerge 存进 topic_merges。
 * 拆开(undoTopicMerge)按记录还原:被合话题整行、条目、matter_topics、气泡、召回记录、别名链回来;
 * 留下的话题去掉合并带来的别名 / 标签 / facets / 情节,改过的名字改回。
 * 合并之后才有的东西:有文件夹(事项的 project_path 落在被合话题原来挂的文件夹上)的回到被合话题,没文件夹的留下。
 * 私人标记宁可多藏:留下的话题只在合并后没有新条目时才回到合并前的公开。
 * 以后新加引用 threads(id) 且 ON DELETE CASCADE 的表,要记得加进快照。
 */
import type { Db } from './db'

type Row = Record<string, unknown>
export type TopicMergeHow = 'auto' | 'owner'

export interface MergeSnapshot {
  source: Row
  target: Row
  /** 被合话题合并前的条目(会被搬到 into) */
  movedEntries: string[]
  /** 留下的话题合并前就有的条目 */
  targetEntries: string[]
  sourceMatterTopics: Row[]
  targetMatterIds: string[]
  sourceBubble: Row | null
  targetBubble: Row | null
  sourceRecall: Row[]
  targetRecall: Row[]
  /** 先前并进被合话题的旧 id(合并时改指向 into) */
  aliasChain: string[]
  /** 合并时挂在被合话题上的文件夹 */
  roots: string[]
  /** 合并时给留下的话题改的名字 */
  newTitle?: string
}

export interface TopicMergeT {
  id: number
  fromId: string
  intoId: string
  fromTitle: string
  intoTitle: string
  how: TopicMergeHow
  reason: string
  mergedAt: number
  undoneAt: number | null
  roots: string[]
}

export type UndoTopicMergeResult =
  | { ok: true; fromId: string; intoId: string; roots: string[] }
  | { ok: false; why: 'not_found' | 'undone' | 'into_gone' | 'from_exists' | 'later_merge' }

const ids = (rows: { id: string }[]) => rows.map(r => r.id)
const arr = <T>(v: unknown): T[] => { try { const x = JSON.parse(String(v ?? '[]')); return Array.isArray(x) ? x : [] } catch { return [] } }
const placeholders = (n: number) => Array(n).fill('?').join(',')
const tableExists = (db: Db, name: string) => !!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name)

function insertRow(db: Db, table: string, row: Row, verb = 'INSERT OR REPLACE'): void {
  const cols = Object.keys(row)
  db.query(`${verb} INTO ${table}(${cols.join(',')}) VALUES(${placeholders(cols.length)})`).run(...(cols.map(c => row[c]) as never[]))
}

/** 合并动手前调:任何东西都还没改。 */
export function snapshotMerge(db: Db, owner: string, from: string, into: string): MergeSnapshot | null {
  const thread = db.query<Row, [string, string]>('SELECT * FROM threads WHERE id=? AND chat_id=?')
  const source = thread.get(from, owner), target = thread.get(into, owner)
  if (!source || !target) return null
  const recall = db.query<Row, [string]>('SELECT * FROM topic_recall_refs WHERE thread_id=?')
  const sourceRecall = recall.all(from)
  const aliasChain = db.query<{ old_id: string }, [string, string]>('SELECT old_id FROM topic_merge_aliases WHERE chat_id=? AND surviving_id=?').all(owner, from).map(r => r.old_id)
  const requestIds = new Set(sourceRecall.map(r => String(r.request_id)))
  return {
    source, target,
    movedEntries: ids(db.query<{ id: string }, [string]>('SELECT id FROM topic_entries WHERE thread_id=?').all(from)),
    targetEntries: ids(db.query<{ id: string }, [string]>('SELECT id FROM topic_entries WHERE thread_id=?').all(into)),
    sourceMatterTopics: db.query<Row, [string]>('SELECT * FROM matter_topics WHERE thread_id=?').all(from),
    targetMatterIds: db.query<{ matter_id: string }, [string]>('SELECT matter_id FROM matter_topics WHERE thread_id=?').all(into).map(r => r.matter_id),
    sourceBubble: db.query<Row, [string]>('SELECT * FROM topic_bubbles WHERE thread_id=?').get(from) ?? null,
    targetBubble: db.query<Row, [string]>('SELECT * FROM topic_bubbles WHERE thread_id=?').get(into) ?? null,
    sourceRecall,
    targetRecall: recall.all(into).filter(r => requestIds.has(String(r.request_id))),
    aliasChain,
    // 挂账还没跟过来时,先前并进 from 的话题的文件夹还挂在旧 id 上:一起算 from 的
    roots: tableExists(db, 'folder_topics') ? db.query<{ root: string }, string[]>(`SELECT root FROM folder_topics WHERE topic_id IN (${placeholders(aliasChain.length + 1)}) ORDER BY root`).all(from, ...aliasChain).map(r => r.root) : [],
  }
}

/** 合并事务末尾调。 */
export function recordMerge(db: Db, owner: string, snap: MergeSnapshot, how: TopicMergeHow, reason: string, now: number): number {
  const info = db.query('INSERT INTO topic_merges(chat_id,from_id,into_id,how,reason,merged_at,snapshot_json) VALUES(?,?,?,?,?,?,?)')
    .run(owner, String(snap.source.id), String(snap.target.id), how, reason, now, JSON.stringify(snap))
  return Number(info.lastInsertRowid)
}

type MergeRow = { id: number; chat_id: string; from_id: string; into_id: string; how: TopicMergeHow; reason: string; merged_at: number; undone_at: number | null; snapshot_json: string }

export function topicMerges(db: Db) {
  return {
    list(owner: string): TopicMergeT[] {
      return db.query<MergeRow, [string]>('SELECT * FROM topic_merges WHERE chat_id=? ORDER BY id').all(owner).map(r => {
        const snap = JSON.parse(r.snapshot_json) as MergeSnapshot
        return {
          id: r.id, fromId: r.from_id, intoId: r.into_id,
          fromTitle: String(snap.source.title ?? ''), intoTitle: String(snap.target.title ?? ''),
          how: r.how, reason: r.reason, mergedAt: r.merged_at, undoneAt: r.undone_at, roots: snap.roots ?? [],
        }
      })
    },
  }
}

const pair = (a: string, b: string): [string, string] => (a < b ? [a, b] : [b, a])

export function mergeRefused(db: Db, owner: string, a: string, b: string): boolean {
  const [x, y] = pair(a, b)
  return !!db.query('SELECT 1 FROM topic_merge_refusals WHERE chat_id=? AND a_id=? AND b_id=?').get(owner, x, y)
}

/** 拆开一次合并。调用方可以包在自己的事务里(bun:sqlite 嵌套事务走 savepoint)。 */
export function undoTopicMerge(db: Db, owner: string, id: number, now: number): UndoTopicMergeResult {
  // 检查和改写在同一个事务里:读到的 into 不会在动手前被别处改掉
  return db.transaction((): UndoTopicMergeResult => {
    const rec = db.query<MergeRow, [number, string]>('SELECT * FROM topic_merges WHERE id=? AND chat_id=?').get(id, owner)
    if (!rec) return { ok: false, why: 'not_found' }
    if (rec.undone_at != null) return { ok: false, why: 'undone' }
    const from = rec.from_id, into = rec.into_id
    const thread = db.query<Row, [string, string]>('SELECT * FROM threads WHERE id=? AND chat_id=?')
    const current = thread.get(into, owner)
    if (!current) return { ok: false, why: 'into_gone' }
    if (thread.get(from, owner)) return { ok: false, why: 'from_exists' }
    // 留下的话题后来又吃进过别的:按快照还原会把那一次带来的也抹掉,先拆晚的那次
    if (db.query('SELECT 1 FROM topic_merges WHERE chat_id=? AND into_id=? AND id>? AND undone_at IS NULL').get(owner, into, id)) return { ok: false, why: 'later_merge' }
    const snap = JSON.parse(rec.snapshot_json) as MergeSnapshot
    const S = snap.source, B = snap.target
    // 1. 被合话题整行回来
    insertRow(db, 'threads', S, 'INSERT')
    // 2. 合并时搬过去的条目搬回来
    const moved = snap.movedEntries
    if (moved.length) db.query(`UPDATE topic_entries SET thread_id=? WHERE thread_id=? AND id IN (${placeholders(moved.length)})`).run(from, into, ...moved)
    // 3. 合并之后才有的:有文件夹(事项在被合话题原来挂的文件夹上)的回去
    const before = new Set([...snap.targetEntries, ...moved])
    const lateEntries = db.query<{ id: string; matter_id: string | null }, [string]>('SELECT id, matter_id FROM topic_entries WHERE thread_id=?').all(into).filter(e => !before.has(e.id))
    const roots = snap.roots ?? []
    const inRoots = (matterId: string | null) => !!matterId && roots.length > 0 && !!db.query<{ one: number }, string[]>(
      `SELECT 1 AS one FROM matters WHERE id=? AND project_path IN (${placeholders(roots.length)})`).get(matterId, ...roots)
    const lateFolder = lateEntries.filter(e => inRoots(e.matter_id))
    for (const e of lateFolder) db.query('UPDATE topic_entries SET thread_id=? WHERE id=?').run(from, e.id)
    const sourceMatterIds = new Set(snap.sourceMatterTopics.map(r => String(r.matter_id)))
    const targetMatterIds = new Set(snap.targetMatterIds)
    for (const r of db.query<{ matter_id: string }, [string]>('SELECT matter_id FROM matter_topics WHERE thread_id=?').all(into)) {
      if (targetMatterIds.has(r.matter_id) || sourceMatterIds.has(r.matter_id) || !inRoots(r.matter_id)) continue
      db.query('INSERT OR IGNORE INTO matter_topics(matter_id,thread_id,attached_ts,written_back_cursor) SELECT matter_id,?,attached_ts,written_back_cursor FROM matter_topics WHERE matter_id=? AND thread_id=?').run(from, r.matter_id, into)
      db.query('DELETE FROM matter_topics WHERE matter_id=? AND thread_id=?').run(r.matter_id, into)
    }
    // 4. 被级联删掉的行回来;合并抄到 into 的 matter_topics 撤掉
    for (const r of snap.sourceMatterTopics) insertRow(db, 'matter_topics', r, 'INSERT OR IGNORE')
    for (const m of sourceMatterIds) if (!targetMatterIds.has(m)) db.query('DELETE FROM matter_topics WHERE matter_id=? AND thread_id=?').run(m, into)
    // 合并之后留下的话题自己有没有新动静(新条目、不在文件夹上的新事项、摘要 / 描述改过)
    const quiet = !db.query<{ id: string }, [string]>('SELECT id FROM topic_entries WHERE thread_id=?').all(into).some(e => !snap.targetEntries.includes(e.id) && !moved.includes(e.id) && !lateFolder.some(l => l.id === e.id))
      && !db.query<{ matter_id: string }, [string]>('SELECT matter_id FROM matter_topics WHERE thread_id=?').all(into).some(r => !targetMatterIds.has(r.matter_id) && !sourceMatterIds.has(r.matter_id))
    const untouched = quiet && current.summary === B.summary && current.description === B.description
    // 5. 气泡:被合话题的放回;留下的那个只在合并后没动静时才回到合并前(合并后它自己的进展不抹)
    if (snap.sourceBubble) insertRow(db, 'topic_bubbles', snap.sourceBubble, 'INSERT OR IGNORE')
    if (quiet && snap.targetBubble) {
      const rev = db.query<{ r: number }, [string]>('SELECT activity_revision AS r FROM topic_bubbles WHERE thread_id=?').get(into)?.r ?? 0
      const cols = Object.keys(snap.targetBubble).filter(c => c !== 'thread_id' && c !== 'activity_revision')
      if (cols.length) db.query(`UPDATE topic_bubbles SET ${cols.map(c => `${c}=?`).join(',')}, activity_revision=? WHERE thread_id=?`)
        .run(...(cols.map(c => snap.targetBubble![c]) as never[]), Math.max(rev, Number(snap.targetBubble.activity_revision ?? 0)) + 1, into)
    } else if (quiet && snap.sourceBubble) {
      db.query('DELETE FROM topic_bubbles WHERE thread_id=?').run(into)   // 是合并抄过来的
    }
    // 6. 召回记录
    for (const r of snap.sourceRecall) {
      insertRow(db, 'topic_recall_refs', r)
      const was = snap.targetRecall.find(t => t.request_id === r.request_id)
      if (was) insertRow(db, 'topic_recall_refs', was)
      else db.query('DELETE FROM topic_recall_refs WHERE chat_id=? AND request_id=? AND thread_id=?').run(String(r.chat_id), String(r.request_id), into)
    }
    // 7. 别名链
    db.query('DELETE FROM topic_merge_aliases WHERE chat_id=? AND old_id=? AND surviving_id=?').run(owner, from, into)
    if (snap.aliasChain.length) db.query(`UPDATE topic_merge_aliases SET surviving_id=? WHERE chat_id=? AND surviving_id=? AND old_id IN (${placeholders(snap.aliasChain.length)})`).run(from, owner, into, ...snap.aliasChain)
    // 8. 留下的话题:去掉合并带来的
    const renamed = snap.newTitle !== undefined && current.title === snap.newTitle && snap.newTitle !== B.title
    const title = renamed ? String(B.title) : String(current.title)
    const without = (now: unknown, was: unknown, brought: unknown[]) => {
      const keep = new Set(arr<unknown>(was).map(x => JSON.stringify(x)))
      const drop = new Set(brought.map(x => JSON.stringify(x)).filter(x => !keep.has(x)))
      return JSON.stringify(arr<unknown>(now).filter(x => !drop.has(JSON.stringify(x))))
    }
    const broughtAliases: unknown[] = [...arr(S.aliases), S.title, ...(renamed ? [B.title] : [])]
    let aliases = without(current.aliases, B.aliases, broughtAliases)
    if (renamed) aliases = JSON.stringify(arr<string>(aliases).filter(a => a !== title))
    // 只有能证明私人标记是合并带来的(合并前公开、被合的私人),且合并后没新条目、没新事项、摘要描述没改过,才回到公开
    const priv = Number(current.private) === 1 && Number(B.private) === 0 && Number(S.private) === 1 && untouched ? 0 : Number(current.private)
    db.query('UPDATE threads SET title=?, aliases=?, tags=?, facets=?, episodes=?, private=?, status=?, last_active=? WHERE id=?').run(
      title, aliases,
      without(current.tags, B.tags, arr(S.tags)),
      without(current.facets, B.facets, arr(S.facets)),
      without(current.episodes, B.episodes, arr(S.episodes)),
      priv,
      String(quiet ? B.status : current.status),
      String(quiet ? B.last_active : current.last_active),
      into)
    // 9. 记下拆开,这一对不再自动合
    db.query('UPDATE topic_merges SET undone_at=? WHERE id=?').run(now, id)
    const [x, y] = pair(from, into)
    db.query('INSERT OR REPLACE INTO topic_merge_refusals(chat_id,a_id,b_id,at) VALUES(?,?,?,?)').run(owner, x, y, now)
    return { ok: true, fromId: from, intoId: into, roots }
  })()
}

/** 话题改名流水(v135 topic_renames):正面那一行下面「原来叫 X」用。表还没建(旧库)就不记。 */
export function recordRename(db: Db, topicId: string, oldTitle: string, newTitle: string, at = Date.now()): void {
  if (!tableExists(db, 'topic_renames')) return
  // 私人话题改名不记:以后设成公开时,「原来叫」不会把私下用过的名字露出来
  if (db.query<{ private: number }, [string]>('SELECT private FROM threads WHERE id = ?').get(topicId)?.private !== 0) return
  db.query('INSERT INTO topic_renames(topic_id, old_title, new_title, at) VALUES (?, ?, ?, ?)').run(topicId, oldTitle, newTitle, at)
}
