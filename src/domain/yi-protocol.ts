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
// Parsers below are total: garbage in ⇒ null / dropped entries, never throw.

export interface YiSeatDescriptor { seatId: string; provider: string; egressTag?: string }

export type YiErrorKind = 'auth_error' | 'rate_limited' | 'quota_exceeded' | 'execution_error'
export const YI_ERROR_KINDS: readonly YiErrorKind[] = ['auth_error', 'rate_limited', 'quota_exceeded', 'execution_error']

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
  return {
    ...(capabilities ? { capabilities } : {}),
    ...(seats ? { seats } : {}),
    ...(isYiPlatform(v.platform) ? { platform: v.platform } : {}),
    ...(inFlightTaskIds ? { inFlightTaskIds } : {}),
    ...(completedOutbox ? { completedOutbox } : {}),
  }
}

/** `task/ack` params ⇒ the acked taskIds (empty on garbage). */
export function parseAckTaskIds(v: unknown): string[] {
  if (!isRecord(v)) return []
  return (stringArray(v.taskIds) ?? []).filter((s) => s.length > 0)
}
