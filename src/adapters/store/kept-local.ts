import { isAbsolute, relative } from 'node:path'
import type { Db } from '../../lib/db'

/**
 * kept-local.ts —— 主人说「只留在这台」的项目(v130)。会话内容、停下的通知、权限请求都不送回家。
 * 认文件夹用四样:路径、仓库、远端地址、磁盘上的编号(改名、挪走以后路径和仓库都变,编号不变)。
 * 取消时不删行,记下那一刻的号和时间:关着期间说的话以后也不送(有的话要等一轮结束才读进库,只比号会漏)。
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
  /** marks 里属于它自己(和它的仓库)的那几个,不含上级。 */
  own: string[]
  /** 文件夹不在了、仓库指向的位置不在了:说不清它是哪个项目。 */
  unclear: boolean
}
interface Row { root: string; key: string | null; repo: string | null; marks: string; until: number | null; at: number | null }
/** active ⇒ 现在就只留在这台;否则到第几号、几点为止的不送。guess ⇒ 认不出是哪个文件夹,只是保险起见。 */
export interface Hold { active: boolean; cursor: number; at: number; guess?: boolean }
const inside = (path: string, root: string) => { const r = relative(root, path); return r === '' || (!isAbsolute(r) && !/^\.\.(?:[\\/]|$)/.test(r)) }

export function makeKeptLocal(db: Db, now: () => number = () => Date.now()) {
  const rows = () => db.query<Row, []>('SELECT root, project_key AS key, repo, marks, released_cursor AS until, released_at AS at FROM kept_local ORDER BY root').all()
  const meets = (r: Row, marks: string[]) => (JSON.parse(r.marks) as string[]).some(m => marks.includes(m))
  /** 就是名单上的这一项(不是在它里面)。 */
  const exact = (r: Row, f: FolderFacts) => (!!f.key && r.key === f.key) || (!!f.repo && r.repo === f.repo) || f.paths.includes(r.root) || meets(r, f.own)
  const covers = (r: Row, f: FolderFacts) => exact(r, f) || f.paths.some(p => inside(p, r.root)) || meets(r, f.marks)
  return {
    /** 现在设着的。 */
    list: (): string[] => rows().filter(r => r.until === null).map(r => r.root),
    /** 名单此刻的样子(认文件夹的那几样都在内);变没变过拿它比。 */
    stamp: (): string => JSON.stringify(rows()),
    /** 一条记录都没有(设过又取消的也算有)。 */
    empty: (): boolean => !db.query('SELECT 1 FROM kept_local LIMIT 1').get(),
    add(root: string, f: Pick<FolderFacts, 'key' | 'repo' | 'own'>): void {
      db.query(`INSERT INTO kept_local(root,project_key,repo,marks,added_at) VALUES(?,?,?,?,?)
        ON CONFLICT(root) DO UPDATE SET project_key=excluded.project_key, repo=excluded.repo, marks=excluded.marks, released_cursor=NULL, released_at=NULL`).run(root, f.key, f.repo, JSON.stringify(f.own), now())
    },
    /** 取消这一项。still:取消以后还被哪几个上级文件夹管着(那几项要各自取消)。 */
    release(f: FolderFacts): { released: string[]; still: string[] } {
      const active = rows().filter(r => r.until === null), hit = active.filter(r => exact(r, f))
      for (const r of hit) db.query('UPDATE kept_local SET released_cursor=(SELECT value FROM matter_log_cursor WHERE id=1), released_at=? WHERE root=?').run(now(), r.root)
      return { released: hit.map(r => r.root), still: active.filter(r => !hit.includes(r) && covers(r, f)).map(r => r.root) }
    },
    /** f 是 null ⇒ 认不出是哪个文件夹,按在名单里算。没设过 ⇒ null。 */
    hold(f: FolderFacts | null): Hold | null {
      const all = rows(), sure = f ? all.filter(r => covers(r, f)) : [], guess = !sure.length && (!f || f.unclear), hit = guess ? all : sure
      return hit.length ? { ...(guess ? { guess } : {}), active: hit.some(r => r.until === null), cursor: Math.max(...hit.map(r => r.until ?? 0)), at: Math.max(...hit.map(r => r.at ?? 0)) } : null
    },
  }
}
export type KeptLocal = ReturnType<typeof makeKeptLocal>
