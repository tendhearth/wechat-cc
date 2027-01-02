/**
 * 这条会话的项目此刻在本机开着哪些网页(网页点选用,2027-01-02)。
 * 认法:谁在本机听着端口、它的当前目录落在这条会话的项目里、那个端口回的是网页。只看不动,别的电脑上的会话不看。
 */
import { execFile } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { hostname } from 'node:os'
import { dirname, join, sep } from 'node:path'
import type { CliPagesResponseT } from '@wechat-cc/protocol/desktop-api'

interface Deps {
  lookup(id: string): { machine: string | null; cwd: string; origin_agent?: string | null } | null
  machine?: string
  lsof?: (args: string[]) => Promise<string>
  /** 那个端口回的是不是网页;是 ⇒ 它的标题(没写 ⇒ 空串)。 */
  title?: (url: string) => Promise<string | null>
}
const MAX = 6

// lsof 有一部分看不到时也以非零退出,照样用它打出来的
const runLsof = (args: string[]) => new Promise<string>(resolve => {
  execFile(existsSync('/usr/sbin/lsof') ? '/usr/sbin/lsof' : 'lsof', args, { timeout: 4_000, killSignal: 'SIGKILL', maxBuffer: 1 << 20, windowsHide: true }, (_e, out) => resolve(String(out ?? '')))
})
async function readTitle(url: string): Promise<string | null> {
  try {
    const r = await fetch(url, { headers: { accept: 'text/html' }, redirect: 'manual', signal: AbortSignal.timeout(1_500) })
    if (r.status >= 300 && r.status < 400) { void r.body?.cancel(); return '' }
    if (!/text\/html/i.test(r.headers.get('content-type') ?? '')) { void r.body?.cancel(); return null }
    const title = /<title[^>]*>([^<]{1,200})/i.exec((await r.text()).slice(0, 20_000))?.[1] ?? ''
    return title.replace(/\s+/g, ' ').trim().slice(0, 60)
  } catch { return null }
}
const real = (p: string) => { try { return realpathSync(p) } catch { return p } }
/** 会话在子文件夹里、开发服务器从仓库根起(或反过来)也算同一个项目。 */
function projectRoot(cwd: string): string {
  for (let d = cwd; ; d = dirname(d)) {
    if (existsSync(join(d, '.git'))) return d
    if (dirname(d) === d) return cwd
  }
}
/** lsof -F 的输出:p 开头是进程,n 开头是它名下的一条。 */
function byPid(out: string): Map<number, string[]> {
  const all = new Map<number, string[]>()
  let rows: string[] | undefined
  for (const line of out.split('\n')) {
    if (line[0] === 'p') all.set(Number(line.slice(1)), rows = all.get(Number(line.slice(1))) ?? [])
    else if (line[0] === 'n') rows?.push(line.slice(1))
  }
  return all
}

export function makeSessionPages(d: Deps) {
  const lsof = d.lsof ?? runLsof, title = d.title ?? readTitle, machine = d.machine ?? hostname()
  return async (sessionId: string): Promise<CliPagesResponseT> => {
    const s = d.lookup(sessionId)
    if (!s?.cwd || s.origin_agent || s.machine && s.machine !== machine) return { ok: true, here: false, pages: [] }
    const listening = byPid(await lsof(['-nP', '-iTCP', '-sTCP:LISTEN', '-Fpn']))
    if (!listening.size) return { ok: true, here: true, pages: [] }
    const root = projectRoot(real(s.cwd)), cwds = byPid(await lsof(['-a', '-d', 'cwd', '-p', [...listening.keys()].join(','), '-Fpn']))
    const ports = new Set<number>()
    for (const [pid, names] of listening) {
      const at = cwds.get(pid)?.[0]
      if (at && (real(at) + sep).startsWith(root + sep)) for (const n of names) { const port = Number(/:(\d+)$/.exec(n)?.[1]); if (port) ports.add(port) }
    }
    const pages = await Promise.all([...ports].sort((a, b) => a - b).slice(0, MAX * 2).map(async port => {
      const url = `http://localhost:${port}/`, t = await title(url)
      return t === null ? null : { url, ...(t ? { title: t } : {}) }
    }))
    return { ok: true, here: true, pages: pages.filter(p => p !== null).slice(0, MAX) }
  }
}
