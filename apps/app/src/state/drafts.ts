import type { PairingRecord } from '../net/pairing'
import type { PickedImage } from './image-upload'
import { uuid } from '../net/uuid'

// 没发出去的话,按 matter 参数分开('new' = 新事项)。用的都是内存里这份;另外在本机留一份文字(keepDraftsIn),App 被系统清掉以后还在。
let drafts = new Map<string, string>()
let revisions = new Map<string, number>()
let revision = 0
let draftOwner: string | undefined
export type DraftStamp = { owner: string; revision: number }
/** A process-owned revision distinguishes retyped identical text from the submitted draft. */
/** 重启后放回来、还没动过的草稿,认的还是上次那份身份:已经送到的那句才收得走,重新打的同一句话不算。 */
let origins = new Map<string, DraftStamp>()
export const getDraftStamp = (key: string): DraftStamp => origins.get(key) ?? { owner: draftOwner ??= uuid(), revision: revisions.get(key) ?? revision }
export const sameDraftStamp = (a: DraftStamp | undefined, b: DraftStamp) => !!a && a.owner === b.owner && a.revision === b.revision
let requestIds = new Map<string, { text: string; id: string }>()
// 带图时那份草稿的材料草稿 id(2026-10-06):选图起就定下,发成功(deleteDraft)才换 —— 重发 / 续传都落在同一个草稿下。
let materialDrafts = new Map<string, string>()
export const materialDraftId = (key: string): string => { let id = materialDrafts.get(key); if (!id) { id = uuid(); materialDrafts.set(key, id) } return id }
// 分享进来的图(2026-10-18):分享页读好放这里,对话页 / 交办页挂载时取走,接着就是那一屏自己的图。换配对一起清。
let draftImages = new Map<string, PickedImage[]>()
export const putDraftImages = (key: string, images: PickedImage[]) => { if (images.length) draftImages.set(key, images); else draftImages.delete(key) }
export const peekDraftImages = (key: string): PickedImage[] => draftImages.get(key) ?? []
export const dropDraftImages = (key: string) => { draftImages.delete(key) }
export const getDraft = (key: string) => drafts.get(key) ?? ''
export const setDraft = (key: string, v: string) => { drafts.set(key, v); origins.delete(key); revisions.set(key, ++revision); keepSoon() }
export const deleteDraft = (key: string) => { drafts.delete(key); origins.delete(key); requestIds.delete(key); materialDrafts.delete(key); revisions.set(key, ++revision); keepSoon() }
export const clearDrafts = () => { gen++; revision++; drafts.clear(); origins.clear(); revisions.clear(); requestIds.clear(); materialDrafts.clear(); draftImages.clear(); replied.clear(); clearReceipts(); keepSoon() }

/**
 * 这些都只对「当前这台电脑」有意义(复评):换配对(配上 / 解除 / 换电脑 / 演示↔真连)⇒ 全清,配对代 +1。
 * 换配对前发出、之后才回来的 putReceipt / markReplied 带着旧代 ⇒ 不落 —— A 电脑的「可能没送到」不能带到 B 上重试。
 */
let gen = 0
let scope: string | undefined
export const pairingGen = () => gen
/** 配对身份(不含令牌):同一台电脑、同一台设备 ⇒ 同一个键。 */
export const pairingScopeKey = (p: PairingRecord | null): string => (p ? `live:${p.daemonId}:${p.deviceId}` : 'none')
/** BackendProvider 在建后端时同步调用(可能在 render 里):清是同步的,通知订阅者推到微任务,不在别人 render 中途 setState。 */
const saved = new Map<string, {
  drafts: typeof drafts; origins: typeof origins; revisions: typeof revisions; requestIds: typeof requestIds
  materialDrafts: typeof materialDrafts; draftImages: typeof draftImages; replied: typeof replied; receipts: readonly Receipt[]
}>()
export const invalidateDraftCallbacks = () => { gen++ }
export const discardPairingDrafts = (key: string) => { saved.delete(key); forgetKept(key) }

/**
 * 本机那一份:每台电脑一格,只有文字、它的身份和 requestId(图不留)。requestId 一起留:发出去没等到回音就被系统清掉的,
 * 再点发送还是同一个 id,电脑认得出是同一句。移除电脑 / 解除配对 ⇒ 那一格跟着删;30 天没动的清掉。
 */
export type DraftFile = { read(): string | null; write(text: string): void }
type KeptScope = { at: number; drafts: Record<string, { text: string; stamp: DraftStamp }>; requestIds: Record<string, { text: string; id: string }> }
const KEEP_MS = 30 * 24 * 60 * 60_000
const KEEP_DELAY_MS = 400
const ownScope = (key: string | undefined): key is string => key !== undefined && key !== 'none' && key !== 'revoked'
let file: DraftFile | null = null
let kept = new Map<string, KeptScope>()
let keepTimer: ReturnType<typeof setTimeout> | undefined

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
function parseKept(raw: string | null): Map<string, KeptScope> {
  const out = new Map<string, KeptScope>()
  let all: unknown
  try { all = JSON.parse(raw ?? '{}') } catch { return out }   // 写到一半坏了的当没有
  if (!isRecord(all)) return out
  for (const [key, v] of Object.entries(all)) {
    if (!isRecord(v) || typeof v.at !== 'number' || Date.now() - v.at > KEEP_MS || !isRecord(v.drafts)) continue
    const ids = isRecord(v.requestIds) ? v.requestIds : {}
    out.set(key, {
      at: v.at,
      drafts: Object.fromEntries(Object.entries(v.drafts).filter((e): e is [string, { text: string; stamp: DraftStamp }] =>
        isRecord(e[1]) && typeof e[1].text === 'string' && isRecord(e[1].stamp) && typeof e[1].stamp.owner === 'string' && typeof e[1].stamp.revision === 'number')),
      requestIds: Object.fromEntries(Object.entries(ids).filter((e): e is [string, { text: string; id: string }] =>
        isRecord(e[1]) && typeof e[1].text === 'string' && typeof e[1].id === 'string')),
    })
  }
  return out
}
/** 启动时、配对读出来之前调一次。 */
export function keepDraftsIn(f: DraftFile | null): void {
  clearTimeout(keepTimer); keepTimer = undefined
  file = f
  try { kept = parseKept(f?.read() ?? null) } catch { kept = new Map() }
}
/** 马上写下(App 退到后台时)。写不了只是少一份,不影响正在写的。 */
export function flushDrafts(): void {
  clearTimeout(keepTimer); keepTimer = undefined
  if (!file) return
  if (ownScope(scope)) {
    const texts = Object.fromEntries([...drafts].filter(([, text]) => text.trim()).map(([key, text]) => [key, { text, stamp: getDraftStamp(key) }]))
    const ids = Object.fromEntries([...requestIds].filter(([key, r]) => key in texts && !replied.has(r.id)))
    if (Object.keys(texts).length) kept.set(scope, { at: Date.now(), drafts: texts, requestIds: ids })
    else kept.delete(scope)
  }
  try { file.write(JSON.stringify(Object.fromEntries(kept))) } catch { /* 下次再写 */ }
}
function keepSoon(): void {
  if (!file || !ownScope(scope) || keepTimer) return
  keepTimer = setTimeout(flushDrafts, KEEP_DELAY_MS)
}
function forgetKept(key: string): void {
  if (!kept.delete(key) || !file) return
  try { file.write(JSON.stringify(Object.fromEntries(kept))) } catch { /* 下次再写 */ }
}

/** 这台电脑上次没发出去的话放回来;已经在写的不动。 */
function fillFromKept(): void {
  const mine = ownScope(scope) ? kept.get(scope) : undefined
  if (!mine) return
  for (const [key, { text, stamp }] of Object.entries(mine.drafts)) if (!drafts.has(key)) {
    drafts.set(key, text); origins.set(key, stamp)
    const id = mine.requestIds[key]
    if (id) requestIds.set(key, id)
  }
}

export function setPairingScope(key: string, retain = false): void {
  if (scope === key) return
  if (keepTimer) flushDrafts()   // 换电脑之前,先把这一台刚写的写下
  const previous = scope
  scope = key
  if (previous === undefined) { fillFromKept(); return }
  gen++
  revision++
  if (retain && previous !== 'none') {
    saved.set(previous, { drafts, origins, revisions, requestIds, materialDrafts, draftImages, replied, receipts })
  }
  const next = retain ? saved.get(key) : undefined
  saved.delete(key)
  drafts = next?.drafts ?? new Map()
  origins = next?.origins ?? new Map()
  revisions = next?.revisions ?? new Map()
  requestIds = next?.requestIds ?? new Map()
  materialDrafts = next?.materialDrafts ?? new Map()
  draftImages = next?.draftImages ?? new Map()
  replied = next?.replied ?? new Set()
  // 解除配对 / 换成另一台(不留着):那一格也删。'revoked' 只是暂时连不上,留着
  if (!retain && key !== 'revoked' && ownScope(previous)) forgetKept(previous)
  if (!next) fillFromKept()
  const nextReceipts = next?.receipts ?? []
  if (receipts.length || nextReceipts.length) { receipts = nextReceipts; queueMicrotask(notifyReceipts) }
}

// 已知 daemon 回复过的 requestId(对话页):永不再拿它重发 —— daemon 的去重表会过期,过期后同一个 id 会再说一遍。
let replied = new Set<string>()
const REPLIED_MAX = 200
export const isReplied = (id: string) => replied.has(id)
export function markReplied(id: string, atGen: number = gen): void {
  if (atGen !== gen) return
  replied.delete(id); replied.add(id)
  if (replied.size > REPLIED_MAX) replied.delete(replied.values().next().value!)
}

/** 同一份草稿、同样正文重发 ⇒ 同一个 requestId(daemon 去重、超时后查回执);正文改了、或那个 id 已知有回复 ⇒ 换新的。 */
export function requestIdFor(key: string, text: string, mk: () => string = () => uuid()): string {
  const hit = requestIds.get(key)
  if (hit && hit.text === text && !replied.has(hit.id)) return hit.id
  const id = mk()
  requestIds.set(key, { text, id })
  flushDrafts()   // 马上写:发出去之后随时可能被清掉
  return id
}

/**
 * 对话页的本机回执(终审 I1):收下过、还没看到落地的那几句。放模块里,不放屏幕的 state ——
 * 主人说完一句就退回「此刻」很常见,屏幕一卸载回执就丢,daemon 这时重启,那句就悄无声息地没了。
 * at 是 daemon 的钟(job.since),localAt 是本机收到回执的时刻。只在落地 / 已知回复 / 「不管它」时清;有上限。
 */
/** materials:这句带的图(重试要原样带上同一组 id,电脑才认得是同一句)。带图时 text 是电脑会记下的样子(「…\n[图片 ×N]」,
 *  用来显示和认「已落地」),sent 是真正说出去的原文(重试用它)。 */
export type Receipt = { requestId: string; text: string; at: number; localAt: number; materials?: { draftId: string; attachmentIds: string[] }; sent?: string }
export const RECEIPTS_MAX = 20
let receipts: readonly Receipt[] = []
const receiptListeners = new Set<() => void>()
const notifyReceipts = () => { for (const l of [...receiptListeners]) l() }
const setReceipts = (next: readonly Receipt[]) => { receipts = next; notifyReceipts() }
/** 快照:引用只在内容变时换(useSyncExternalStore 要求)。 */
export const listReceipts = (): readonly Receipt[] => receipts
export function subscribeReceipts(l: () => void): () => void {
  receiptListeners.add(l)
  return () => { receiptListeners.delete(l) }
}
export function putReceipt(r: Receipt, atGen: number = gen): void {
  if (atGen !== gen) return
  const next = [...receipts.filter(x => x.requestId !== r.requestId), r]
  setReceipts(next.length > RECEIPTS_MAX ? next.slice(next.length - RECEIPTS_MAX) : next)
}
export function dropReceipt(requestId: string): void {
  if (receipts.some(x => x.requestId === requestId)) setReceipts(receipts.filter(x => x.requestId !== requestId))
}
function clearReceipts(): void { if (receipts.length) setReceipts([]) }
