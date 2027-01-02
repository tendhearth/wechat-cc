import { makeCodexStoredTaskReader } from './codex-stored-input'
import type { Db } from '../../lib/db'
import { makeTerminalForwardReadCheck } from './terminal-read-ranges'
import type { MatterLog } from '../../ports/matters'
import { codexContextStart, codexSpokenWords, legacyCodexTask } from '../../domain/codex-input'
import { STEP_KEY_PREFIX, type TerminalReadState, type TerminalStepStore, type TerminalStepPayload } from '../../ports/terminal-steps'

/**
 * terminal-steps.ts —— 终端会话记录读进来的步存在哪(M4b)。步只经 MatterLog 写(matter_items);读到哪了在 terminal_reads(v98)。
 * 新的步挂在这件事正在跑的那一轮上(没有就不挂)。apply 一个事务:步和读到哪了一起落,不会读过了却没写上。
 */
export function makeFirstTerminalMessageReader(db: Db) {
  const accessible = db.query<{ allowed: number; cursor: number }, [string, string]>(`
    SELECT (SELECT cursor FROM matters WHERE id=?1) AS cursor, count(*)=1 AND min(surface_key)=?2
      AND (SELECT count(*) FROM matter_bindings WHERE surface='cli' AND surface_key=?2)=1 AS allowed
    FROM matter_bindings WHERE matter_id=?1 AND surface='cli'
  `)
  const first = db.query<{ seq: number; text: string; item_key: string | null; authored: number | null; at: number | null }, [string, number]>(`
    SELECT seq, substr(COALESCE(json_extract(payload_json, '$.full'), json_extract(payload_json, '$.text')),1,40000) AS text,
      item_key, json_extract(payload_json,'$.codexUserAuthored') AS authored, json_extract(payload_json,'$.at') AS at
    FROM matter_items
    WHERE matter_id=?1 AND seq>?2 AND kind='user_message' AND json_type(payload_json, '$.text')='text'
      AND instr(text, 'This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion') != 1
      AND lower(trim(text, char(9,10,13,32,12288) || '。.!！…')) NOT IN (
        '', 'continue', 'go', 'ok', 'okay', '继续', '接着做', '好', '好的', '好，做', '好的，做', '好，继续', '好的，继续'
      )
    ORDER BY seq LIMIT 1
  `)
  const storedTask = makeCodexStoredTaskReader(db)
  const empty = new Map<string, { cursor: number; until: number }>()
  const generic = /^(?:continue|go|ok|okay|继续|接着做|好|好的|好，做|好的，做|好，继续|好的，继续)?$/i
  return (matterId: string, sessionId: string, agent: string) => {
    const binding = accessible.get(matterId, sessionId)
    if (!binding?.allowed) return
    const key = JSON.stringify([sessionId, matterId, agent])
    const miss = empty.get(key)
    if (miss?.cursor === binding.cursor && miss.until > Date.now()) return
    const codex = agent === 'codex' ? storedTask(matterId, sessionId) : undefined
    let row = first.get(matterId, 0), pasted: string | undefined
    while (row) {
      const text = codex ? codex(row.item_key, row.text, row.authored, row.at) : row.text
      // 别的电脑送来的都记成「主人写的」,那边版本旧时会把塞在开头的说明整条送来:后面有别的话就用后面的,没有才当是主人贴的
      if (codex && codexContextStart(text) && !legacyCodexTask(text)) { pasted ??= text; row = first.get(matterId, row.seq); continue }
      if (!generic.test(text.replace(/^[\s。.!！…]+|[\s。.!！…]+$/gu, ''))) return codexSpokenWords(text)
      row = first.get(matterId, row.seq)
    }
    if (pasted) return pasted
    // Empty tabs are polled too. A new turn changes the matter cursor immediately.
    empty.set(key, { cursor: binding.cursor, until: Date.now() + 30_000 })
    if (empty.size > 500) empty.delete(empty.keys().next().value!)
  }
}

const PENDING_MAX = 500
export function makeTerminalStepStore(deps: { db: Db; log: MatterLog; matters: { findBySurface(surface: 'cli', key: string): { id: string } | null } }): TerminalStepStore {
  const { db, log, matters } = deps
  const runningTurn = (matterId: string) => db.query<{ id: string }, [string]>("SELECT id FROM matter_turns WHERE matter_id=? AND status='running' ORDER BY seq DESC LIMIT 1").get(matterId)?.id ?? null
  const like = `${STEP_KEY_PREFIX}%`
  const apply = db.transaction((matterId: string, writes: Parameters<TerminalStepStore['apply']>[1], state: TerminalReadState) => {
    const turnId = runningTurn(matterId)
    for (const w of writes) {
      const fresh = !log.item(matterId, w.key)
      log.writeItem({ matterId, ...(fresh && turnId ? { turnId } : {}), kind: w.kind, status: w.status, key: w.key, payload: w.payload })
    }
    const ids = Object.keys(state.pending)
    const pending = ids.length > PENDING_MAX ? Object.fromEntries(ids.slice(-PENDING_MAX).map(id => [id, state.pending[id]!])) : state.pending
    db.query('INSERT INTO terminal_reads(matter_id,path,offset,gen,pending_json,updated_at) VALUES(?,?,?,?,?,?) ON CONFLICT(matter_id) DO UPDATE SET path=excluded.path,offset=excluded.offset,gen=excluded.gen,pending_json=excluded.pending_json,updated_at=excluded.updated_at')
      .run(matterId, state.path, state.offset, state.gen, JSON.stringify(pending), Date.now())
  })
  // seq 在就地更新时不变。游标绑定这件事,并验证它确实指向一条终端步。
  const cursor = (matterId: string, seq: number) => Buffer.from(`1:${matterId}:${seq}`).toString('base64url')
  const hookMessage = "kind IN ('user_message', 'agent_message') AND json_type(payload_json, '$.text') = 'text'"
  const visible = `(item_key LIKE ?2 OR (?3 AND ${hookMessage}))`
  // 补读后被隐藏的兜底步仍可作为此前发出的游标锚点。
  const anchor = db.query<{ seq: number }, [string, string, number, number]>(`SELECT seq FROM matter_items WHERE matter_id=?1 AND ${visible} AND seq=?4`)
  // 补读可能在轮收掉以后才发生，入库时没有原来的 turn_id。用记录自己的时间认回那一轮。
  // 没有时间时只信明确的轮；只比较完整的文字，保留记录中真正说了两次的步。
  const page = db.query<{ seq: number; item_key: string | null; payload_json: string; kind: string; created_at: number }, [string, string, number, number, number]>(`
    SELECT seq, item_key, payload_json, kind, created_at FROM matter_items AS item
    WHERE matter_id=?1 AND ${visible} AND seq<?4
      AND (NOT ?3 OR item.kind != 'agent_message' OR item.item_key IS NOT NULL OR NOT EXISTS (
        SELECT 1 FROM matter_turns AS turn JOIN matter_items AS step ON step.matter_id=item.matter_id
        WHERE turn.id=item.turn_id AND step.item_key LIKE ?2 AND step.kind='agent_message'
          AND COALESCE(json_extract(step.payload_json, '$.full'), json_extract(step.payload_json, '$.text'))
            = json_extract(item.payload_json, '$.text')
          AND CASE WHEN json_type(step.payload_json, '$.at') IN ('integer','real')
            THEN json_extract(step.payload_json, '$.at') > turn.started_at
             AND json_extract(step.payload_json, '$.at') <= turn.ended_at
            ELSE step.turn_id=turn.id END
      ))
    ORDER BY seq DESC LIMIT ?5
  `)
  return {
    matterOf: (sessionId) => matters.findBySurface('cli', sessionId)?.id ?? null,
    forwardRead: makeTerminalForwardReadCheck(db),
    readState(matterId) {
      const r = db.query<{ path: string; offset: number; gen: number; pending_json: string }, [string]>('SELECT path, offset, gen, pending_json FROM terminal_reads WHERE matter_id=?').get(matterId)
      return r ? { path: r.path, offset: r.offset, gen: r.gen, pending: JSON.parse(r.pending_json) as TerminalReadState['pending'] } : null
    },
    item(matterId, key) {
      if (!key.startsWith(STEP_KEY_PREFIX)) return null
      return log.item(matterId, key)?.payload ?? null
    },
    step(matterId, id) {
      const seq = /^[0-9a-z]{1,11}$/.test(id) ? parseInt(id, 36) : NaN
      if (!Number.isSafeInteger(seq)) return null
      const r = db.query<{ item_key: string; payload_json: string }, [string, string, number]>('SELECT item_key, payload_json FROM matter_items WHERE matter_id=? AND item_key LIKE ? AND seq=?').get(matterId, like, seq)
      return r ? { key: r.item_key, payload: JSON.parse(r.payload_json) as Record<string, unknown> } : null
    },
    last(matterId) {
      const r = db.query<{ item_key: string; payload_json: string }, [string, string]>('SELECT item_key, payload_json FROM matter_items WHERE matter_id=? AND item_key LIKE ? ORDER BY seq DESC LIMIT 1').get(matterId, like)
      return r ? { key: r.item_key, payload: JSON.parse(r.payload_json) as Record<string, unknown> } : null
    },
    apply: (matterId, writes, state) => apply(matterId, writes, state),
    page(matterId, limit, before, includeHookMessages = false, recoverSpeech) {
      const include = Number(includeHookMessages)
      let seq = Number.MAX_SAFE_INTEGER
      if (before !== undefined) {
        const decoded = Buffer.from(before, 'base64url').toString('utf8')
        seq = Number(decoded.slice(decoded.lastIndexOf(':') + 1))
        if (!Number.isSafeInteger(seq) || seq < 1 || cursor(matterId, seq) !== before || !anchor.get(matterId, like, include, seq)) return null
      }
      const rows = page.all(matterId, like, include, seq, limit + 1)
      const earlier = rows.length > limit ? cursor(matterId, rows[limit - 1]!.seq) : null
      return { items: rows.slice(0, limit).reverse().map(row => {
        const payload = JSON.parse(row.payload_json) as TerminalStepPayload
        const step = !includeHookMessages || payload.kind ? payload : { kind: row.kind === 'user_message' ? 'you' as const : 'said' as const,
          text: payload.text, full: payload.full ?? payload.text, at: row.created_at }
        const recovered = (step.kind === 'you' || step.kind === 'said') && row.item_key ? recoverSpeech?.(row.item_key, step) : undefined
        return { ...(recovered ?? step), id: row.seq.toString(36) }
      }), earlier }
    },
    recent(matterId, max) {
      return db.query<{ seq: number; payload_json: string }, [string, string, number]>("SELECT seq, payload_json FROM matter_items WHERE matter_id=? AND item_key LIKE ? AND kind!='system' ORDER BY seq DESC LIMIT ?").all(matterId, like, max)
        .reverse().map(r => { const p = JSON.parse(r.payload_json) as Record<string, unknown>; return p.images ? { ...p, id: r.seq.toString(36) } : p })
    },
  }
}
