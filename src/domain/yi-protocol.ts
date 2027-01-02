/**
 * 乙 v2 wire messages — JSON-RPC 2.0 over a WebSocket text frame (one message
 * per frame). Phase 1 methods:
 *   - request  `initialize`     params { handId, clientName, capabilities, authToken }
 *   - response (to initialize)  result { sessionId }
 *   - notification `initialized` (no params)
 *   - request  `task/dispatch`  params { taskId, peer, prompt, cwd? }
 *   - response (to task/dispatch) result { taskId, ok, response? , reason? }
 * Pure: build + parse only. No I/O.
 */
import { AUTH_CODE } from '../lib/auth-failure'
import {
  CliEventRequest, CliPermissionPoll, CliPermissionRequest, CliProjectContextRequest, CliSyncRequest,
  type CliEventRequestT, type CliPermissionPollT, type CliPermissionRequestT, type CliProjectContextRequestT, type CliSyncRequestT,
} from '@wechat-cc/protocol/desktop-api'

// 和 A2A 一样，带 hash 是轮询，不带是登记。只让原有字段出这台电脑。
export type YiCliPermission = CliPermissionRequestT | CliPermissionPollT

export function buildCliEvent(handId: string, event: CliEventRequestT): string {
  return buildNotification('cli/event', { ...CliEventRequest.parse(event), agent_id: handId })
}

export function buildCliPermission(id: number, handId: string, params: YiCliPermission): string {
  const body = 'hash' in params ? CliPermissionPoll.parse(params) : CliPermissionRequest.parse(params)
  return buildRequest(id, 'cli/permission', { ...body, agent_id: handId })
}

export function buildCliSync(id: number, handId: string, params: CliSyncRequestT): string {
  return buildRequest(id, 'cli/sync', { ...CliSyncRequest.parse(params), agent_id: handId })
}

export function buildCliProjectMemory(id: number, handId: string, params: CliProjectContextRequestT): string {
  return buildRequest(id, 'cli/project-memory', { ...CliProjectContextRequest.parse(params), agent_id: handId })
}

/** 家 → 手:说一句(text),或问送进窗口的那一句后来怎样了(say_id)。 */
export type YiCliSay = { session_id: string; text: string; /** 先用 cli/file 送过去的图。 */ files?: string[] } | { session_id: string; say_id: string }
export function buildCliSay(id: number, params: YiCliSay): string {
  return buildRequest(id, 'cli/say', params)
}
/** 家 → 手:主人在那台的会话里贴的图,取一块。key = 那一步的键(跟到家里的步带着它),i = 第几张。 */
export type YiCliImage = { session_id: string; key: string; i: number; offset: number }
export function buildCliImage(id: number, params: YiCliImage): string {
  return buildRequest(id, 'cli/image', params)
}
/** 家 → 手:主人要发进那台会话里的图,送一块。整张齐了才算有,cli/say 再按 id 带上。 */
export type YiCliFile = { id: string; mime: string; size: number; sha256: string; offset: number; contentBase64: string }
export function buildCliFile(id: number, params: YiCliFile): string {
  return buildRequest(id, 'cli/file', params)
}

export type YiParsed =
  | { kind: 'request'; id: number; method: string; params: unknown }
  | { kind: 'response'; id: number; result: unknown }
  | { kind: 'error'; id: number | null; error: { code: number; message: string } }
  | { kind: 'notification'; method: string; params: unknown }
  | { kind: 'malformed' }

export function buildRequest(id: number, method: string, params: unknown): string {
  return JSON.stringify({ jsonrpc: '2.0', id, method, params })
}
export function buildResponse(id: number, result: unknown): string {
  return JSON.stringify({ jsonrpc: '2.0', id, result })
}
export function buildError(id: number | null, code: number, message: string): string {
  return JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } })
}
export function buildNotification(method: string, params?: unknown): string {
  return JSON.stringify({ jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) })
}

export function parseMessage(raw: string | Buffer): YiParsed {
  let m: Record<string, unknown>
  try { m = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8')) as Record<string, unknown> }
  catch { return { kind: 'malformed' } }
  if (!m || m.jsonrpc !== '2.0') return { kind: 'malformed' }
  if ('error' in m && m.error && typeof m.error === 'object') {
    const e = m.error as { code?: unknown; message?: unknown }
    return { kind: 'error', id: typeof m.id === 'number' ? m.id : null, error: { code: Number(e.code ?? -1), message: String(e.message ?? '') } }
  }
  if ('result' in m && typeof m.id === 'number') return { kind: 'response', id: m.id, result: m.result }
  if (typeof m.method === 'string' && typeof m.id === 'number') return { kind: 'request', id: m.id, method: m.method, params: m.params }
  if (typeof m.method === 'string') return { kind: 'notification', method: m.method, params: m.params }
  return { kind: 'malformed' }
}

// ─── 乙 v3 — durable hand / seat routing / progress (pure types + parsers) ────
//
// v3 additions ride on the same JSON-RPC wire, all optional (a v2 peer simply
// omits / ignores them):
//   - `initialize` params gain { seats?, platform?, inFlightTaskIds?, completedOutbox? }
//   - `task/dispatch` params gain { seatId?, provider? }
//   - notification `task/progress` (hand → brain) params YiProgressEvent
//   - notification `task/ack`      (brain → hand) params { taskIds }
//   - notification `outbox/flush`  (hand → brain) params { completedOutbox } — the next
//     relay-frame-sized batch of un-acked results, sent after each `task/ack` while the
//     hand's outbox is non-empty (a big outbox drains over several frames, never one huge one)
//   - `initialize` params gain { pendingOutboxTaskIds? } — finished results NOT in this frame's
//     `completedOutbox` (they follow via `outbox/flush`); the brain keeps those tasks pending
// Parsers below are total: garbage in ⇒ null / dropped entries, never throw.

export interface YiSeatDescriptor { seatId: string; provider: string; egressTag?: string }

/** Seat-level failures (credential / quota / capacity of one seat, not the task) — worth failing over to another seat. */
export type YiErrorKind = 'auth_error' | 'rate_limited' | 'quota_exceeded' | 'overloaded' | 'seat_unavailable'
export const YI_ERROR_KINDS: readonly YiErrorKind[] = ['auth_error', 'rate_limited', 'quota_exceeded', 'overloaded', 'seat_unavailable']

export interface YiOutboxItem {
  taskId: string
  requestId?: number
  ok: boolean
  response?: string
  reason?: string
  errorKind?: YiErrorKind
  completedAt: number
}

export type YiProgressKind = 'step' | 'diff' | 'artifact' | 'approval_needed'
export const YI_PROGRESS_KINDS: readonly YiProgressKind[] = ['step', 'diff', 'artifact', 'approval_needed']

export interface YiProgressEvent {
  taskId: string
  seq: number
  kind: YiProgressKind
  summary: string
  data?: Record<string, unknown>
}

export type YiPlatform = 'darwin' | 'linux' | 'win32'
export const YI_PLATFORMS: readonly YiPlatform[] = ['darwin', 'linux', 'win32']

export interface YiHandDescriptor {
  handId: string
  capabilities: string[]
  seats?: YiSeatDescriptor[]
  platform?: YiPlatform
}

/** What a (re)connecting hand reports about itself in `initialize`. */
export interface YiReconcileInfo {
  capabilities?: string[]
  seats?: YiSeatDescriptor[]
  platform?: YiPlatform
  inFlightTaskIds?: string[]
  completedOutbox?: YiOutboxItem[]
  /** Finished on the hand but not carried in this frame (frame-size cap) — delivered next via `outbox/flush`. */
  pendingOutboxTaskIds?: string[]
  /** 这只手接得住 `cli/say`(主人在手机上对它那里的会话说一句)。老版本会默默丢掉不认识的请求,所以握手时就得说。 */
  cliSay?: boolean
  /** 接得住 `cli/image`(主人在手机上看那里的会话里贴的图)。同上。 */
  cliImage?: boolean
  /** 接得住 `cli/file`(主人从手机往那里的会话发图)。同上。 */
  cliFile?: boolean
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}
function nonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0
}
function stringArray(v: unknown): string[] | undefined {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : undefined
}

export function isYiErrorKind(v: unknown): v is YiErrorKind {
  return typeof v === 'string' && (YI_ERROR_KINDS as readonly string[]).includes(v)
}

/**
 * Seat-level error **codes**: the leading token of a `dispatchDelegate` failure (`"${errorCode}: ${detail}"`).
 * A table of structured codes, not prose — the auth codes start from lib/auth-failure's AUTH_CODE (the repo's
 * canonical `auth_failed`) plus the provider / HTTP-layer codes that mean the same thing for a seat.
 */
const ERROR_KIND_BY_CODE: ReadonlyMap<string, YiErrorKind> = new Map<string, YiErrorKind>([
  ...(['quota_exceeded', 'insufficient_quota', 'billing_error'] as const).map(c => [c, 'quota_exceeded'] as const),
  ...(['rate_limited', 'rate_limit_error', 'too_many_requests'] as const).map(c => [c, 'rate_limited'] as const),
  ...([AUTH_CODE, 'auth_error', 'authentication_error', 'invalid_api_key', 'unauthorized'] as const).map(c => [c, 'auth_error'] as const),
  ...(['overloaded', 'overloaded_error', 'server_overloaded'] as const).map(c => [c, 'overloaded'] as const),
  ...(['seat_unavailable', 'unknown_peer', 'no_delegate_provider'] as const).map(c => [c, 'seat_unavailable'] as const),
])

/** The leading `code` token (`[A-Za-z_]+` up to a word boundary), lower-cased; none ⇒ undefined. */
function leadingCode(r: string): string | undefined {
  const m = /^([A-Za-z_]+)\b/.exec(r)
  return m ? m[1]!.toLowerCase() : undefined
}

/**
 * Unambiguous provider error **wording** anywhere in the text, checked in order. Deliberately narrower than
 * lib/auth-failure's looksLikeAuthFailure: a seat-level verdict cools the seat down and RE-RUNS the task on another
 * one, so an ordinary tool failure that merely mentions a credential / 401 / 403 (a failing git push, a test that
 * asserts on a status code) must stay a task failure — only provider-shaped phrases count.
 */
const ERROR_KIND_TEXT: ReadonlyArray<{ kind: YiErrorKind; text: RegExp }> = [
  { kind: 'quota_exceeded', text: /\b(quota[_ -]?exceeded|insufficient[_ -]?quota|credit balance is too low|exceeded your current quota)\b/i },
  { kind: 'rate_limited', text: /\b(http 429|status 429|rate[_ -]?limit|too many requests)\b/i },
  { kind: 'auth_error', text: /\b(invalid[_ -]?api[_ -]?key|authentication[_ -]?failed|http 401|http 403)\b/i },
  { kind: 'overloaded', text: /\b(http 529|overloaded_error|api is temporarily overloaded)\b/i },
]

/**
 * Map a task failure reason to a seat-level error kind, or `undefined` when it
 * is an ordinary task / tool failure (timeout, syntax error, non-zero exit …).
 * Precedence: exact kind ⇒ leading error code (authoritative, e.g. from
 * `dispatchDelegate`) ⇒ provider error wording in the text.
 */
export function classifyYiErrorReason(reason?: string): YiErrorKind | undefined {
  if (typeof reason !== 'string') return undefined
  const r = reason.trim()
  if (r.length === 0) return undefined
  if (isYiErrorKind(r)) return r
  const code = leadingCode(r)
  const byCode = code !== undefined ? ERROR_KIND_BY_CODE.get(code) : undefined
  if (byCode) return byCode
  for (const p of ERROR_KIND_TEXT) if (p.text.test(r)) return p.kind
  return undefined
}

export function isYiPlatform(v: unknown): v is YiPlatform {
  return typeof v === 'string' && (YI_PLATFORMS as readonly string[]).includes(v)
}

export function parseSeatDescriptor(v: unknown): YiSeatDescriptor | null {
  if (!isRecord(v) || !nonEmptyString(v.seatId) || !nonEmptyString(v.provider)) return null
  return { seatId: v.seatId, provider: v.provider, ...(nonEmptyString(v.egressTag) ? { egressTag: v.egressTag } : {}) }
}

export function parseSeatList(v: unknown): YiSeatDescriptor[] | undefined {
  if (!Array.isArray(v)) return undefined
  return v.map(parseSeatDescriptor).filter((s): s is YiSeatDescriptor => s !== null)
}

export function parseOutboxItem(v: unknown): YiOutboxItem | null {
  if (!isRecord(v) || !nonEmptyString(v.taskId) || typeof v.ok !== 'boolean') return null
  const completedAt = typeof v.completedAt === 'number' && Number.isFinite(v.completedAt) ? v.completedAt : 0
  return {
    taskId: v.taskId,
    ...(typeof v.requestId === 'number' && Number.isFinite(v.requestId) ? { requestId: v.requestId } : {}),
    ok: v.ok,
    ...(typeof v.response === 'string' ? { response: v.response } : {}),
    ...(typeof v.reason === 'string' ? { reason: v.reason } : {}),
    ...(isYiErrorKind(v.errorKind) ? { errorKind: v.errorKind } : {}),
    completedAt,
  }
}

export function parseOutboxList(v: unknown): YiOutboxItem[] | undefined {
  if (!Array.isArray(v)) return undefined
  return v.map(parseOutboxItem).filter((s): s is YiOutboxItem => s !== null)
}

export function parseProgressEvent(v: unknown): YiProgressEvent | null {
  if (!isRecord(v) || !nonEmptyString(v.taskId)) return null
  if (typeof v.seq !== 'number' || !Number.isFinite(v.seq)) return null
  if (typeof v.kind !== 'string' || !(YI_PROGRESS_KINDS as readonly string[]).includes(v.kind)) return null
  if (typeof v.summary !== 'string') return null
  return {
    taskId: v.taskId, seq: v.seq, kind: v.kind as YiProgressKind, summary: v.summary,
    ...(isRecord(v.data) ? { data: v.data } : {}),
  }
}

export function parseHandDescriptor(v: unknown): YiHandDescriptor | null {
  if (!isRecord(v) || !nonEmptyString(v.handId)) return null
  const seats = parseSeatList(v.seats)
  return {
    handId: v.handId,
    capabilities: stringArray(v.capabilities) ?? [],
    ...(seats ? { seats } : {}),
    ...(isYiPlatform(v.platform) ? { platform: v.platform } : {}),
  }
}

/** Pull the v3 reconcile fields out of `initialize` params; absent fields stay absent. */
export function parseReconcileInfo(v: unknown): YiReconcileInfo {
  if (!isRecord(v)) return {}
  const capabilities = stringArray(v.capabilities)
  const seats = parseSeatList(v.seats)
  const inFlightTaskIds = stringArray(v.inFlightTaskIds)
  const completedOutbox = parseOutboxList(v.completedOutbox)
  const pendingOutboxTaskIds = stringArray(v.pendingOutboxTaskIds)?.filter((s) => s.length > 0)
  return {
    ...(capabilities ? { capabilities } : {}),
    ...(seats ? { seats } : {}),
    ...(isYiPlatform(v.platform) ? { platform: v.platform } : {}),
    ...(inFlightTaskIds ? { inFlightTaskIds } : {}),
    ...(completedOutbox ? { completedOutbox } : {}),
    ...(pendingOutboxTaskIds ? { pendingOutboxTaskIds } : {}),
    ...(v.cliSay === true ? { cliSay: true } : {}),
    ...(v.cliImage === true ? { cliImage: true } : {}),
    ...(v.cliFile === true ? { cliFile: true } : {}),
  }
}

/** `task/ack` params ⇒ the acked taskIds (empty on garbage). */
export function parseAckTaskIds(v: unknown): string[] {
  if (!isRecord(v)) return []
  return (stringArray(v.taskIds) ?? []).filter((s) => s.length > 0)
}

// ─── 乙 v3.5 — Hand desktop entry HTTP-over-Yi (`desk/http`) ─────────────────

/** Upper bound for serialized `body` / `bodyBase64` inside one `desk/http` frame (fits safely inside 512 KiB relay frames for chunks, and handles JSON lists). */
export const DESK_HTTP_MAX_BYTES = 1_500_000

export type DeskHttpMethod = 'GET' | 'POST' | 'PUT' | 'DELETE'

export interface DeskHttpRequest {
  method: DeskHttpMethod
  path: string
  body?: string
  bodyBase64?: string
  headers?: Record<string, string>
}

export type DeskHttpResponse =
  | { ok: true; status: number; headers?: Record<string, string>; body?: string; bodyBase64?: string }
  | { ok: false; error: 'not_own' | 'unsupported' | 'forbidden' | 'payload_too_large' | 'bad_request' | 'internal' }

export type DeskHttpHandResult =
  | DeskHttpResponse
  | { ok: false; error: 'disconnected' | 'timeout' }

export function buildDeskHttp(id: number, params: DeskHttpRequest): string {
  return buildRequest(id, 'desk/http', params)
}

const DESK_HTTP_METHODS = new Set<string>(['GET', 'POST', 'PUT', 'DELETE'])

export function parseDeskHttpRequest(v: unknown): DeskHttpRequest | null {
  if (!isRecord(v)) return null
  if (typeof v.method !== 'string' || !DESK_HTTP_METHODS.has(v.method)) return null
  if (typeof v.path !== 'string' || !v.path.startsWith('/') || v.path.startsWith('//')) return null
  if (v.body !== undefined && typeof v.body !== 'string') return null
  if (v.bodyBase64 !== undefined && typeof v.bodyBase64 !== 'string') return null
  if (v.body !== undefined && v.bodyBase64 !== undefined) return null
  let headers: Record<string, string> | undefined
  if (v.headers !== undefined) {
    if (!isRecord(v.headers)) return null
    headers = {}
    for (const [k, val] of Object.entries(v.headers)) {
      if (typeof val === 'string') headers[k] = val
    }
  }
  return {
    method: v.method as DeskHttpMethod,
    path: v.path,
    ...(v.body !== undefined ? { body: v.body } : {}),
    ...(v.bodyBase64 !== undefined ? { bodyBase64: v.bodyBase64 } : {}),
    ...(headers ? { headers } : {}),
  }
}
