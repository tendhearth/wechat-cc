import { createHash, randomUUID } from 'node:crypto'
import { ROUTES } from '@wechat-cc/protocol/routes'
import type { YiHand } from '../../app/yi-hand'
import type { DeskHttpHandResult } from '../../domain/yi-protocol'
import { CONVERSE_IMAGE_LIMITS } from '../app-reply'
import type { HandProxyContext, HandProxyPort, HandProxyResult, HomeEntryState } from './types'

export type { HomeEntryState, HandProxyResult as ProxyRouteResult, HandProxyContext, HandProxyPort as HandProxy }

const PHONE_V1_ROUTES: ReadonlySet<string> = new Set(
  Object.entries(ROUTES)
    .filter(([k, r]) => {
      const space = k.indexOf(' ')
      return space > 0 && k.slice(space + 1).startsWith('/v1/') && !!(r.phone || r.set)
    })
    .map(([k]) => k),
)

const LOCAL_ONLY_ROUTES: ReadonlySet<string> = new Set([
  'GET /v1/connections',
  'GET /v1/subscribe/terminal',
  'POST /v1/cli/focus',
  'GET /v1/terminal/search',
  'POST /v1/cli/attach',
  'POST /v1/cli/detach',
  'POST /v1/hands/own',
  'POST /v1/quota/readings',
])

/** 「谁来做」默认看的、改的是家里;带 here=1 就是问这台自己(家里派来的活由哪个 AI 做)。 */
const HERE_ROUTES: ReadonlySet<string> = new Set(['GET /v1/assignments', 'POST /v1/assignments', 'GET /v1/workbench/models'])

const HYBRID_FALLBACK_ROUTES: ReadonlySet<string> = new Set([
  'GET /v1/places',
  'GET /v1/roster',
  'GET /v1/cli/sessions',
  'GET /v1/cli/activity',
  'GET /v1/cli/helpers',
  'POST /v1/cli/decide',
  'POST /v1/cli/session-say',
  'POST /v1/cli/session-stop',
])

const BRIDGED_HOME_ONLY_ROUTES: ReadonlySet<string> = new Set([
  'POST /v1/companion/converse',
  'GET /v1/memory/files',
  'GET /v1/memory/file',
  'POST /v1/memory/file/write',
  'GET /v1/workbench',
])

const CHUNK_BYTES = 128 * 1024
const DEFAULT_POLL_MS = 1_200
const CONVERSE_MAX_MS = 600_000
const DISCONNECT_GRACE_MS = 15_000
const TOPICS_WAIT_CAP_MS = 12_000

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

function parseJsonSafe(raw: string | undefined): unknown {
  if (!raw) return null
  try { return JSON.parse(raw) } catch { return raw }
}

function errorForHandFailure(err: 'not_own' | 'unsupported' | 'disconnected' | 'timeout' | 'forbidden' | 'payload_too_large' | 'bad_request' | 'internal'): HandProxyResult {
  if (err === 'not_own') return { status: 403, body: { error: 'not_own_computer' } }
  if (err === 'unsupported') return { status: 503, body: { error: 'home_unsupported' } }
  if (err === 'forbidden') return { status: 403, body: { error: 'forbidden' } }
  if (err === 'payload_too_large') return { status: 413, body: { error: 'payload_too_large' } }
  if (err === 'bad_request') return { status: 400, body: { error: 'bad_request' } }
  if (err === 'internal') return { status: 500, body: { error: 'internal' } }
  return { status: 503, body: { error: 'home_disconnected' } }
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false)
  return new Promise(resolve => {
    const onAbort = () => { clearTimeout(timer); resolve(false) }
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(true) }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function formatCuratedMarkdown(curated: Record<string, unknown>): { markdown: string; mtime: string } {
  const updatedAt = typeof curated.updated_at === 'string' && curated.updated_at ? curated.updated_at : new Date().toISOString()
  const sections = Array.isArray(curated.sections) ? curated.sections : []
  const lines: string[] = ['<!-- 家里的长期记忆（只读同步） -->', '']
  for (const sec of sections) {
    if (!isObj(sec) || typeof sec.name !== 'string') continue
    const items = Array.isArray(sec.items) ? sec.items : []
    lines.push(`## ${sec.name}`)
    if (!items.length) lines.push('- （暂无）')
    else {
      for (const item of items) {
        if (!isObj(item)) continue
        const text = typeof item.text === 'string' ? item.text : typeof item.display === 'string' ? item.display : ''
        if (text) lines.push(`- ${text}`)
      }
    }
    lines.push('')
  }
  return { markdown: lines.join('\n').trim() + '\n', mtime: updatedAt }
}

function mapHomeMatterToTask(m: unknown): Record<string, unknown> | null {
  if (!isObj(m) || typeof m.id !== 'string') return null
  const ts = isObj(m.taskState) ? m.taskState : null
  const legacyStatus = m.status === 'done' ? 'completed' : m.status === 'archived' ? 'completed' : 'running'
  const status = ts && typeof ts.status === 'string' ? ts.status : legacyStatus
  const updatedAt = typeof m.updatedAt === 'number' ? m.updatedAt : Date.now()
  return {
    id: m.id,
    title: typeof m.title === 'string' ? m.title : '',
    status,
    ...(ts && typeof ts.phase === 'string' ? { phase: ts.phase } : {}),
    ...(ts && typeof ts.pending === 'number' ? { pendingPermissionCount: ts.pending } : {}),
    createdAt: typeof m.createdAt === 'number' ? m.createdAt : updatedAt,
    updatedAt,
    ...(typeof m.origin === 'string' ? { origin: m.origin } : {}),
    ...(m.networkSuspended === true ? { networkSuspended: { since: updatedAt } } : {}),
  }
}

export function createHandProxy(deps: {
  hand: YiHand
  onNotOwn?: () => void
  focusMetadata?: (id: string) => Record<string, unknown> | undefined
  log?: (tag: string, line: string) => void
  pollIntervalMs?: number
}): HandProxyPort {
  const { hand } = deps
  const pollMs = Math.max(50, deps.pollIntervalMs ?? DEFAULT_POLL_MS)
  let homeEntry: HomeEntryState = hand.connected()
    ? (hand.deskReady() ? 'unknown' : 'disconnected')
    : 'disconnected'
  let probing: Promise<void> | null = null
  let disposed = false

  function updateEntryFromResult(r: DeskHttpHandResult): void {
    if (r.ok) {
      homeEntry = 'ready'
      return
    }
    if (r.error === 'not_own') {
      homeEntry = 'not_own'
      try { deps.onNotOwn?.() } catch { /* ignore hook error */ }
      return
    }
    if (r.error === 'unsupported') {
      homeEntry = 'unsupported'
      return
    }
    if (r.error === 'disconnected') {
      homeEntry = 'disconnected'
    }
  }

  async function probeCapability(): Promise<void> {
    if (disposed || !hand.deskReady()) return
    const res = await hand.http({ method: 'GET', path: '/v1/protocol/capabilities' }, { timeoutMs: 8_000 })
    if (!disposed) updateEntryFromResult(res)
  }

  const offDesk = hand.onDeskStateChange(state => {
    if (disposed) return
    if (state === 'off' || state === 'handshake') {
      homeEntry = 'disconnected'
    } else if (state === 'unsupported') {
      homeEntry = 'unsupported'
    } else if (state === 'ready') {
      if (homeEntry === 'disconnected' || homeEntry === 'unsupported') homeEntry = 'unknown'
      probing = probeCapability().finally(() => { probing = null })
    }
  })

  if (hand.deskReady()) {
    probing = probeCapability().finally(() => { probing = null })
  }

  async function forwardHttp(
    method: 'GET' | 'POST',
    pathWithQuery: string,
    opts?: { body?: unknown; headers?: Record<string, string>; timeoutMs?: number },
  ): Promise<DeskHttpHandResult> {
    const res = await hand.http({
      method,
      path: pathWithQuery,
      ...(opts?.body !== undefined ? { body: typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body) } : {}),
      ...(opts?.headers ? { headers: opts.headers } : {}),
    }, opts?.timeoutMs ? { timeoutMs: opts.timeoutMs } : undefined)
    updateEntryFromResult(res)
    return res
  }

  function toProxyResult(res: DeskHttpHandResult): HandProxyResult {
    if (!res.ok) return errorForHandFailure(res.error)
    if (res.status === 304 || res.status === 204) {
      return { status: res.status, body: null, ...(res.headers ? { headers: res.headers } : {}) }
    }
    const parsed = parseJsonSafe(res.body)
    return { status: res.status, body: parsed, ...(res.headers ? { headers: res.headers } : {}) }
  }

  function isPassThroughPhoneRoute(routeKey: string): boolean {
    if (LOCAL_ONLY_ROUTES.has(routeKey) || HYBRID_FALLBACK_ROUTES.has(routeKey)) return false
    return PHONE_V1_ROUTES.has(routeKey)
  }

  const isHomeOnly = (routeKey: string): boolean =>
    BRIDGED_HOME_ONLY_ROUTES.has(routeKey) || isPassThroughPhoneRoute(routeKey)

  async function handleEtagHybrid(ctx: HandProxyContext): Promise<HandProxyResult> {
    const clientEtag = ctx.headers?.get('if-none-match') ?? undefined
    const path = `${ctx.url.pathname}${ctx.url.search}`
    if (hand.deskReady() && homeEntry !== 'not_own') {
      const homeEtag = clientEtag?.startsWith('home:') ? clientEtag.slice('home:'.length) : undefined
      const res = await forwardHttp('GET', path, homeEtag ? { headers: { 'if-none-match': homeEtag } } : undefined)
      if (res.ok) {
        if (res.status === 304) {
          const etag = res.headers?.etag ? `home:${res.headers.etag}` : clientEtag ?? 'home:'
          return { status: 304, body: null, headers: { etag } }
        }
        const parsed = parseJsonSafe(res.body)
        if (res.status === 200 && isObj(parsed) && typeof parsed.version === 'string') {
          const tagged = `home:${parsed.version}`
          return { status: 200, body: { ...parsed, version: tagged }, headers: { etag: tagged } }
        }
        return toProxyResult(res)
      }
    }
    const localHeaders = new Headers()
    if (clientEtag?.startsWith('local:')) localHeaders.set('if-none-match', clientEtag.slice('local:'.length))
    const local = await ctx.callLocal(localHeaders)
    if (local.status === 304) {
      const etag = local.headers?.etag ? `local:${local.headers.etag}` : clientEtag ?? 'local:'
      return { ...local, headers: { ...local.headers, etag } }
    }
    if (local.status === 200 && isObj(local.body) && typeof local.body.version === 'string') {
      const tagged = `local:${local.body.version}`
      return { status: 200, body: { ...local.body, version: tagged }, headers: { ...local.headers, etag: tagged } }
    }
    return local
  }

  async function handleCliSessions(ctx: HandProxyContext): Promise<HandProxyResult> {
    const localRes = await ctx.callLocal()
    if (!hand.deskReady() || homeEntry === 'not_own') return localRes

    const res = await forwardHttp('GET', `${ctx.url.pathname}${ctx.url.search}`)
    if (!res.ok || res.status !== 200) return localRes

    const parsed = parseJsonSafe(res.body)
    if (!isObj(parsed) || !Array.isArray(parsed.sessions)) return localRes

    const localBody = isObj(localRes.body) && Array.isArray(localRes.body.sessions) ? localRes.body.sessions : []
    const localById = new Map<string, Record<string, unknown>>()
    for (const s of localBody) {
      if (isObj(s) && typeof s.session_id === 'string') localById.set(s.session_id, s)
    }

    const seen = new Set<string>()
    const merged: unknown[] = []
    for (const raw of parsed.sessions) {
      if (!isObj(raw) || typeof raw.session_id !== 'string') { merged.push(raw); continue }
      seen.add(raw.session_id)
      const meta = deps.focusMetadata?.(raw.session_id)
      const localRow = localById.get(raw.session_id)
      // 这台自己的会话,这边更新的以这边为准:刚接着说的那条,家里要过一会儿才听说它又开了
      const newer = localRow && !localRow.origin_agent && Number(localRow.last_event_at) > Number(raw.last_event_at)
      merged.push({
        ...raw,
        ...(newer ? localRow : {}),
        ...(meta ?? {}),
        ...(localRow?.can_focus !== undefined && !meta ? { can_focus: localRow.can_focus } : {}),
      })
    }
    for (const s of localBody) {
      if (isObj(s) && typeof s.session_id === 'string' && !seen.has(s.session_id)) merged.push(s)
    }
    return { status: 200, body: { ...parsed, sessions: merged } }
  }

  async function handleConverse(ctx: HandProxyContext): Promise<HandProxyResult> {
    const b = (ctx.body ?? {}) as { text?: unknown; images?: unknown }
    const rawText = b.text
    const decoded: Array<{ mime: string; bytes: Buffer; name?: string }> = []
    if (b.images !== undefined) {
      if (!Array.isArray(b.images) || b.images.length > CONVERSE_IMAGE_LIMITS.count) {
        return { status: 400, body: { error: 'too_many_images' } }
      }
      for (const item of b.images) {
        const { mime, data_b64, name } = (item ?? {}) as { mime?: unknown; data_b64?: unknown; name?: unknown }
        if (typeof mime !== 'string' || !(mime in CONVERSE_IMAGE_LIMITS.mimes) || typeof data_b64 !== 'string' || (name !== undefined && (typeof name !== 'string' || name.length > 255))) {
          return { status: 400, body: { error: 'invalid_image' } }
        }
        if (data_b64.length > Math.ceil(CONVERSE_IMAGE_LIMITS.bytes / 3) * 4 + 4) {
          return { status: 413, body: { error: 'image_too_large' } }
        }
        const bytes = Buffer.from(data_b64, 'base64')
        if (bytes.length === 0 || bytes.length > CONVERSE_IMAGE_LIMITS.bytes) {
          return { status: bytes.length ? 413 : 400, body: { error: bytes.length ? 'image_too_large' : 'invalid_image' } }
        }
        decoded.push({ mime, bytes, ...(typeof name === 'string' && name ? { name } : {}) })
      }
    }
    if (typeof rawText !== 'string' || (rawText.trim().length === 0 && decoded.length === 0)) {
      return { status: 400, body: { error: 'text required' } }
    }

    if (!hand.connected()) return { status: 503, body: { ok: false, error: 'home_disconnected' } }
    if (!hand.deskReady()) return { status: 503, body: { ok: false, error: homeEntry === 'unsupported' ? 'home_unsupported' : 'home_disconnected' } }

    const draftId = randomUUID()
    const attachmentIds: string[] = []
    for (let i = 0; i < decoded.length; i++) {
      const file = decoded[i]!
      const id = randomUUID()
      const sha256 = createHash('sha256').update(file.bytes).digest('hex')
      const ext = file.mime.split('/')[1]?.replace(/[^a-z0-9]/gi, '') || 'bin'
      const name = file.name ?? `attachment-${i + 1}.${ext}`
      for (let offset = 0; offset < file.bytes.byteLength || (file.bytes.byteLength === 0 && offset === 0); offset += CHUNK_BYTES) {
        if (ctx.signal?.aborted) return { status: 499, body: { ok: false, error: 'aborted' } }
        const slice = file.bytes.subarray(offset, Math.min(file.bytes.byteLength, offset + CHUNK_BYTES))
        const up = await forwardHttp('POST', '/v1/workbench/attachment/chunk', {
          body: { id, draftId, name, mime: file.mime, size: file.bytes.byteLength, sha256, offset, contentBase64: slice.toString('base64') },
          headers: { 'content-type': 'application/json' },
        })
        if (!up.ok) return errorForHandFailure(up.error)
        if (up.status >= 400) return { status: up.status, body: parseJsonSafe(up.body) }
      }
      attachmentIds.push(id)
    }

    const requestId = randomUUID()
    const sayRes = await forwardHttp('POST', '/v1/matter/owner-chat/say', {
      body: { requestId, text: rawText, ...(attachmentIds.length ? { draftId, attachmentIds } : {}) },
      headers: { 'content-type': 'application/json' },
    })
    if (!sayRes.ok) return errorForHandFailure(sayRes.error)
    const sayBody = parseJsonSafe(sayRes.body)
    if (sayRes.status === 409) {
      const code = isObj(sayBody) ? sayBody.error : undefined
      return { status: 409, body: { ok: false, error: code === 'chat_busy' ? 'session_busy' : String(code ?? 'session_busy') } }
    }
    if (sayRes.status >= 400) return { status: sayRes.status, body: sayBody }

    const deadline = Date.now() + CONVERSE_MAX_MS
    let disconnectedSince: number | null = null
    while (Date.now() < deadline) {
      if (!(await abortableSleep(pollMs, ctx.signal))) {
        return { status: 499, body: { ok: false, error: 'aborted' } }
      }
      const pageRes = await forwardHttp('GET', `/v1/matter/owner-chat/page?limit=10&requestId=${encodeURIComponent(requestId)}`)
      if (!pageRes.ok) {
        if (pageRes.error === 'not_own' || pageRes.error === 'unsupported') return errorForHandFailure(pageRes.error)
        disconnectedSince ??= Date.now()
        if (Date.now() - disconnectedSince >= DISCONNECT_GRACE_MS) return errorForHandFailure(pageRes.error)
        continue
      }
      disconnectedSince = null
      if (pageRes.status >= 400) return { status: pageRes.status, body: parseJsonSafe(pageRes.body) }
      const page = parseJsonSafe(pageRes.body)
      if (!isObj(page)) continue
      const receipt = isObj(page.receipt) ? page.receipt : null
      if (receipt?.status === 'replied') {
        const msgs = Array.isArray(page.messages) ? page.messages : []
        const ccMsgs = msgs.filter(m => isObj(m) && m.role === 'cc') as Array<Record<string, unknown>>
        const lastCc = ccMsgs.at(-1)
        const reply = typeof lastCc?.text === 'string' ? lastCc.text : ''
        const narration = Array.isArray(lastCc?.narration) ? lastCc!.narration.filter((s): s is string => typeof s === 'string') : []
        return { status: 200, body: { ok: true, reply, attachments: [], narration } }
      }
      if (receipt?.status === 'failed') {
        const failed = isObj(page.failed) ? page.failed : null
        const err = typeof failed?.error === 'string' ? failed.error : 'converse_failed'
        return { status: 503, body: { ok: false, error: err } }
      }
    }
    return { status: 504, body: { ok: false, error: 'timeout' } }
  }

  async function handleMemoryBridge(routeKey: string): Promise<HandProxyResult> {
    if (routeKey === 'POST /v1/memory/file/write') return { status: 403, body: { error: 'home_only' } }
    const res = await forwardHttp('GET', '/v1/memory/curated')
    if (!res.ok) return errorForHandFailure(res.error)
    const parsed = parseJsonSafe(res.body)
    if (res.status >= 400 || !isObj(parsed)) return { status: res.status, body: parsed }
    const { markdown, mtime } = formatCuratedMarkdown(parsed)
    if (routeKey === 'GET /v1/memory/files') {
      const size = Buffer.byteLength(markdown, 'utf8')
      return { status: 200, body: [{ userId: 'home', fileCount: 1, totalBytes: size, files: [{ name: 'MEMORY.md', path: 'curated.md', size, mtime }] }] }
    }
    return { status: 200, body: { ok: true, userId: 'home', path: 'curated.md', content: markdown } }
  }

  async function handleWorkbenchBridge(ctx: HandProxyContext): Promise<HandProxyResult> {
    const rawLimit = Number(ctx.url.searchParams.get('limit') ?? '100')
    const limit = Number.isFinite(rawLimit) && rawLimit >= 1 ? Math.min(200, Math.trunc(rawLimit)) : 100
    const res = await forwardHttp('GET', `/v1/matters?taskState=1&exclude=chat,act,terminal&limit=${limit}`)
    if (!res.ok) return errorForHandFailure(res.error)
    const parsed = parseJsonSafe(res.body)
    if (res.status >= 400 || !isObj(parsed)) return { status: res.status, body: parsed }
    const rawMatters = Array.isArray(parsed.matters) ? parsed.matters : []
    const tasks = rawMatters.map(mapHomeMatterToTask).filter((x): x is Record<string, unknown> => x !== null)
    return { status: 200, body: { tasks, providers: [], defaultProvider: null, canWechat: false } }
  }

  return {
    getHomeEntry: () => homeEntry,
    isHomeOnly,
    dispose() {
      disposed = true
      offDesk()
    },
    async handle(ctx) {
      if (probing && !LOCAL_ONLY_ROUTES.has(`${ctx.method} ${ctx.url.pathname}`)) {
        await Promise.race([probing, abortableSleep(500, ctx.signal)])
      }
      const routeKey = `${ctx.method} ${ctx.url.pathname}`
      if (LOCAL_ONLY_ROUTES.has(routeKey) || (HERE_ROUTES.has(routeKey) && ctx.url.searchParams.get('here') === '1')) return null

      if (routeKey === 'GET /v1/places' || routeKey === 'GET /v1/roster') {
        return handleEtagHybrid(ctx)
      }
      if (routeKey === 'GET /v1/cli/sessions') {
        return handleCliSessions(ctx)
      }
      if (routeKey === 'GET /v1/cli/helpers') {
        // 小助手的记录只在跑它的那台,也不送回家:先问这台;这台不认识、或说在别的电脑上,才问家里
        const local = await ctx.callLocal()
        if ((local.status !== 404 && local.status !== 409) || !hand.deskReady() || homeEntry === 'not_own') return local
        const res = await forwardHttp('GET', `${ctx.url.pathname}${ctx.url.search}`)
        return res.ok ? toProxyResult(res) : local
      }
      if (routeKey === 'GET /v1/cli/activity' || routeKey === 'POST /v1/cli/decide' || routeKey === 'POST /v1/cli/session-say' || routeKey === 'POST /v1/cli/session-stop') {
        if (!hand.deskReady() || homeEntry === 'not_own') return ctx.callLocal()
        const path = `${ctx.url.pathname}${ctx.url.search}`
        const res = await forwardHttp(ctx.method === 'POST' ? 'POST' : 'GET', path, {
          ...(ctx.method === 'POST' ? { body: ctx.body ?? {}, headers: { 'content-type': 'application/json' } } : {}),
        })
        if (!res.ok || res.status === 404) return ctx.callLocal()
        // 家里说「在别的电脑上」:多半就是这台自己的会话。这台也不认识,才照家里说的回
        const said = res.status === 409 ? parseJsonSafe(res.body) : null
        if (isObj(said) && said.error === 'cli_session_remote') {
          const local = await ctx.callLocal()
          if (local.status !== 404) return local
        }
        return toProxyResult(res)
      }

      if (routeKey === 'POST /v1/companion/converse') return handleConverse(ctx)
      if (routeKey === 'GET /v1/memory/files' || routeKey === 'GET /v1/memory/file' || routeKey === 'POST /v1/memory/file/write') {
        return handleMemoryBridge(routeKey)
      }
      if (routeKey === 'GET /v1/workbench') return handleWorkbenchBridge(ctx)

      if (!isPassThroughPhoneRoute(routeKey)) return null

      let targetPath = `${ctx.url.pathname}${ctx.url.search}`
      let timeoutMs: number | undefined
      if (routeKey === 'GET /v1/subscribe/topics') {
        const cloned = new URL(ctx.url.toString())
        const w = Number(cloned.searchParams.get('wait_ms') ?? '0')
        if (Number.isFinite(w) && w > TOPICS_WAIT_CAP_MS) cloned.searchParams.set('wait_ms', String(TOPICS_WAIT_CAP_MS))
        targetPath = `${cloned.pathname}${cloned.search}`
        timeoutMs = TOPICS_WAIT_CAP_MS + 6_000
      }

      const headers: Record<string, string> = {}
      if (ctx.method === 'POST' || ctx.method === 'PUT') headers['content-type'] = 'application/json'
      const ifNoneMatch = ctx.headers?.get('if-none-match')
      if (ifNoneMatch) headers['if-none-match'] = ifNoneMatch

      const res = await forwardHttp(ctx.method === 'POST' ? 'POST' : 'GET', targetPath, {
        ...(ctx.method === 'POST' ? { body: ctx.body ?? {} } : {}),
        ...(Object.keys(headers).length ? { headers } : {}),
        ...(timeoutMs ? { timeoutMs } : {}),
      })
      return toProxyResult(res)
    },
  }
}
