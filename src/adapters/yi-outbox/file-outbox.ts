/**
 * File-backed 乙 hand outbox (one JSON file, 0600 — results can contain code /
 * secrets the agent printed). Missing file ⇒ empty outbox. A corrupt file is
 * also read as empty: the outbox is a best-effort replay cache, and refusing to
 * start a hand over it would be worse than re-running one task.
 */
import { existsSync } from 'node:fs'
import { parseOutboxList } from '../../domain/yi-protocol'
import { writeJsonAtomic } from '../../lib/json-file'
import { readJsonFile } from '../../lib/read-json-file'
import type { YiOutboxState, YiOutboxStore } from '../../ports/yi-outbox'

export function createFileYiOutboxStore(filePath: string): YiOutboxStore {
  return {
    load(): YiOutboxState {
      if (!existsSync(filePath)) return { completed: [] }
      try {
        const raw = readJsonFile<{ completed?: unknown }>(filePath)
        return { completed: parseOutboxList(raw?.completed) ?? [] }
      } catch {
        return { completed: [] }
      }
    },
    save(state: YiOutboxState): void {
      writeJsonAtomic(filePath, { completed: state.completed }, { mode: 0o600 })
    },
  }
}
