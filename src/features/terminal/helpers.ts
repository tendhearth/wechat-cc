/**
 * helpers.ts —— 一条终端会话派出去的小助手(Claude 的 subagent、Codex 的 spawn_agent):各自在做什么、用哪个模型、做完没有。
 * 设计稿 docs/superpowers/specs/2026-12-28-session-helpers-design.md。
 *
 * 只读两家自己写在这台电脑上的记录,不存库、不送回家、不花额度:
 *   Claude  <会话>.jsonl 旁边的 <会话>/subagents/agent-<id>.jsonl,配一份 .meta.json(派的什么活、哪种、做完没有)
 *   Codex   同一个 sessions 目录里另一份 rollout,第一行写着 parent_thread_id 和 agent_path(名字就是活)
 * 步的说法和会话正文同一套(cli-activity 的 feedActivity:同样过滤、打码)。
 */
import { readdirSync, statSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import type { CliHelperT } from '@wechat-cc/protocol/desktop-api'
import { redactSecrets } from '../../domain/cli-transcript'
import { readJsonFile } from '../../lib/read-json-file'
import { readTerminalBytes, TERMINAL_JUMP_BYTES, TERMINAL_RECORD_BYTES } from '../../lib/terminal-record'
import type { TerminalStepPayload } from '../../ports/terminal-steps'
import { feedActivity } from './cli-activity'

export const HELPERS_MAX = 100
/** 这么久没写过记录、又没说做完 ⇒ 当它停了(和会话列表的 30 分钟同一个数)。 */
export const HELPER_STALE_MS = 30 * 60_000
/** 「几个在做」这么久才重数一次。 */
export const HELPER_COUNT_MS = 3_000
/** Codex 的小助手按日期目录找:会话开头那天起、和最近,各看这么多天(隔很久又接着说的会话也找得到)。 */
const CODEX_DAYS = 14
/** 第一行(session_meta)实测最长 20 KB。 */
const HEAD_BYTES = 128 * 1024
/** 点开一个最多给最近这么多步。 */
export const HELPER_STEPS_MAX = 100
const JOB_MAX = 200

export type HelperSession = { session_id: string; source: string; transcript_path: string }
type Row = Record<string, unknown>
type Read = { model: string | null; items: Array<TerminalStepPayload & { id: string }>; cut: boolean; closed: 'done' | 'stopped' | null; startedAt: number | null }
type Found = { id: string; path: string; job: string; kind: string | null; model: string | null; parent: string | null; finished: boolean }

const obj = (v: unknown): Row => v && typeof v === 'object' && !Array.isArray(v) ? v as Row : {}
const str = (v: unknown): string | null => typeof v === 'string' && v.trim() ? v.trim() : null
const names = (dir: string): string[] => { try { return readdirSync(dir) } catch { return [] } }
const rowOf = (line: string): Row => { try { return obj(JSON.parse(line)) } catch { return {} } }
const clip = (text: string) => { const t = redactSecrets(text).replace(/\s+/g, ' ').trim(); return t.length > JOB_MAX ? t.slice(0, JOB_MAX - 1) + '…' : t }

export function makeHelpers(deps: { now?: () => number } = {}) {
  const now = deps.now ?? Date.now
  // 记录只会变长:大小和时间没变就不重读。Codex 的第一行写完就不变。
  const reads = new Map<string, { key: string; value: Read }>(), heads = new Map<string, Row>()
  const keep = <T>(map: Map<string, T>, key: string, value: T): T => {
    map.delete(key); map.set(key, value)
    if (map.size > 2_000) map.delete(map.keys().next().value!)
    return value
  }

  function headOf(path: string): Row {
    const known = heads.get(path)
    if (known) return keep(heads, path, known)
    try {
      const text = readTerminalBytes(path, 0, Math.min(statSync(path).size, HEAD_BYTES)).toString('utf8'), end = text.indexOf('\n')
      // 第一行还没写完 ⇒ 这次不算,也不记住
      return end < 0 ? {} : keep(heads, path, obj(rowOf(text.slice(0, end)).payload))
    } catch { return {} }
  }

  function readOf(path: string, source: 'claude' | 'codex'): Read {
    const at = statSync(path), key = `${at.size}:${at.mtimeMs}`, known = reads.get(path)
    if (known?.key === key) return known.value
    // 最后一条自己就比这一截还长 ⇒ 往前多读,直到至少有一整行
    let from = at.size, text = ''
    for (let span = TERMINAL_RECORD_BYTES; from > 0 && span <= TERMINAL_JUMP_BYTES; span *= 4) {
      from = Math.max(0, at.size - span)
      text = readTerminalBytes(path, from, at.size).toString('utf8')
      if (!from) break
      const nl = text.indexOf('\n')
      if (nl >= 0 && nl < text.length - 1) { text = text.slice(nl + 1); break }
      text = ''
    }
    const items: Read['items'] = [], waiting = new Map<string, [number, boolean]>()
    feedActivity<number>(text, source, {
      last: () => items.length ? { ref: items.length - 1, item: items.at(-1)! } : null,
      push: (item, pos) => items.push({ ...item, id: `${pos.line}-${pos.index}` }) - 1,
      update: (ref, item) => { items[ref] = { ...item, id: items[ref]!.id } },
      claim: (call, ref, output) => { waiting.set(call, [ref, output]) },
      take: call => { const hit = waiting.get(call); if (!hit) return null; waiting.delete(call); return { ref: hit[0], item: items[hit[0]]!, keepOutput: hit[1] } },
    }, from)
    let model: string | null = null, closed: Read['closed'] = null
    for (const line of text.split('\n')) {
      const row = rowOf(line), payload = obj(row.payload)
      if (source === 'claude') { const m = str(obj(row.message).model); if (m && m !== '<synthetic>') model = m; continue }
      if (row.type === 'turn_context') model = str(payload.model) ?? model
      if (row.type !== 'event_msg') continue
      if (payload.type === 'task_started') closed = null
      if (payload.type === 'task_complete') closed = 'done'
      if (payload.type === 'turn_aborted') closed = 'stopped'
    }
    if (from && !model && source === 'codex') {
      for (const line of readTerminalBytes(path, 0, TERMINAL_RECORD_BYTES).toString('utf8').split('\n')) {
        const row = rowOf(line)
        if (row.type === 'turn_context') { model = str(obj(row.payload).model); if (model) break }
      }
    }
    return keep(reads, path, { key, value: { model, items: items.slice(-HELPER_STEPS_MAX), cut: from > 0 || items.length > HELPER_STEPS_MAX, closed, startedAt: at.birthtimeMs || null } }).value
  }

  function claude(s: HelperSession): Found[] {
    const dir = join(s.transcript_path.replace(/\.jsonl$/, ''), 'subagents')
    return names(dir).flatMap(name => {
      const id = /^agent-([A-Za-z0-9_-]{1,120})\.jsonl$/.exec(name)?.[1]
      if (!id) return []
      let meta: Row = {}
      try { meta = obj(readJsonFile(join(dir, `agent-${id}.meta.json`))) } catch { /* 老版本没有这份 */ }
      const kind = str(meta.agentType), model = str(meta.model)
      return [{ id, path: join(dir, name), job: str(meta.description) ?? '', kind: kind === 'general-purpose' ? null : kind, model: model === 'inherit' ? null : model, parent: null, finished: meta.finished === true }]
    })
  }

  function codex(s: HelperSession): Found[] {
    // …/sessions/年/月/日/rollout-….jsonl
    const root = dirname(dirname(dirname(dirname(s.transcript_path)))), day = /(\d{4})[\\/](\d{2})[\\/](\d{2})[\\/][^\\/]+$/.exec(s.transcript_path)
    if (!day) return []
    const start = Date.UTC(+day[1]!, +day[2]! - 1, +day[3]!), children = new Map<string, Found[]>()
    const dayOf = (at: number) => new Date(at).toISOString().slice(0, 10), days = new Set<string>()
    // 目录按当地日期起名,所以多看到明天
    for (let i = 0; i < CODEX_DAYS; i++) { days.add(dayOf(start + i * 86_400_000)); const late = now() + (1 - i) * 86_400_000; if (late >= start) days.add(dayOf(late)) }
    for (const date of days) {
      const [y, m, d] = date.split('-'), dir = join(root, y!, m!, d!)
      for (const name of names(dir)) {
        if (!name.endsWith('.jsonl') || join(dir, name) === s.transcript_path) continue
        const path = join(dir, name), head = headOf(path), spawn = obj(obj(obj(head.source).subagent).thread_spawn)
        const id = str(head.id), parent = str(spawn.parent_thread_id)
        if (!id || !parent) continue
        const job = basename(str(spawn.agent_path) ?? '').replaceAll('_', ' ') || str(spawn.agent_nickname) || ''
        children.set(parent, [...(children.get(parent) ?? []), { id, path, job, kind: str(spawn.agent_role), model: null, parent: parent === s.session_id ? null : parent, finished: false }])
      }
    }
    // 小助手还能再派小助手:从这条会话往下找
    const out: Found[] = [], seen = new Set([s.session_id])
    for (const parent of seen) for (const child of children.get(parent) ?? []) if (!seen.has(child.id)) { seen.add(child.id); out.push(child) }
    return out
  }

  function describe(f: Found, source: 'claude' | 'codex'): { helper: CliHelperT; items: Read['items']; cut: boolean } | null {
    try {
      const read = readOf(f.path, source), touched = statSync(f.path).mtimeMs
      const state = f.finished ? 'done' : read.closed ?? (now() - touched < HELPER_STALE_MS ? 'running' : 'stopped')
      const step = state === 'running' ? read.items.findLast(i => i.kind !== 'you' && !i.notice) : undefined
      const asked = read.items.find(i => i.kind === 'you')?.text
      return {
        items: read.items, cut: read.cut,
        helper: {
          id: f.id, job: clip(f.job || asked || ''), kind: f.kind, model: read.model ?? f.model, state, parent: f.parent,
          startedAt: read.startedAt, updatedAt: touched,
          now: step?.kind === 'step' ? { text: step.text, ...(step.verb ? { verb: step.verb } : {}), ...(step.target ? { target: step.target } : {}) } : null,
        },
      }
    } catch { return null }
  }

  /** 还在做的有几个(小岛的行上写它):只读最近写过的那几份,几秒内再问给同一个数 —— 登记处一有写入小岛就重算一遍。 */
  const counts = new Map<string, { at: number; n: number }>()
  function running(s: HelperSession): number {
    const known = counts.get(s.session_id)
    if (known && now() - known.at < HELPER_COUNT_MS) return known.n
    const n = found(s).filter(f => {
      try { return !f.finished && now() - statSync(f.path).mtimeMs < HELPER_STALE_MS && !readOf(f.path, s.source as 'claude' | 'codex').closed } catch { return false }
    }).length
    return keep(counts, s.session_id, { at: now(), n }).n
  }

  const found = (s: HelperSession) => s.source === 'claude' ? claude(s) : s.source === 'codex' ? codex(s) : []
  return {
    running,
    /** 先派的在前;多了只留最近的。 */
    list(s: HelperSession): CliHelperT[] {
      return found(s).flatMap(f => describe(f, s.source as 'claude' | 'codex')?.helper ?? [])
        .sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0)).slice(-HELPERS_MAX)
    },
    /** 点开一个:它做的每一步和最后说的话。不是这条会话派的 ⇒ null。 */
    open(s: HelperSession, id: string) {
      const f = found(s).find(x => x.id === id)
      return f ? describe(f, s.source as 'claude' | 'codex') : null
    },
  }
}
