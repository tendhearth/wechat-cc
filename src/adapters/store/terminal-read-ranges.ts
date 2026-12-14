import type { Db } from '../../lib/db'
import { TERMINAL_JUMP_BYTES } from '../../lib/terminal-record'

/** Offsets can remain valid across a large forward jump. A rewind, overlap or missing generation breaks the chain. */
export function makeTerminalForwardReadCheck(db: Db) {
  const range = db.query<{ first: number | null; last: number; minSeq: number; maxSeq: number }, [string, string]>(`
    SELECT min(CAST(substr(item_key,length(?2)) AS INTEGER)) AS first,
      max(CAST(substr(item_key,length(?2)) AS INTEGER)) AS last, min(seq) AS minSeq, max(seq) AS maxSeq
    FROM matter_items WHERE matter_id=?1 AND item_key GLOB ?2
  `)
  return (matterId: string, older: number, current: number): boolean => {
    if (older >= current) return false
    let previous: { last: number; maxSeq: number } | undefined
    for (let gen = older; gen <= current; gen++) {
      // ?2 ends in '*', so its length is the one-based start of the byte offset in t:<gen>:<offset>:<n>.
      const row = range.get(matterId, 't:' + gen + ':*')
      if (!row || row.first === null) return false
      if (previous && (row.minSeq <= previous.maxSeq || row.first - previous.last <= TERMINAL_JUMP_BYTES)) return false
      previous = row
    }
    return true
  }
}
