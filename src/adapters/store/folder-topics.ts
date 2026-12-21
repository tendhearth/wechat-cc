/**
 * folder-topics.ts —— 文件夹挂在哪个话题上(v133;设计稿 2026-12-20-topics-as-backbone-design.md §1)。
 * 一段对话属于哪个话题 = 它所在的文件夹挂在哪个话题上。话题行在「地方」里用虚拟根 /.cc-topics/<话题 id>。
 */
import type { Db } from '../../lib/db'

export const TOPIC_ROOT = '/.cc-topics/'
export const topicRoot = (topicId: string) => `${TOPIC_ROOT}${topicId}`

export interface FolderTopicLink { root: string; topicId: string; title: string; private: boolean; how: 'auto' | 'owner'; at: number }

type Row = { root: string; topic_id: string; topic_title: string; topic_private: number; how: 'auto' | 'owner'; at: number }

export function makeFolderTopics(db: Db) {
  return {
    list(): FolderTopicLink[] {
      return db.query<Row, []>('SELECT * FROM folder_topics ORDER BY root').all()
        .map(r => ({ root: r.root, topicId: r.topic_id, title: r.topic_title, private: r.topic_private === 1, how: r.how, at: r.at }))
    },
    link(l: FolderTopicLink): void {
      db.query(`INSERT INTO folder_topics(root, topic_id, topic_title, topic_private, how, at) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(root) DO UPDATE SET topic_id = excluded.topic_id, topic_title = excluded.topic_title,
          topic_private = excluded.topic_private, how = excluded.how, at = excluded.at`)
        .run(l.root, l.topicId, l.title, l.private ? 1 : 0, l.how, l.at)
    },
    unlink(root: string): void {
      db.query('DELETE FROM folder_topics WHERE root = ?').run(root)
    },
    refuse(root: string, topicId: string, at: number): void {
      db.query('INSERT OR IGNORE INTO folder_topic_refusals(root, topic_id, at) VALUES (?, ?, ?)').run(root, topicId, at)
    },
    refused(root: string, topicId: string): boolean {
      return !!db.query('SELECT 1 FROM folder_topic_refusals WHERE root = ? AND topic_id = ?').get(root, topicId)
    },
    retitle(topicId: string, title: string, isPrivate: boolean): void {
      db.query('UPDATE folder_topics SET topic_title = ?, topic_private = ? WHERE topic_id = ?').run(title, isPrivate ? 1 : 0, topicId)
    },
    repoint(fromTopicId: string, toTopicId: string): void {
      db.query('UPDATE folder_topics SET topic_id = ? WHERE topic_id = ?').run(toTopicId, fromTopicId)
    },
  }
}
export type FolderTopics = ReturnType<typeof makeFolderTopics>
