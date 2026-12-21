/**
 * place-merges.ts —— 「地方」新旧两份并成一份(v132,2026-12-20)。
 *
 * 大脑还在主人那台电脑上时,「地方」存的是那台的本地路径(/Users/…/ranu);大脑搬走以后,同一个项目
 * 从手那边送来,用的是家里的虚拟路径(/.cc-computers/…)。两份各占一行,旧的那行在前面、而且是空的。
 *
 * 手送项目时带 folderId(那台路径的哈希前 12 位,见 follow-hand.ts projectRefOf),家里记成指纹。
 * 旧路径的哈希只和一个虚拟路径对得上 ⇒ 一定是同一个项目,自动合;对不上或对上好几个 ⇒ 不动(留给以后问主人)。
 * 每次合都记一行,能撤销;撤销过的那一对不再自动合。
 */
import { createHash } from 'node:crypto'
import type { Db } from '../../lib/db'
import { makeFolderTopics, TOPIC_ROOT } from './folder-topics'

export interface PlaceMergeT {
  id: number
  fromKey: string
  fromRoot: string
  fromName: string
  intoKey: string
  intoRoot: string
  mergedAt: number
  undoneAt: number | null
  reason: PlaceMergeReason
}

/** legacy:旧大脑留下的行;unlabeled:/.cc-computers/at/<手>/-/<名字> 那种行;topic:文件夹行并进话题行(v133)。 */
export type PlaceMergeReason = 'legacy' | 'unlabeled' | 'topic'

export interface PlaceMerges {
  /** 手送来一个项目:记下它的指纹。没有 folderId 的不记。 */
  noteFingerprint(root: string, folderId: string, handId: string, at: number): void
  /** 把能确定的旧「地方」并进新的那一行;返回这一次合了哪些。 */
  adoptLegacy(opts: { localExists: (path: string) => boolean; now: number }): PlaceMergeT[]
  list(): PlaceMergeT[]
  /** 钩子先到时建的 /.cc-computers/at/<手>/-/<名字> 行:同一台、同名的带哈希的根正好一个 ⇒ 并过去。 */
  adoptUnlabeled(now: number): PlaceMergeT[]
  /** 一个 /-/ 根(不管存没存过)该归到的那个带哈希的根:同一台、同名、正好一个、主人没撤销过这一对;否则 null。 */
  unlabeledTarget(root: string): string | null
  /** 把存着的 fromRoot 那一行并进 intoRoot;没存这一行 ⇒ null。 */
  mergeInto(fromRoot: string, intoRoot: string, reason: Exclude<PlaceMergeReason, 'legacy'>, now: number): PlaceMergeT | null
  /** 没撤销的合并:from_root → 一路跟到底的 into_root。读「地方」时,被合过的根先换过去。 */
  active(): Map<string, string>
  /** 撤销一次合并:旧的那行照原样放回,新的那行恢复合并前的样子。没有这一条或已经撤销过 ⇒ false。 */
  undo(id: number, now: number): boolean
  /** 把一个文件夹从它挂的话题上摘下来(places unlink):并进话题行的那次合并撤掉,这一对记下不再挂。没挂着 ⇒ false。 */
  unlinkFolder(root: string, now: number): boolean
}

const VIRTUAL = '/.cc-computers/'
const sha12 = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 12)

type PlaceRow = { key: string; root: string; name: string; position: number; hidden: number; seen_at: number | null }
type MergeRow = {
  id: number; from_key: string; from_root: string; from_name: string; from_position: number; from_hidden: number; from_seen_at: number | null
  into_key: string; into_root: string; into_prior_json: string | null; merged_at: number; undone_at: number | null; reason: PlaceMergeReason
}

const toMerge = (r: MergeRow): PlaceMergeT => ({
  id: r.id, fromKey: r.from_key, fromRoot: r.from_root, fromName: r.from_name,
  intoKey: r.into_key, intoRoot: r.into_root, mergedAt: r.merged_at, undoneAt: r.undone_at, reason: r.reason,
})

/** 手送来一个项目(follow-home 收到时调):记下它的指纹。不是 12 位十六进制、不是虚拟路径 ⇒ 不记。 */
export function noteProjectFingerprint(db: Db, root: string, folderId: string | undefined, handId: string, at: number): void {
  if (!folderId || !/^[a-f0-9]{12}$/.test(folderId) || !root.startsWith(VIRTUAL)) return
  db.query(`INSERT INTO project_fingerprints(folder_id, root, hand_id, seen_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(folder_id, root) DO UPDATE SET seen_at = MAX(seen_at, excluded.seen_at), hand_id = excluded.hand_id`).run(folderId, root, handId, at)
}

export function makePlaceMerges(db: Db, keyOf: (root: string) => string): PlaceMerges {
  const place = (key: string) => db.query<PlaceRow, [string]>('SELECT key, root, name, position, hidden, seen_at FROM places WHERE key = ?').get(key)

  function merge(from: PlaceRow, intoRoot: string, now: number, reason: PlaceMergeReason): PlaceMergeT {
    const intoKey = keyOf(intoRoot)
    const into = place(intoKey)
    const info = db.query(`INSERT INTO place_merges(from_key, from_root, from_name, from_position, from_hidden, from_seen_at,
      into_key, into_root, into_prior_json, merged_at, reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      from.key, from.root, from.name, from.position, from.hidden, from.seen_at,
      intoKey, intoRoot, into ? JSON.stringify(into) : null, now, reason)
    if (into) {
      // 两行都存着:主人排的位置以靠前的为准,收没收起听新的那行(那是后来的决定),看过的时刻取晚的。
      db.query('UPDATE places SET position = MIN(position, ?), seen_at = MAX(COALESCE(seen_at, 0), COALESCE(?, 0)) WHERE key = ?')
        .run(from.position, from.seen_at, intoKey)
      db.query('DELETE FROM places WHERE key = ?').run(from.key)
    } else {
      db.query('UPDATE places SET key = ?, root = ? WHERE key = ?').run(intoKey, intoRoot, from.key)
    }
    db.query('UPDATE OR IGNORE place_map_pins SET place_key = ? WHERE place_key = ?').run(intoKey, from.key)
    db.query('DELETE FROM place_map_pins WHERE place_key = ?').run(from.key)
    db.query('DELETE FROM place_outlines WHERE place_key = ?').run(from.key)
    return { id: Number(info.lastInsertRowid), fromKey: from.key, fromRoot: from.root, fromName: from.name, intoKey, intoRoot, mergedAt: now, undoneAt: null, reason }
  }

  return {
    noteFingerprint: (root, folderId, handId, at) => noteProjectFingerprint(db, root, folderId, handId, at),
    adoptLegacy({ localExists, now }) {
      const legacy = db.query<PlaceRow, []>(`SELECT key, root, name, position, hidden, seen_at FROM places
        WHERE substr(root, 1, 1) = '/' AND substr(root, 1, ${VIRTUAL.length}) <> '${VIRTUAL}' ORDER BY position, key`).all()
      if (!legacy.length) return []
      const candidates = db.query<{ root: string }, [string, string]>('SELECT DISTINCT root FROM project_fingerprints WHERE folder_id IN (?, ?)')
      const undone = db.query<{ one: number }, [string, string]>('SELECT 1 AS one FROM place_merges WHERE from_root = ? AND into_root = ? AND undone_at IS NOT NULL')
      const done: PlaceMergeT[] = []
      db.transaction(() => {
        for (const row of legacy) {
          // 这台自己就有这个文件夹 ⇒ 是家里自己的项目,不是旧大脑留下的
          if (localExists(row.root)) continue
          const roots = candidates.all(sha12(row.root), sha12(`${row.root.replace(/\/+$/, '')}/.git`)).map(r => r.root)
          if (roots.length !== 1) continue
          if (undone.get(row.root, roots[0]!)) continue
          done.push(merge(row, roots[0]!, now, 'legacy'))
        }
      })()
      return done
    },
    list() {
      return db.query<MergeRow, []>('SELECT * FROM place_merges ORDER BY id').all().map(toMerge)
    },
    unlabeledTarget(root) {
      const m = /^\/\.cc-computers\/at\/([^/]+)\/-\/([^/]+)$/.exec(root)
      if (!m) return null
      const [, hand, name] = m
      const roots = db.query<{ root: string }, [string, string]>(
        "SELECT DISTINCT root FROM project_fingerprints WHERE hand_id = ? AND root LIKE '/.cc-computers/at/' || ? || '/%' AND root NOT LIKE '%/-/%'")
        .all(hand!, hand!).map(r => r.root).filter(r => r.split('/').pop() === name)
      if (roots.length !== 1) return null
      const undone = db.query<{ one: number }, [string, string]>('SELECT 1 AS one FROM place_merges WHERE from_root = ? AND into_root = ? AND undone_at IS NOT NULL').get(root, roots[0]!)
      return undone ? null : roots[0]!
    },
    adoptUnlabeled(now) {
      const bare = /^\/\.cc-computers\/at\/([^/]+)\/-\/([^/]+)$/
      const rows = db.query<PlaceRow, []>(`SELECT key, root, name, position, hidden, seen_at FROM places
        WHERE root LIKE '/.cc-computers/at/%/-/%' ORDER BY position, key`).all()
      const candidates = db.query<{ root: string }, [string, string]>(
        "SELECT DISTINCT root FROM project_fingerprints WHERE hand_id = ? AND root LIKE '/.cc-computers/at/' || ? || '/%' AND root NOT LIKE '%/-/%'")
      const undoneBefore = db.query<{ one: number }, [string, string]>('SELECT 1 AS one FROM place_merges WHERE from_root = ? AND into_root = ? AND undone_at IS NOT NULL')
      const done: PlaceMergeT[] = []
      db.transaction(() => {
        for (const row of rows) {
          const m = bare.exec(row.root)
          if (!m) continue
          const [, hand, name] = m
          const roots = candidates.all(hand!, hand!).map(r => r.root).filter(r => r.split('/').pop() === name)
          if (roots.length !== 1 || undoneBefore.get(row.root, roots[0]!)) continue  // 主人撤销过这一对 ⇒ 不再合
          done.push(merge(row, roots[0]!, now, 'unlabeled'))
        }
      })()
      return done
    },
    mergeInto(fromRoot, intoRoot, reason, now) {
      if (fromRoot === intoRoot) return null
      const from = db.query<PlaceRow, [string]>('SELECT key, root, name, position, hidden, seen_at FROM places WHERE root = ?').get(fromRoot)
      if (!from) return null
      return db.transaction(() => merge(from, intoRoot, now, reason))()
    },
    active() {
      const step = new Map(db.query<{ from_root: string; into_root: string }, []>(
        'SELECT from_root, into_root FROM place_merges WHERE undone_at IS NULL ORDER BY id').all().map(r => [r.from_root, r.into_root]))
      const out = new Map<string, string>()
      for (const from of step.keys()) {
        let at = from
        const seen = new Set([at])
        while (step.has(at) && !seen.has(step.get(at)!)) { at = step.get(at)!; seen.add(at) }
        if (at !== from) out.set(from, at)
      }
      return out
    },
    unlinkFolder(root, now) {
      const folderTopics = makeFolderTopics(db)
      const link = folderTopics.list().find(l => l.root === root)
      if (!link) return false
      db.transaction(() => {
        const ids = db.query<{ id: number }, [string]>("SELECT id FROM place_merges WHERE from_root = ? AND reason = 'topic' AND undone_at IS NULL").all(root)
        for (const { id } of ids) this.undo(id, now)
        folderTopics.refuse(root, link.topicId, now)
        folderTopics.unlink(root)
      })()
      return true
    },
    undo(id, now) {
      const m = db.query<MergeRow, [number]>('SELECT * FROM place_merges WHERE id = ? AND undone_at IS NULL').get(id)
      if (!m) return false
      db.transaction(() => {
        if (m.into_prior_json) {
          const prior = JSON.parse(m.into_prior_json) as PlaceRow
          db.query('UPDATE places SET position = ?, hidden = ?, name = ?, seen_at = ? WHERE key = ?')
            .run(prior.position, prior.hidden, prior.name, prior.seen_at, m.into_key)
        }
        // 旧的那行照原样放回;新的那行(合并时由旧行改名而来的)留着 —— 两行又各是各的,和合并前一样。
        db.query('INSERT OR IGNORE INTO places(key, root, name, position, hidden, created_at, seen_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(m.from_key, m.from_root, m.from_name, m.from_position, m.from_hidden, now, m.from_seen_at)
        db.query('UPDATE place_merges SET undone_at = ? WHERE id = ?').run(now, id)
        // 撤销「文件夹并进话题」:解开挂账,并记下这一对,挂账那一趟不再把它挂回去。
        if (m.reason === 'topic' && m.into_root.startsWith(TOPIC_ROOT)) {
          const folderTopics = makeFolderTopics(db)
          folderTopics.unlink(m.from_root)
          const topicId = m.into_root.slice(TOPIC_ROOT.length)
          folderTopics.refuse(m.from_root, topicId, now)
          const others = db.query('SELECT 1 FROM place_merges WHERE into_root = ? AND undone_at IS NULL').get(m.into_root)
          if (!others && !folderTopics.list().some(l => l.topicId === topicId)) db.query('DELETE FROM places WHERE root = ?').run(m.into_root)
        }
      })()
      return true
    },
  }
}
