import { isAbsolute, relative } from 'node:path'
import type { Db } from '../../lib/db'

/** kept-local.ts —— 主人说「只留在这台」的项目(v130)。会话内容、停下的通知、权限请求都不送回家。 */
export interface KeptProject { root: string; key: string | null }
const inside = (path: string, root: string) => { const r = relative(root, path); return r === '' || (!isAbsolute(r) && !/^\.\.(?:[\\/]|$)/.test(r)) }

export function makeKeptLocal(db: Db, now: () => number = () => Date.now()) {
  const list = (): KeptProject[] => db.query<KeptProject, []>('SELECT root, project_key AS key FROM kept_local ORDER BY root').all()
  return {
    list,
    add(root: string, key: string | null): void {
      db.query('INSERT INTO kept_local(root,project_key,added_at) VALUES(?,?,?) ON CONFLICT(root) DO UPDATE SET project_key=excluded.project_key').run(root, key, now())
    },
    remove(root: string, key: string | null): boolean {
      return db.query('DELETE FROM kept_local WHERE root=?1 OR (?2 IS NOT NULL AND project_key=?2)').run(root, key).changes > 0
    },
    /** key:这个文件夹属于哪个仓库;missing:文件夹已经不在了,说不清它是不是其中一个 ⇒ 有名单就当是。 */
    has(path: string, key: string | null, missing: boolean): boolean {
      const rows = list()
      return rows.length > 0 && (missing || rows.some(r => (!!key && r.key === key) || inside(path, r.root)))
    },
  }
}
export type KeptLocal = ReturnType<typeof makeKeptLocal>
