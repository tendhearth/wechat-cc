/** 自查要读的两样账(只读)。 */
import type { Db } from '../../lib/db'

/** 这个对话最近几轮各等了多久才开口(chat-turns.ts 记的 ttftMs),新的在前。 */
export function recentFirstReplies(db: Db, matterId: string, limit = 10): Array<{ at: number; firstMs: number }> {
  return db.query<{ at: number; firstMs: number }, [string, number]>(
    `SELECT started_at at, json_extract(policy_json,'$.ttftMs') firstMs FROM matter_turns
     WHERE matter_id=? AND json_extract(policy_json,'$.ttftMs') IS NOT NULL ORDER BY started_at DESC LIMIT ?`).all(matterId, limit)
}

/** 某个时刻以后排队排到过期、没说出去的话。CC 自己挑来说的(initiative)不算:过期了本来就不必说。 */
export function expiredNotices(db: Db, chatId: string, since: number): Array<{ kind: string; at: number }> {
  return db.query<{ kind: string; at: number }, [string, number]>(
    `SELECT kind, at FROM speech_log WHERE chat_id=? AND at>=? AND outcome='dropped' AND reason='expired' AND origin<>'initiative' ORDER BY at`).all(chatId, since)
}
