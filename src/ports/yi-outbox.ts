/**
 * 乙 v3 hand outbox — completed task results the brain has not acked yet.
 * A hand persists them so a result produced while the socket was down (or
 * across a hand restart) is replayed in the next `initialize` instead of lost.
 * Pure interface; the file implementation lives in adapters/yi-outbox.
 */
import type { YiOutboxItem } from '../domain/yi-protocol'

export interface YiOutboxState { completed: YiOutboxItem[] }

export interface YiOutboxStore {
  load(): YiOutboxState
  save(state: YiOutboxState): void
}
