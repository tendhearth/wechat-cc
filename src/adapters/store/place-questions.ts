/**
 * place-questions.ts —— 「地方」里拿不准的那一行要问主人的一件事(v135,话题当骨架 3c)。
 * 一对 (root, kind, topic) 只有一条:答过「不是」就永远不再问;「先不管」30 天后才能重新打开。
 */
import type { Db } from '../../lib/db'

export type PlaceQuestionKind = 'link' | 'rename'
export type PlaceQuestionState = 'open' | 'later' | 'no' | 'yes'
export interface PlaceQuestion { id: number; root: string; kind: PlaceQuestionKind; topicId: string; proposedTitle: string; state: PlaceQuestionState; askedAt: number; answeredAt: number | null }
export const LATER_MS = 30 * 86_400_000

type Row = { id: number; root: string; kind: PlaceQuestionKind; topic_id: string; proposed_title: string; state: PlaceQuestionState; asked_at: number; answered_at: number | null }
const toQ = (r: Row): PlaceQuestion => ({ id: r.id, root: r.root, kind: r.kind, topicId: r.topic_id, proposedTitle: r.proposed_title, state: r.state, askedAt: r.asked_at, answeredAt: r.answered_at })

export function makePlaceQuestions(db: Db) {
  return {
    open(): PlaceQuestion[] {
      return db.query<Row, []>("SELECT * FROM place_questions WHERE state = 'open' ORDER BY id").all().map(toQ)
    },
    get(id: number): PlaceQuestion | null {
      const r = db.query<Row, [number]>('SELECT * FROM place_questions WHERE id = ?').get(id)
      return r ? toQ(r) : null
    },
    find(root: string, kind: PlaceQuestionKind, topicId: string): PlaceQuestion | null {
      const r = db.query<Row, [string, string, string]>('SELECT * FROM place_questions WHERE root = ? AND kind = ? AND topic_id = ?').get(root, kind, topicId)
      return r ? toQ(r) : null
    },
    /** 新问,或「先不管」过了 30 天重新打开;已在问 / 答过 ⇒ false。 */
    ask(q: { root: string; kind: PlaceQuestionKind; topicId: string; proposedTitle: string }, now: number): boolean {
      const was = this.find(q.root, q.kind, q.topicId)
      if (!was) {
        db.query("INSERT INTO place_questions(root, kind, topic_id, proposed_title, state, asked_at) VALUES (?, ?, ?, ?, 'open', ?)").run(q.root, q.kind, q.topicId, q.proposedTitle, now)
        return true
      }
      if (was.state === 'later' && now - (was.answeredAt ?? 0) >= LATER_MS) {
        db.query("UPDATE place_questions SET state = 'open', proposed_title = ?, asked_at = ?, answered_at = NULL WHERE id = ?").run(q.proposedTitle, now, was.id)
        return true
      }
      return false
    },
    /** 只答还在问的;答过 / 没有 ⇒ false。 */
    answer(id: number, state: Exclude<PlaceQuestionState, 'open'>, now: number): boolean {
      return db.query("UPDATE place_questions SET state = ?, answered_at = ? WHERE id = ? AND state = 'open'").run(state, now, id).changes > 0
    },
    /** 问题不成立了(文件夹已挂上、话题没了):悄悄撤掉,不当成主人的回答。 */
    drop(id: number): void {
      db.query("DELETE FROM place_questions WHERE id = ? AND state = 'open'").run(id)
    },
  }
}
export type PlaceQuestions = ReturnType<typeof makePlaceQuestions>
