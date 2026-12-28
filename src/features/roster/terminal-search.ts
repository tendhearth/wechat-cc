import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, sep } from 'node:path'
import { redactSecrets } from '../../domain/cli-transcript'
import { executorNames } from '../../domain/provider-display-names'
import { makeFirstTerminalMessageReader } from '../../adapters/store/terminal-steps'
import type { Db } from '../../lib/db'
import { isScratchMatter, temporary } from '../../lib/topic-provenance'
import { placeKey } from './places-reader'
import { localRootOf, makeProjectRoot, makeRepoOf, SCRATCH_PREFIX } from './project-root'

export const TERMINAL_SEARCH_DEFAULT_LIMIT = 20
export const TERMINAL_SEARCH_MAX_LIMIT = 50

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
const projectRoot = makeProjectRoot()
const repoOf = makeRepoOf()

/** Offsets are UTF-16 for String.slice. Both edges of the highlight and excerpt are grapheme boundaries. */
function excerpt(text: string, start: number, length: number) {
  let from = 0, to = text.length, first = start, end = start + length
  const offsets: number[] = []
  let following = 0
  for (const { index, segment } of graphemes.segment(text)) {
    const next = index + segment.length
    if (next <= start) { offsets.push(index); continue }
    if (index <= start) {
      first = index
      from = offsets.at(-40) ?? 0
    }
    if (index < start + length) end = next
    else if (++following > 40) { to = index; break }
  }
  const prefix = from > 0 ? '…' : ''
  return { snippet: prefix + text.slice(from, to) + (to < text.length ? '…' : ''), matchStart: prefix.length + first - from, matchLength: end - first }
}

interface Session {
  lastAt: number | null
  sessionId: string
  cwd: string
  source: string
  machine: string | null
  origin: string | null
  followed: string | null
  title: string
  path: string | null
}

type Speech = { matter_id: string; kind: string; payload_json: string; created_at: number }

/** 说过的话的正文;步骤、空的 ⇒ null。 */
function spoken(row: Pick<Speech, 'payload_json'>): string | null {
  const payload = JSON.parse(row.payload_json) as { text?: unknown; full?: unknown } | null
  const value = typeof payload?.full === 'string' && payload.full ? payload.full : payload?.text
  return typeof value === 'string' ? value : null
}

/** 没记下是哪台电脑、主目录这台又没有的(大脑搬过家):不能说成就在这台。 */
const ELSEWHERE = '另一台电脑'
const elsewhere = (cwd: string) => { const home = /^\/(?:Users|home)\/[^/]+/.exec(cwd)?.[0]; return !!home && !existsSync(home) }

/**
 * 会话的文件夹不在了(清掉的工作副本、搬家前那台上的):说过的话还在,不能跟着找不到。
 * 工作副本认回它的项目;不然看主目录里还在的上一层是哪个项目;都没有就用文件夹自己的名字。
 */
function goneRoot(cwd: string, root: typeof projectRoot): string | null {
  if (!isAbsolute(cwd) || existsSync(cwd)) return null
  const path = cwd.replace(/[\\/]\.[a-z]+[\\/]worktrees[\\/].*$/, '')
  for (let dir = path; dir.startsWith(homedir() + sep); dir = dirname(dir)) { const known = root(dir); if (known) return known }
  return path
}

/** 一件终端事是哪条会话、在哪个地方;不是主人的、临时目录里的 ⇒ null。 */
function sessionLookup(db: Db, owner: string | null, machine: string, root: typeof projectRoot) {
  const session = db.query<Session, [string, string | null]>(`
    SELECT c.session_id AS sessionId, c.cwd, c.source, c.machine, c.origin_agent AS origin, c.last_event_at AS lastAt,
           (SELECT hand_id FROM followed_matters WHERE matter_id=m.id) AS followed,
           m.title, m.project_path AS path
    FROM matters m JOIN matter_bindings b ON b.matter_id=m.id AND b.surface='cli'
    JOIN cli_sessions c ON c.session_id=b.surface_key
    WHERE m.id=? AND m.kind='terminal' AND m.origin_surface='cli' AND m.initiator='owner'
      AND m.archived_at IS NULL AND (m.owner_chat_id=? OR m.owner_chat_id IS NULL)
    ORDER BY b.last_seen_at DESC, c.session_id LIMIT 1
  `)
  const placeRoots = () => db.query<{ root: string }, []>('SELECT root FROM places ORDER BY position, key').all().map(r => r.root)
  return (matterId: string) => {
    const row = session.get(matterId, owner)
    const ours = row && (row.followed ? row.origin === row.followed : !row.origin && (!row.machine || row.machine === machine))
    const own = row && ours && !isScratchMatter(row.title, row.path) && !temporary(row.cwd) ? root(row.cwd) ?? goneRoot(row.cwd, root) : null
    const path = own && row?.followed ? localRootOf(own, placeRoots(), repoOf) : own
    return row && path && !path.startsWith(SCRATCH_PREFIX) && !temporary(path)
      ? { sessionId: row.sessionId, source: row.source, placeKey: placeKey(path), project: basename(path) || path, computer: row.machine ?? (elsewhere(row.cwd) ? ELSEWHERE : null), lastAt: row.lastAt }
      : null
  }
}

/** 只扫双方说的话(主脑上 3.7 万条、2000 万字约 60 毫秒),全部都找,不设「最近多少步」。 */
export function searchTerminalSpeech(db: Db, owner: string | null, machine: string, q: string, limit: number, root = projectRoot) {
  const matcher = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'iu')
  // seq is per matter. The INTEGER PRIMARY KEY gives a global insertion order
  // and lets SQLite walk backwards without sorting older steps.
  const steps = db.query<Speech, []>("SELECT matter_id, kind, payload_json, created_at FROM matter_items WHERE kind IN ('user_message','agent_message') ORDER BY id DESC")
  const lookup = sessionLookup(db, owner, machine, root)
  const found = new Map<string, ReturnType<typeof lookup>>()
  const counts = new Map<string, number>()
  const hits = []
  for (const step of steps.iterate()) {
    const known = found.get(step.matter_id)
    if (known === null || (known && (counts.get(known.sessionId) ?? 0) >= 3)) continue
    const value = spoken(step)
    const match = value === null ? null : matcher.exec(value)
    if (value === null || !match) continue
    const details = known ?? lookup(step.matter_id)
    if (!known) found.set(step.matter_id, details)
    if (!details) continue
    const count = counts.get(details.sessionId) ?? 0
    if (count >= 3) continue
    counts.set(details.sessionId, count + 1)
    const { sessionId, source, placeKey, project } = details
    hits.push({ sessionId, source, placeKey, project, who: step.kind === 'user_message' ? 'you' as const : 'said' as const, at: step.created_at, ...excerpt(value, match.index, match[0].length) })
    if (hits.length >= limit) break
  }
  return hits
}

export interface FoundSession {
  /** 主人开头说的那一句 —— 认得出是哪条会话。 */
  opening: string
  project: string
  /** 在哪台电脑上;null = CC 住的这台。 */
  computer: string | null
  app: string
  sessionId: string
  /** 最后一次有动静。 */
  lastAt: number | null
  /** 这次找到的记忆里,有几条出自这条会话。 */
  notes: number
  said: Array<{ who: 'you' | 'said'; at: number; text: string }>
}

const FIND_TERMS_MAX = 6, FIND_QUOTES = 3
const oneLine = (s: string) => s.replace(/\s+/gu, ' ').trim()

/**
 * 「在哪聊的」:几个关键词,各条会话说过的话全部找一遍,按会话排。少见的词更算数,对上的词多的在前;
 * 记忆条目自己带着出处(sources:事 → 条数),这些会话直接算找到,不用词也对得上。
 */
export function findSessions(db: Db, owner: string | null, machine: string, query: string, limit: number, sources: ReadonlyMap<string, number> = new Map(), root = projectRoot): FoundSession[] {
  const terms = [...new Set(query.normalize('NFKC').toLowerCase().split(/[\s,，、。;；|/]+/u).filter(Boolean))].slice(0, FIND_TERMS_MAX)
  const lookup = sessionLookup(db, owner, machine, root)
  const seen = new Map<string, { details: NonNullable<ReturnType<typeof lookup>>; terms: Map<string, number>; together: number; said: Array<{ hits: number; row: Speech; text: string; at: number; length: number }> } | null>()
  const open = (id: string) => {
    if (!seen.has(id)) { const details = lookup(id); seen.set(id, details && { details, terms: new Map(), together: 0, said: [] }) }
    return seen.get(id)
  }
  for (const id of sources.keys()) open(id)
  if (terms.length) {
    // 先让 SQLite 按原文粗筛(库里是 JSON,词也先转成 JSON 里的写法),剩下的再解析
    const rows = db.query<Speech, string[]>(`SELECT matter_id, kind, payload_json, created_at FROM matter_items
      WHERE kind IN ('user_message','agent_message') AND (${terms.map(() => 'instr(lower(payload_json),?)>0').join(' OR ')}) ORDER BY id DESC`)
    for (const row of rows.iterate(...terms.map(t => JSON.stringify(t).slice(1, -1)))) {
      const s = open(row.matter_id)
      const text = s && spoken(row)
      if (!s || !text) continue
      const lower = text.toLowerCase(), hit = terms.filter(t => lower.includes(t))
      if (!hit.length) continue
      for (const t of hit) s.terms.set(t, (s.terms.get(t) ?? 0) + 1)
      s.together = Math.max(s.together, hit.length)
      const at = lower.length === text.length ? lower.indexOf(hit[0]!) : 0
      s.said.push({ hits: hit.length, row, text, at, length: hit[0]!.length })
      // 对上词多的留着;一样多时主人自己说的、更近的在前
      if (s.said.length > FIND_QUOTES * 4) s.said = best(s.said)
    }
  }
  const found = [...seen].flatMap(([id, s]) => s ? [{ id, ...s }] : [])
  const weight = new Map(terms.map(t => [t, 0.1 + Math.log(found.length / Math.max(1, found.filter(s => s.terms.has(t)).length))]))
  // 反复说到的比顺口提到一次的算数(取对数,长会话不靠字多取胜);几个词在同一句里一起出现的再加一点
  const score = (s: typeof found[number]) => [...s.terms].reduce((n, [t, times]) => n + weight.get(t)! * (1 + Math.log(times) / 2), 0)
    + (s.together > 1 ? s.together / terms.length : 0) + Math.min(3, sources.get(s.id) ?? 0) + (sources.get(s.id) ?? 0) / 1000 // 都够 3 条时,出得多的在前
  const first = makeFirstTerminalMessageReader(db)
  return found.map(s => ({ ...s, score: score(s) }))
    .sort((a, b) => b.score - a.score || (b.details.lastAt ?? 0) - (a.details.lastAt ?? 0))
    .slice(0, limit)
    .map(({ id, details, said }) => {
      return {
        opening: Array.from(oneLine(redactSecrets(first(id, details.sessionId, details.source) ?? ''))).slice(0, 80).join(''),
        project: details.project, computer: details.computer, app: details.source, sessionId: details.sessionId, lastAt: details.lastAt,
        notes: sources.get(id) ?? 0,
        said: best(said).slice(0, FIND_QUOTES).map(h => ({ who: h.row.kind === 'user_message' ? 'you' as const : 'said' as const, at: h.row.created_at, text: oneLine(redactSecrets(excerpt(h.text, h.at, h.length).snippet)) })),
      }
    })
}

/** 这些条目各出自哪件事:事 → 条数。 */
export function entrySources(db: Db, entryIds: readonly string[]): Map<string, number> {
  return new Map(db.query<{ matter: string; n: number }, [string]>('SELECT matter_id AS matter, count(*) AS n FROM topic_entries WHERE matter_id IS NOT NULL AND id IN (SELECT value FROM json_each(?)) GROUP BY matter_id')
    .all(JSON.stringify(entryIds)).map(r => [r.matter, r.n]))
}

const day = (ms: number) => new Date(ms).toLocaleDateString('sv-SE')

/** 一个话题是在哪聊的,一行话;条目都没记出处 ⇒ null。 */
export function whereDiscussed(db: Db, owner: string, machine: string, topic: { title: string; entries: ReadonlyArray<{ id: string }> }, root = projectRoot): string | null {
  const found = findSessions(db, owner, machine, '', 2, entrySources(db, topic.entries.map(e => e.id)), root)
  if (!found.length) return null
  const one = (s: FoundSession) => `${s.computer ? `${s.computer}上` : '你住的这台上'}的 ${executorNames(s.app).name} 会话(项目 ${s.project}${s.lastAt ? `,最近 ${day(s.lastAt)}` : ''}${s.opening ? `,开头那句「${Array.from(s.opening).slice(0, 40).join('')}」` : ''},${s.notes} 条出自它)`
  return `「${topic.title}」是在这里聊的:${found.map(one).join(';')}`
}

function best<T extends { hits: number; row: Speech }>(said: T[]): T[] {
  return said.sort((a, b) => b.hits - a.hits || Number(b.row.kind === 'user_message') - Number(a.row.kind === 'user_message') || b.row.created_at - a.row.created_at).slice(0, FIND_QUOTES)
}
