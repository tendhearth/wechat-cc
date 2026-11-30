import { randomUUID } from 'node:crypto'
import { NotebookWriteDeleted, type NotebookRow } from '../../domain/notebook'
import type { NotebookSettings, NotebookStore } from '../../ports/notebook'
import type { Db } from '../../lib/db'
import { localParts } from '../../lib/local-time'

const columns = 'id, author, body, created_at AS createdAt, ref_id AS refId, struck_at AS struckAt, origin, client_id AS clientId'

const deletionColumns = 'id, client_id AS clientId, clears_pen_reason AS clearsPenReason'
type DeletionRow = { id: string | null; clientId: string | null; clearsPenReason: number }
const deletionRecord = ({ clearsPenReason, ...row }: DeletionRow) => ({ ...row, clearsPenReason: clearsPenReason === 1 })
const DELETION_PAGE_SIZE = 16

const openingEntry = "(author = 'cc' AND origin != 'chat' AND ref_id IS NULL)"

export function makeNotebookStore(db: Db): NotebookStore {
  let calendar: { timezone: string; days: Set<string>; sorted?: string[] } | undefined
  return {
    get<K extends keyof NotebookSettings>(key: K): NotebookSettings[K] | null {
      const row = db.query<{ value: string }, [string]>('SELECT value FROM notebook_settings WHERE key = ?').get(key)
      if (!row) return null
      const value = JSON.parse(row.value)
      if (key === 'pen' && value?.font === 'xingkai') value.font = 'hand'
      return value as NotebookSettings[K]
    },
    set(key, value) {
      db.query('INSERT INTO notebook_settings VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, JSON.stringify(value))
    },
    append(entry) {
      const result = db.query<NotebookRow, [string, string, string, number, string | null, string, string | null, string | null]>(`
        INSERT INTO notebook_entries(id, author, body, created_at, ref_id, origin, client_id)
        SELECT ?, ?, ?, ?, ?, ?, ?
        WHERE NOT EXISTS (SELECT 1 FROM notebook_deleted_writes WHERE client_id = ?)
        ON CONFLICT(client_id) DO NOTHING RETURNING ${columns}
      `).get(randomUUID(), entry.author, entry.body, entry.createdAt, entry.refId, entry.origin, entry.clientId, entry.clientId)
      if (result && calendar) {
        const day = localParts(result.createdAt, calendar.timezone).day
        if (!calendar.days.has(day)) {
          calendar.days.add(day)
          calendar.sorted = undefined
        }
      }
      const saved = result ?? db.query<NotebookRow, [string | null]>(`SELECT ${columns} FROM notebook_entries WHERE client_id = ?`).get(entry.clientId)
      if (!saved) throw new NotebookWriteDeleted()
      return saved
    },
    strike(id, at) {
      const result = db.query("UPDATE notebook_entries SET struck_at = ? WHERE id = ? AND author = 'owner'").run(at, id)
      if (result.changes) return 'ok'
      return db.query('SELECT 1 FROM notebook_entries WHERE id = ?').get(id) ? 'cc' : 'missing'
    },
    remove(id) {
      const result = db.transaction(() => {
        const recorded = db.query(`
          INSERT INTO notebook_deletions (id, target_id, client_id, clears_pen_reason)
          SELECT id, ?, client_id, CASE WHEN ${openingEntry}
            AND body = (SELECT json_extract(value, '$.reason') FROM notebook_settings
                        WHERE key = 'pen' AND json_valid(value))
            THEN 1 ELSE 0 END
          FROM notebook_entries
          WHERE id = ? OR (ref_id = ? AND author = 'cc' AND EXISTS (
            SELECT 1 FROM notebook_entries AS target WHERE target.id = ? AND target.author = 'owner'
          ))
          ORDER BY id <> ?, rowid
        `).run(id, id, id, id, id)
        const deleted = db.query<DeletionRow, [string]>(`
          SELECT ${deletionColumns} FROM notebook_deletions WHERE target_id = ? ORDER BY seq
        `).all(id).map(deletionRecord)
        if (recorded.changes) {
          db.query(`INSERT OR IGNORE INTO notebook_deleted_writes
            SELECT client_id FROM notebook_deletions WHERE target_id = ? AND client_id IS NOT NULL`).run(id)
          if (deleted.some(row => row.clearsPenReason)) {
            db.query("UPDATE notebook_settings SET value = json_set(value, '$.reason', '') WHERE key = 'pen'").run()
          }
          db.query('DELETE FROM notebook_entries WHERE id IN (SELECT id FROM notebook_deletions WHERE target_id = ?)').run(id)
        }
        return { changed: recorded.changes > 0, deleted }
      }).immediate()
      if (result.changed) calendar = undefined
      return result
    },
    deletions(after) {
      const rows = db.query<DeletionRow & { seq: number }, [number, number]>(`
        SELECT seq, ${deletionColumns} FROM notebook_deletions WHERE seq > ? ORDER BY seq LIMIT ?
      `).all(after, DELETION_PAGE_SIZE + 1)
      const deleted = rows.slice(0, DELETION_PAGE_SIZE).map(({ seq: _, ...row }) => deletionRecord(row))
      return { deleted, nextAfter: rows[deleted.length - 1]?.seq ?? after, more: rows.length > deleted.length }
    },
    cursor(id) {
      return db.query<{ cursor: string }, [string]>(`
        SELECT created_at || ':' || -${openingEntry} || ':' || rowid AS cursor FROM notebook_entries WHERE id = ?
      `).get(id)?.cursor
    },
    byId(id) {
      return db.query<NotebookRow, [string]>(`SELECT ${columns} FROM notebook_entries WHERE id = ?`).get(id)
    },
    referenceTimestamps(ids) {
      return db.query<{ id: string; createdAt: number }, [string]>(`
        SELECT entry.id, entry.created_at AS createdAt
        FROM json_each(?) AS ref
        CROSS JOIN notebook_entries AS entry ON entry.id = ref.value
      `).all(JSON.stringify(ids))
    },
    replyTimestamps(ids) {
      return db.query<{ id: string; createdAt: number }, [string]>(`
        SELECT entry.id, entry.created_at AS createdAt
        FROM json_each(?) AS ref
        CROSS JOIN notebook_entries AS entry ON entry.id = ref.value
        WHERE entry.author = 'cc' AND entry.ref_id IS NOT NULL
      `).all(JSON.stringify(ids))
    },
    missedReplyIds(after, through, missedIds, seenIds, limit) {
      return db.query<{ id: string }, [number, number, string, string, number]>(`
        SELECT id FROM notebook_entries
        WHERE ((created_at > ? AND created_at <= ?) OR id IN (SELECT value FROM json_each(?)))
          AND author = 'cc' AND ref_id IS NOT NULL
          AND id NOT IN (SELECT value FROM json_each(?))
        ORDER BY created_at DESC, rowid DESC LIMIT ?
      `).all(after, through, JSON.stringify(missedIds), JSON.stringify(seenIds), limit).map(row => row.id)
    },
    firstUnseenReplyAfter(at, missedIds) {
      return db.query<{ createdAt: number | null }, [number, string]>(`
        SELECT MIN(createdAt) AS createdAt FROM (
          SELECT MIN(created_at) AS createdAt FROM notebook_entries
          WHERE created_at > ? AND author = 'cc' AND ref_id IS NOT NULL
          UNION ALL
          SELECT MIN(created_at) AS createdAt FROM notebook_entries
          WHERE id IN (SELECT value FROM json_each(?)) AND author = 'cc' AND ref_id IS NOT NULL
        )
      `).get(at, JSON.stringify(missedIds))?.createdAt ?? null
    },
    occupiedDays(timezone) {
      // Build once per timezone from the covering timestamp index. Appends
      // maintain the calendar so page reads only query the selected day.
      if (calendar?.timezone !== timezone) {
        const days = new Set<string>()
        for (const row of db.query<{ created_at: number }, []>('SELECT DISTINCT created_at FROM notebook_entries').iterate()) {
          days.add(localParts(row.created_at, timezone).day)
        }
        calendar = { timezone, days }
      }
      return calendar.sorted ??= [...calendar.days].sort().reverse()
    },
    list({ since = 0, until = Number.MAX_SAFE_INTEGER, limit = -1, query = '', olderThan = null, ownerOnly = false, modelVisible = false } = {}) {
      const sortKey = olderThan?.includes(':') ? olderThan.split(':').map(Number) : []
      const [at = null, opening = null, row = null] = sortKey
      const anchor = at === null ? olderThan : null
      return db.query<NotebookRow, [number, number, string, string | null, string | null, number | null, number | null, number | null, number | null, number]>(`
        SELECT ${columns} FROM notebook_entries
        WHERE created_at >= ? AND created_at < ? AND instr(body, ?) > 0
        ${ownerOnly ? "AND author = 'owner'" : ''}
        ${modelVisible ? `AND struck_at IS NULL AND NOT EXISTS (
          SELECT 1 FROM notebook_entries AS target WHERE target.id = notebook_entries.ref_id AND target.struck_at IS NOT NULL
        )` : ''}
        AND (? IS NULL OR (created_at, -${openingEntry}, rowid) <
          (SELECT created_at, -${openingEntry}, rowid FROM notebook_entries WHERE id = ?))
        AND (? IS NULL OR (created_at, -${openingEntry}, rowid) < (?, ?, ?))
        ORDER BY created_at DESC, ${openingEntry}, rowid DESC LIMIT ?
      `).all(since, until, query, anchor, anchor, at, at, opening, row, limit).reverse()
    },
    atomic(fn) {
      try {
        return db.transaction(fn).immediate()
      } catch (error) {
        // An append may have updated the calendar before SQLite rolled back.
        calendar = undefined
        throw error
      }
    },
  }
}
