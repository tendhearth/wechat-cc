import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import type { LocalHistoryRoots } from '../../daemon/local-import'

const names = (dir: string): string[] => { try { return readdirSync(dir) } catch { return [] } }

/**
 * 这条会话的记录还在不在,在哪。原程序靠它才接得回去。登记里没记路径的(v137 补回来的)按会话号找;
 * Codex 会把旧记录压成 .zst,接着说时它自己解开、写回原来的名字,所以交出去的总是没压的那个名字。
 */
export function findTranscript(s: { source: string; session_id: string; transcript_path?: string | null | undefined }, roots: LocalHistoryRoots): string | null {
  const there = (path: string) => existsSync(path) || existsSync(path + '.zst')
  if (s.transcript_path && there(s.transcript_path)) return s.transcript_path
  if (s.source === 'claude') {
    return names(roots.claudeProjectsRoot).map(dir => join(roots.claudeProjectsRoot, dir, `${s.session_id}.jsonl`)).find(path => existsSync(path)) ?? null
  }
  if (s.source !== 'codex') return null
  const tail = `-${s.session_id}.jsonl`
  // 年 / 月 / 日,近的先找
  const newest = (dir: string) => names(dir).sort().reverse().map(name => join(dir, name))
  for (const year of newest(roots.codexRoot)) for (const month of newest(year)) for (const day of newest(month)) {
    const file = names(day).find(name => name.endsWith(tail) || name.endsWith(tail + '.zst'))
    if (file) return join(day, file.replace(/\.zst$/, ''))
  }
  return null
}
