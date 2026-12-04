import { makeTerminalForwardReadCheck } from './terminal-read-ranges'
import { hostname } from 'node:os'
import { codexContextStart, codexInput, legacyCodexTask } from '../../domain/codex-input'
import { parseTranscript, redactSecrets } from '../../domain/cli-transcript'
import type { Db } from '../../lib/db'
import { makeStoredTerminalRecordReader } from '../../lib/terminal-record'

type State = { path: string; gen: number; offset: number }

/** Most prompts use only the stored projection. Old instruction-shaped imports may have a richer local source. */
export function makeCodexStoredTaskReader(db: Db) {
  const forwardRead = makeTerminalForwardReadCheck(db)
  const registration = db.query<State, [string, string, string]>(`
    SELECT r.path,r.gen,r.offset FROM terminal_reads r JOIN cli_sessions c ON c.session_id=?2
    JOIN matter_bindings b ON b.matter_id=r.matter_id AND b.surface='cli' AND b.surface_key=c.session_id
    WHERE r.matter_id=?1 AND c.source='codex' AND c.transcript_path=r.path AND c.origin_agent IS NULL
      AND (c.machine IS NULL OR c.machine=?3)
      AND (SELECT count(*) FROM matter_bindings WHERE matter_id=?1 AND surface='cli')=1
      AND (SELECT count(*) FROM matter_bindings WHERE surface_key=?2 AND surface='cli')=1
  `)
  return (matterId: string, sessionId: string) => {
    let reader: ReturnType<typeof makeStoredTerminalRecordReader> | null | undefined
    let remaining = 2
    return (key: string | null, text: string, authored: number | null, at: number | null): string => {
      if (authored || !codexContextStart(text)) return text
      if (remaining > 0 && typeof at === 'number' && key?.startsWith('t:')) {
        if (reader === undefined) {
          const state = registration.get(matterId, sessionId, hostname())
          reader = state ? makeStoredTerminalRecordReader(sessionId, { source: 'codex', path: state.path }, () => state, undefined,
            (older, current) => forwardRead(matterId, older, current)) : null
        }
        if (reader) {
          remaining--
          const record = reader(key)
          const input = record && codexInput(record)
          if (input && record && typeof record.timestamp === 'string' && Date.parse(record.timestamp) === at) {
            // Verify the old joined text too: an offset can point at other bytes after a same-path rewrite.
            const payload = record.payload as Record<string, unknown>
            const legacy = { ...record, payload: { ...payload, internal_chat_message_metadata_passthrough: undefined } }
            const prior = parseTranscript(JSON.stringify(legacy), 'codex', 40_000)[0]?.text
            if (prior === text && !(text.length === 40_000 && text.endsWith('…'))) return redactSecrets(input.user)
          }
        }
      }
      return legacyCodexTask(text)
    }
  }
}
