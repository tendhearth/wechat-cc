import type { ProjectRef } from '../../domain/remote-project'
import type { Db } from '../../lib/db'

/**
 * followed-project-memory.ts —— 手上存的项目近况只读缓存(v131)。
 * 只放从家里拿回来的近况和项目标识(不含本机路径);家里撤销「我的电脑」时整表清空。
 */
export interface CachedProjectMemory {
  projectKey: string
  project: ProjectRef
  context: string
  reason: string
  fetchedAt: number
}

interface Row {
  project_key: string
  project_json: string
  context: string
  reason: string
  fetched_at: number
}

function parseRow(r: Row): CachedProjectMemory | null {
  try {
    const project = JSON.parse(r.project_json) as ProjectRef
    if (!project || typeof project.folder !== 'string' || !project.folder) return null
    return { projectKey: r.project_key, project, context: r.context, reason: r.reason, fetchedAt: r.fetched_at }
  } catch {
    return null
  }
}

export function makeFollowedProjectMemory(db: Db, maxRows = 200) {
  const cap = Math.max(1, maxRows)
  return {
    get(projectKey: string): CachedProjectMemory | null {
      const r = db.query<Row, [string]>(
        'SELECT project_key, project_json, context, reason, fetched_at FROM followed_project_memory WHERE project_key = ?',
      ).get(projectKey)
      return r ? parseRow(r) : null
    },
    put(projectKey: string, project: ProjectRef, context: string, reason: string, fetchedAt: number): void {
      db.transaction(() => {
        db.query(`
          INSERT INTO followed_project_memory(project_key, project_json, context, reason, fetched_at)
          VALUES(?, ?, ?, ?, ?)
          ON CONFLICT(project_key) DO UPDATE SET
            project_json = excluded.project_json,
            context = excluded.context,
            reason = excluded.reason,
            fetched_at = excluded.fetched_at
        `).run(projectKey, JSON.stringify(project), context, reason, fetchedAt)
        db.query(`
          DELETE FROM followed_project_memory
          WHERE project_key NOT IN (
            SELECT project_key FROM followed_project_memory ORDER BY fetched_at DESC LIMIT ?
          )
        `).run(cap)
      })()
    },
    listRecent(limit: number): CachedProjectMemory[] {
      const n = Math.max(0, Math.floor(limit))
      if (!n) return []
      return db.query<Row, [number]>(
        'SELECT project_key, project_json, context, reason, fetched_at FROM followed_project_memory ORDER BY fetched_at DESC LIMIT ?',
      ).all(n).map(parseRow).filter((x): x is CachedProjectMemory => x !== null)
    },
    remove(projectKey: string): void {
      db.query('DELETE FROM followed_project_memory WHERE project_key = ?').run(projectKey)
    },
    clear(): number {
      return db.query('DELETE FROM followed_project_memory').run().changes
    },
  }
}

export type FollowedProjectMemory = ReturnType<typeof makeFollowedProjectMemory>
