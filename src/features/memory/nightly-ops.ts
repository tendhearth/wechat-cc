/**
 * 每晚整理的改动清单:模型只报「新增 / 修改 / 仍成立 / 删除」,这里逐条校验后执行,
 * 再做程序自己的新陈代谢(承诺过期、近况淡出、超长)。写错的那一条丢掉、别的照做(2026-12-24 前是整批作废)。
 */
import { SECTIONS, MEMORY_CAP_CHARS, docChars, sectionChars, parseDue, type MemoryDoc, type MemoryEntry, type Section } from './curated-doc'

export interface NightlyOps {
  /** src:这条依据的素材记号(`c3` = 聊天第 3 行),最多 3 个;只用来记出处,不参与校验(2026-10-20)。 */
  add: Array<{ section: Section; text: string; src?: string[] }>
  update: Array<{ id: string; text: string; reversal: boolean; src?: string[] }>
  confirm: string[]
  remove: Array<{ id: string; reason: string }>
}
export type ExpireReason = 'commitment_past_due' | 'recent_stale' | 'over_cap'
export type AppliedOp =
  | { kind: 'add'; id: string; section: Section; text: string }
  | { kind: 'update'; id: string; section: Section; text: string; before: string; reversal: boolean }
  | { kind: 'remove'; id: string; section: Section; text: string; reason: string }
  | { kind: 'expire'; id: string; section: Section; text: string; reason: ExpireReason }

export const MAX_ENTRY_CHARS = 200
const COMMITMENT_GRACE_DAYS = 7
const RECENT_STALE_DAYS = 14
/** 一晚最多删几条(提示词里也告诉模型)。 */
export const maxRemovals = (entries: number): number => Math.max(2, Math.floor(entries * 0.3))

const isStr = (v: unknown): v is string => typeof v === 'string'
const isSection = (v: unknown): v is Section => isStr(v) && (SECTIONS as readonly string[]).includes(v)

function extractJsonObjectText(raw: string): string | null {
  const fence = /```(?:json)?\s*\n?([\s\S]*?)```/.exec(raw)
  if (fence) {
    const inner = fence[1]!.trim()
    try {
      const v = JSON.parse(inner)
      if (v && typeof v === 'object') return inner
    } catch { /* fall through to brace scan */ }
  }
  const lastBrace = raw.lastIndexOf('}')
  if (lastBrace >= 0) {
    for (let i = 0; i < raw.length; i++) {
      if (raw[i] !== '{' || i >= lastBrace) continue
      const candidate = raw.slice(i, lastBrace + 1)
      try {
        const v = JSON.parse(candidate)
        if (v && typeof v === 'object') return candidate
      } catch { /* try next '{' */ }
    }
  }
  return null
}

/**
 * 条目编号在提示里写成尾注「m:xxxx」;模型时不时把「m:」也抄进 id(10-13 真机:`unknown_id:m:110648`,
 * 那一条明明在 memory.md 里 —— 整晚因此判失败、连败四次)。这里把开头的「m:」去掉;别的照旧严格校验。
 */
const bareId = (id: string) => id.trim().replace(/^m:/i, '')
/** 出处记号:字符串数组才收,取前 3 个;别的形状当没给(不让出处把整晚判失败)。 */
const srcOf = (v: unknown): { src?: string[] } => {
  const list = Array.isArray(v) ? v.filter(isStr).map(t => t.trim()).filter(Boolean).slice(0, 3) : []
  return list.length ? { src: list } : {}
}

export function parseOps(raw: string): NightlyOps | null {
  const text = extractJsonObjectText(raw)
  if (!text) return null
  let j: unknown
  try { j = JSON.parse(text) } catch { return null }
  if (!j || typeof j !== 'object') return null
  const o = j as Record<string, unknown>
  if (!Array.isArray(o.add) || !Array.isArray(o.update) || !Array.isArray(o.confirm) || !Array.isArray(o.remove)) return null
  const add: NightlyOps['add'] = []
  for (const a of o.add as unknown[]) {
    const x = a as Record<string, unknown>
    if (!x || !isSection(x.section) || !isStr(x.text)) return null
    add.push({ section: x.section, text: x.text.trim(), ...srcOf(x.src) })
  }
  const update: NightlyOps['update'] = []
  for (const u of o.update as unknown[]) {
    const x = u as Record<string, unknown>
    if (!x || !isStr(x.id) || !isStr(x.text)) return null
    update.push({ id: bareId(x.id), text: x.text.trim(), reversal: x.reversal === true, ...srcOf(x.src) })
  }
  if (!(o.confirm as unknown[]).every(isStr)) return null
  const confirm = (o.confirm as string[]).map(bareId)
  const remove: NightlyOps['remove'] = []
  for (const r of o.remove as unknown[]) {
    const x = r as Record<string, unknown>
    if (!x || !isStr(x.id)) return null
    remove.push({ id: bareId(x.id), reason: isStr(x.reason) ? x.reason : '' })
  }
  return { add, update, confirm, remove }
}

export function daysBetween(fromDay: string, toDay: string): number {
  return Math.round((Date.parse(`${toDay}T00:00:00Z`) - Date.parse(`${fromDay}T00:00:00Z`)) / 86_400_000)
}

/** 「近况」至少留这么多字:别的栏要地方时不许把它挤光(2026-12 真机:承诺涨到 65 条,近况从 20 条被挤到 0 条)。 */
export const RECENT_KEEP_CHARS = 600

export type NightlyApplied =
  | {
    ok: true; doc: MemoryDoc; applied: AppliedOp[]
    /** 模型写错、只丢掉那一条的(编号不存在、空的、超过 200 字、同一条改两次)。 */
    dropped: string[]
    /** `fit` 时放不下、没写进去的正文。 */
    left: string[]
    /** 有新增 / 修改的正文没写进去(写错的或放不下的)。 */
    lostText: boolean
  }
  | { ok: false; reason: string; chars?: number }

/**
 * 单条写错只丢那一条 —— 一条赔掉一整晚更糟(12-19、12-21 真机各丢过一晚);一条能用的都没剩 ⇒ 整批作废。
 * 一口气删太多仍然整批作废:那多半是模型整个理解错了。
 * 超长:先淡出最旧的近况(留 RECENT_KEEP_CHARS);仍超 ⇒ 'over_cap',由调用方退回去让模型合并。
 * `fit`:模型合并过还是超 ⇒ 放得下多少写多少。程序自己不删承诺和别的栏,只是新的进不来。
 */
export function applyNightly(input: MemoryDoc, ops: NightlyOps, o: ApplyOpts): NightlyApplied {
  const r = applyOnce(input, ops, o)
  if (!r.ok || !r.lostText) return r
  // 有正文没写进去:删除可能是「并进那一条」,照删就真丢了。只留原因本身站得住的删除,重算一遍。
  const remove = ops.remove.filter(x => STANDALONE_REMOVAL.test(x.reason) && !/并|合/.test(x.reason))
  return remove.length === ops.remove.length ? r : applyOnce(input, { ...ops, remove }, o)
}

interface ApplyOpts { today: string; newId: () => string; fit?: boolean }
/** 和别的条目写没写成无关的删除原因(提示词里要求这么写)。 */
const STANDALONE_REMOVAL = /办完|取消|过去|过期|没再提|不再|主人/

function applyOnce(input: MemoryDoc, ops: NightlyOps, o: ApplyOpts): NightlyApplied {
  const doc = structuredClone(input)
  const index = new Map<string, { section: Section; entry: MemoryEntry }>()
  for (const s of SECTIONS) for (const e of doc.sections[s]) if (e.id) index.set(e.id, { section: s, entry: e })

  const dropped: string[] = []
  const known = (id: string) => index.has(id) || (dropped.push(`unknown_id:${id}`), false)
  const textOk = (t: string) => (!!t && t.length <= MAX_ENTRY_CHARS) || (dropped.push('bad_text'), false)
  const unique = () => { const seen = new Set<string>(); return (id: string) => !seen.has(id) && !!seen.add(id) }
  const confirm = [...new Set(ops.confirm)].filter(known)
  const removeOnce = unique()
  const remove = ops.remove.filter(r => removeOnce(r.id) && known(r.id))
  const updateOnce = unique()
  const update = ops.update.filter(u => known(u.id) && textOk(u.text) && (updateOnce(u.id) || (dropped.push(`duplicate_update:${u.id}`), false)))
  // 早就过了期限的承诺不再收进来(收了也会马上过期,还占别人的地方)
  const pastDue = (a: { section: Section; text: string }) => { const due = a.section === '承诺' ? parseDue(a.text) : null; return !!due && daysBetween(due, o.today) > COMMITMENT_GRACE_DAYS }
  const add = ops.add.filter(a => textOk(a.text) && !pastDue(a))
  const badText = update.length < ops.update.length || ops.add.some(a => !a.text || a.text.length > MAX_ENTRY_CHARS)
  if (dropped.length && !confirm.length && !remove.length && !update.length && !add.length) return { ok: false, reason: dropped[0]! }
  if (remove.length > maxRemovals(index.size)) return { ok: false, reason: 'too_many_removals' }

  const applied: AppliedOp[] = []
  const left: string[] = []
  const addedNow = new Set<MemoryEntry>()
  const expire = (s: Section, e: MemoryEntry, reason: ExpireReason) => {
    doc.sections[s] = doc.sections[s].filter(x => x !== e)
    applied.push({ kind: 'expire', id: e.id ?? '', section: s, text: e.text, reason })
  }
  /** 腾出 `extra` 个字的地方:淡出最旧的近况,近况至少留 `keep` 字。腾不够就一条都不动。 */
  const makeRoom = (extra: number, keep: number): boolean => {
    const over = docChars(doc) + extra - MEMORY_CAP_CHARS
    if (over <= 0) return true
    let recent = sectionChars(doc, '近况'), freed = 0
    const fading: MemoryEntry[] = []
    for (const e of [...doc.sections['近况']].sort((a, b) => (a.seen ?? '').localeCompare(b.seen ?? ''))) {
      if (freed >= over || recent - e.text.length < keep) break
      if (o.fit && addedNow.has(e)) continue   // 今晚刚写进去的不让同一晚的下一条挤掉
      fading.push(e); freed += e.text.length; recent -= e.text.length
    }
    if (freed < over) return false
    for (const e of fading) expire('近况', e, 'over_cap')
    return true
  }

  for (const id of confirm) index.get(id)!.entry.seen = o.today
  const removing = new Set(remove.map(r => r.id))
  // 放得下多少写多少时,先做腾地方的(删、改短),再做占地方的
  const grows = (u: { id: string; text: string }) => u.text.length - index.get(u.id)!.entry.text.length
  const doUpdates = () => {
    for (const u of o.fit ? [...update].sort((a, b) => grows(a) - grows(b)) : update) {
      const hit = index.get(u.id)!
      if (o.fit && (removing.has(u.id) || (grows(u) > 0 && docChars(doc) + grows(u) > MEMORY_CAP_CHARS))) {
        if (!removing.has(u.id)) left.push(u.text)
        continue
      }
      applied.push({ kind: 'update', id: u.id, section: hit.section, text: u.text, before: hit.entry.text, reversal: u.reversal })
      hit.entry.text = u.text
      hit.entry.seen = o.today
    }
  }
  const doRemoves = () => {
    for (const r of remove) {
      const hit = index.get(r.id)!
      doc.sections[hit.section] = doc.sections[hit.section].filter(e => e !== hit.entry)
      applied.push({ kind: 'remove', id: r.id, section: hit.section, text: hit.entry.text, reason: r.reason })
    }
  }
  const doAdds = () => {
    for (const a of add) {
      if (o.fit && !makeRoom(a.text.length, a.section === '近况' ? 0 /* 新近况可以顶掉旧近况 */ : RECENT_KEEP_CHARS)) { left.push(a.text); continue }
      const id = o.newId()
      const entry: MemoryEntry = { id, text: a.text, seen: o.today }
      doc.sections[a.section].push(entry); addedNow.add(entry)
      applied.push({ kind: 'add', id, section: a.section, text: a.text })
    }
  }
  const doExpiry = () => {
    for (const e of [...doc.sections['承诺']]) {
      const due = parseDue(e.text)
      if (due && daysBetween(due, o.today) > COMMITMENT_GRACE_DAYS) expire('承诺', e, 'commitment_past_due')
    }
    for (const e of [...doc.sections['近况']]) {
      if (e.seen && daysBetween(e.seen, o.today) > RECENT_STALE_DAYS) expire('近况', e, 'recent_stale')
    }
  }

  if (o.fit) {
    doRemoves(); doUpdates(); doExpiry(); doAdds()
    // 一条都没写进去 ⇒ 不算整理过:照旧算失败、留着告警,素材明晚再来
    const wrote = applied.some(a => a.kind !== 'expire')
    if (!wrote && (left.length || docChars(doc) > MEMORY_CAP_CHARS)) return { ok: false, reason: 'over_cap', chars: docChars(doc) }
    return { ok: true, doc, applied, dropped, left, lostText: badText || left.length > 0 }
  }
  doUpdates(); doRemoves(); doAdds(); doExpiry()
  const chars = docChars(doc)
  if (!makeRoom(0, RECENT_KEEP_CHARS)) return { ok: false, reason: 'over_cap', chars }
  return { ok: true, doc, applied, dropped, left, lostText: badText }
}
