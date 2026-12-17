import { createHash } from 'node:crypto'
import type { Db } from '../../lib/db'

/**
 * own-computers.ts —— 哪几只手是主人自己的电脑(v130)。默认都是帮手;升成自己的电脑只写在家里这台的库里。
 * 认的是手的名字加它现在的凭据:撤销、重新配对以后,旧的那份同意不再算数。
 */
const hashOf = (token: string) => createHash('sha256').update(token).digest('hex')

/** source:那台的库编号,没接上过 ⇒ null;mark:最后收下的那一批的记号。 */
export interface OwnComputer { handId: string; source: string | null; through: number; mark: string | null }

export function makeOwnComputers(db: Db, now: () => number = () => Date.now()) {
  return {
    /** 进度留着:先关再开不用从头送。 */
    add(handId: string, token: string): void {
      db.query(`INSERT INTO own_computers(hand_id,token_hash,added_at) VALUES(?,?,?)
        ON CONFLICT(hand_id) DO UPDATE SET token_hash=excluded.token_hash, added_at=excluded.added_at`).run(handId, hashOf(token), now())
    },
    remove(handId: string): boolean {
      return db.query("UPDATE own_computers SET token_hash='' WHERE hand_id=? AND token_hash<>''").run(handId).changes > 0
    },
    /** token:配置里这只手现在的凭据;已经撤销 ⇒ undefined。 */
    active(handId: string, token: string | undefined): OwnComputer | null {
      if (!token) return null
      const r = db.query<{ token_hash: string; source: string | null; through: number; mark: string | null }, [string]>('SELECT token_hash,source,through,mark FROM own_computers WHERE hand_id=?').get(handId)
      return r && r.token_hash === hashOf(token) ? { handId, source: r.source, through: r.through, mark: r.mark } : null
    },
    advance(handId: string, source: string, through: number, mark: string | null): void {
      db.query('UPDATE own_computers SET source=?, through=?, mark=? WHERE hand_id=?').run(source, through, mark, handId)
    },
  }
}
export type OwnComputers = ReturnType<typeof makeOwnComputers>
