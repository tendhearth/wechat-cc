import { isAbsolute, relative } from 'node:path'
import type { Db } from '../../lib/db'

/**
 * kept-local.ts —— 主人说「只留在这台」的项目(v130)。会话内容、停下的通知、权限请求都不送回家。
 * 认文件夹用四样:路径、仓库、远端地址、磁盘上的编号(改名、挪走以后路径和仓库都变,编号不变)。
 * 取消时不删行,记下那一刻的号:关着期间说的话以后也不送。
 */
export interface FolderFacts {
  /** 报来的写法和真实路径。 */
  paths: string[]
  /** .git 的位置(projectIdentity().key)。 */
  key: string | null
  /** 远端仓库 host/owner/repo。 */
  repo: string | null
  /** 这个文件夹、它的每一层上级、它的仓库在磁盘上的编号。 */
  marks: string[]
  /** 文件夹不在了、仓库指向的位置不在了:说不清它是哪个项目。 */
  unclear: boolean
}
interface Row { root: string; key: string | null; repo: string | null; marks: string; until: number | null }
const inside = (path: string, root: string) => { const r = relative(root, path); return r === '' || (!isAbsolute(r) && !/^\.\.(?:[\\/]|$)/.test(r)) }

export function makeKeptLocal(db: Db, now: () => number = () => Date.now()) {
  const rows = () => db.query<Row, []>('SELECT root, project_key AS key, repo, marks, released_at AS until FROM kept_local ORDER BY root').all()
  const same = (r: Row, f: FolderFacts) => (!!f.key && r.key === f.key) || (!!f.repo && r.repo === f.repo)
    || f.paths.some(p => inside(p, r.root)) || (JSON.parse(r.marks) as string[]).some(m => f.marks.includes(m))
  return {
    /** 现在设着的。 */
    list: (): string[] => rows().filter(r => r.until === null).map(r => r.root),
    /** 一条记录都没有(设过又取消的也算有)。 */
    empty: (): boolean => !db.query('SELECT 1 FROM kept_local LIMIT 1').get(),
    /** marks:只放这个文件夹自己和它的仓库的编号,不放上级的。 */
    add(root: string, f: Pick<FolderFacts, 'key' | 'repo'>, marks: string[]): void {
      db.query(`INSERT INTO kept_local(root,project_key,repo,marks,released_at,added_at) VALUES(?,?,?,?,NULL,?)
        ON CONFLICT(root) DO UPDATE SET project_key=excluded.project_key, repo=excluded.repo, marks=excluded.marks, released_at=NULL`).run(root, f.key, f.repo, JSON.stringify(marks), now())
    },
    release(f: FolderFacts): boolean {
      const hit = rows().filter(r => r.until === null && same(r, f))
      for (const r of hit) db.query('UPDATE kept_local SET released_at=(SELECT value FROM matter_log_cursor WHERE id=1) WHERE root=?').run(r.root)
      return hit.length > 0
    },
    /** 这个文件夹里,到第几号为止的话不能送:Infinity ⇒ 现在就设着;0 ⇒ 没设过。 */
    until(f: FolderFacts): number {
      return Math.max(0, ...rows().filter(r => f.unclear || same(r, f)).map(r => r.until ?? Infinity))
    },
  }
}
export type KeptLocal = ReturnType<typeof makeKeptLocal>
