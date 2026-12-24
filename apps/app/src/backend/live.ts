/**
 * live.ts — 真连接后端:经中继用协议包 v2 连回家里的 daemon(spec §4)。
 * 订阅主题拿摘要与版本号,req 拉详情;每个返回过 PHONE_API_SCHEMAS,每条事件过主题 schema;
 * 错误码映射在 net/errors.ts,连接状态机在 net/connection.ts。
 * 纯 TS,不引 react-native:socket 由调用方注入(RN 用 net/rn-connect.ts),根目录的进程内端到端测试也直接用它。
 * 日志只写错误码与路由键,从不写令牌。
 *
 * 重入:协议客户端在 onStatus / onSubscriptionError 钩子里(connecting / down 时 conn 还是空的)被同步回调
 * request() / subscribe() 会开出第二条连接。所以钩子里只改状态(连接监听者照常同步收到),
 * 钩子期间对客户端的一切调用(请求、挂订阅、退订、关)都推到微任务之后。
 */
import {
  makeProtocolClient, NotebookPageResponse, NotebookUnseenResponse, NotebookSeenRequest, NotebookSeenResponse, NotebookWriteResponse, NotebookPaperResponse, NotebookDeleteResponse, NotebookDeletionsResponse, NotebookStrikeResponse, phoneRouteRequest, RESPONSE_SCHEMAS, makePhoneApi, toProtocolRequest, PHONE_API_SCHEMAS, PHONE_ANSWER_MAX_JSON, PHONE_SAY_MAX_CHARS, PHONE_TRANSCRIBE_MAX_BYTES, PHONE_TRANSCRIBE_MIMES,
  PhoneJoinsSnapshot, HomeTopic, ApprovalsTopic, AgentsTopic, MatterTopic, TopicsSnapshot, Matter,
  type ClientOpts, type ProtocolClient, type ProtocolSocket, type PhoneTransport,
} from '@wechat-cc/protocol'
import type { GoalBackend } from './types'
import { resolvePhoneJoin } from '../account/join-approval'
import { INITIAL_CONNECTION, reduceConnection, type ConnEvent } from '../net/connection'
import { mapPhoneError, transportErrorCode } from '../net/errors'
import {
  BackendError,
  type ApprovalExplanationT, type Backend, type Connection, type DeviceRowT, type EntryOptionsT,
  type MatterDetailT, type MatterT, type PhoneChangesTurnT, type ProgressSummaryT, type Unsubscribe,
  type ChatPageT, type ChatJobT, type ConnectionsT, type NativeSessionRowT, type NativeSessionPageT, type SessionContinueT,
  type MatterSayResultT, type MatterInputT, type CliSessionRowT, type CliActivityItemT, type OverseerTodayT, type CompanionHomeT, type FeedEventT, type PresenceT, type UploadStateT, type EntryModelCatalogT, type MemoryViewT, type ChatModelViewT, type ChatSearchHitT, type LetterSummaryT, type FileChunkT, type JobsViewT, type ActivityPageT, type RewindPreviewT, type PocketT,
} from './types'

type Topic = Parameters<Backend['subscribe']>[0]
/** 常驻订阅:没人用时协议客户端不连,状态机就不知道电脑在不在。approvals 最轻,也是「此刻」最要紧的那份。 */
const LIVENESS: Topic = 'approvals'
/** 此刻页读首屏动态的条数(daemon 默认 30、上限 100)。 */
const HOME_LIMIT = 20

export type LiveDeps = {
  open: () => ProtocolSocket
  token: string
  build?: string
  deferStart?: boolean
  now?: () => number
  log?: (line: string) => void
  makeClient?: (o: ClientOpts) => ProtocolClient
  clientOpts?: Partial<Pick<ClientOpts, 'requestTimeoutMs' | 'handshakeTimeoutMs' | 'keepaliveMs' | 'requestDeadlineMs'>>
}

const schemaOf = (topic: string) =>
  topic === 'phone-joins' ? PhoneJoinsSnapshot : topic === 'topics' ? TopicsSnapshot : topic === 'home' ? HomeTopic : topic === 'approvals' ? ApprovalsTopic : topic === 'agents' ? AgentsTopic : MatterTopic

type Reg = { topic: Topic; cbs: Set<(d: unknown) => void>; off: (() => void) | null; last?: unknown; pinned: boolean }

export function makeLiveBackend(d: LiveDeps): Backend {
  const now = d.now ?? (() => Date.now())
  const log = d.log ?? (() => {})
  const mk = d.makeClient ?? makeProtocolClient
  let conn: Connection = INITIAL_CONNECTION
  const connLs = new Set<(c: Connection) => void>()
  const regs = new Map<string, Reg>()
  let client: ProtocolClient | null = null
  let gen = 0
  let disposed = false
  let hookDepth = 0
  let notebookUnseenMissing = false

  /** 在协议客户端的钩子里跑:期间对客户端的调用一律推迟(见文件头「重入」)。 */
  function hooked(fn: () => void): void {
    hookDepth++
    try { fn() } finally { hookDepth-- }
  }
  /** 碰客户端的动作:在钩子里 ⇒ 微任务之后再做;否则立刻做。 */
  function later(fn: () => void): void {
    if (hookDepth > 0) queueMicrotask(fn)
    else fn()
  }

  function dispatch(e: ConnEvent): void {
    const next = reduceConnection(conn, e)
    if (next === conn) return
    conn = { ...next, topics: next.state === 'online' ? (client?.capabilities?.().topics) : next.state === 'revoked' ? undefined : conn.topics }
    // 一个监听者抛错不能打断别的监听者,更不能打断 revoke() 后面的 closeClient()。
    for (const cb of [...connLs]) {
      try { cb(conn) } catch (e) { log(`connection listener threw (${e instanceof Error ? e.name : 'unknown'})`) }
    }
  }
  const connection = (): Connection => conn
  function closeClient(): void {
    gen++ // 旧客户端之后的回调一律作废
    const c = client
    client = null
    for (const r of regs.values()) {
      r.off = null
      if (r.topic === 'phone-joins') r.last = undefined
    }
    if (c) later(() => { try { c.close() } catch { /* 已关 */ } })
  }
  function revoke(): void {
    dispatch({ t: 'revoked' })
    closeClient()
  }
  function onEvent(r: Reg, data: unknown): void {
    const p = schemaOf(r.topic).safeParse(data)
    if (!p.success) { log(`topic ${r.topic}: bad event dropped`); return }
    r.last = p.data
    dispatch({ t: 'synced', at: now() })
    for (const cb of [...r.cbs]) cb(p.data)
  }
  function attach(r: Reg): void {
    later(() => {
      const c = client
      if (!c || r.off || regs.get(r.topic) !== r) return
      const my = gen
      try {
        const off = c.subscribe(r.topic, data => { if (my === gen) onEvent(r, data) })
        r.off = off
      } catch (e) { r.off = null; log(`topic ${r.topic}: subscribe failed (${e instanceof Error ? e.message : 'unknown'})`) }
    })
  }
  function start(): void {
    if (client || disposed || conn.state === 'revoked') return
    const my = ++gen
    client = mk({
      // 协议客户端只说 v2(2026-10-25 v1 退休):回来 v1 ⇒ 当中继篡改,拒绝降级(downgrade_refused)
      ...d.clientOpts,
      open: d.open,
      token: d.token,
      build: d.build,
      onStatus: s => hooked(() => {
        if (my !== gen) return
        if (s === 'auth_failed') revoke()
        else {
          if (s === 'down' || s === 'connecting') {
            const joins = regs.get('phone-joins')
            if (joins) joins.last = undefined
          }
          dispatch({ t: 'status', s })
        }
      }),
      onSubscriptionError: (topic, code) => hooked(() => {
        if (my !== gen) return
        if (code === 'auth_failed') { revoke(); return }
        log(`topic ${topic}: ${code}`)
        // 这份订阅已作废:清掉句柄,下次重连(start)时重挂。
        const r = regs.get(topic)
        if (r) r.off = null
      }),
      onProtocolError: reason => log(`protocol: ${reason}`),
    })
    for (const r of regs.values()) attach(r)
  }

  type WireCall = Parameters<typeof toProtocolRequest>[0]
  async function requestJson(select: (routes?: 'v1') => WireCall) {
    let selected = select(client?.routes?.())
    let key = selected.key
    if (hookDepth > 0) await new Promise<void>(r => queueMicrotask(r))
    if (conn.state === 'revoked') throw new BackendError('revoked')
    if (!client) throw new BackendError('offline')
    const c = client
    const my = gen
    let res: Awaited<ReturnType<ProtocolClient['request']>>
    try {
      res = await c.request({ ...toProtocolRequest(selected), forRoutes: routes => {
        selected = select(routes)
        key = selected.key
        return toProtocolRequest(selected)
      } })
    } catch (e) {
      // 这条可能已经送到电脑上,是我们自己把连接关了(进后台 / dispose / 撤销):不能说「没送到」。
      // 撤销了 ⇒ revoked;否则 ⇒ timeout,store 译成「不确定」,页面去重拉。
      if (e instanceof Error && e.message === 'closed' && (my !== gen || disposed)) {
        // (await 期间 revoke() 可能已改了 conn;TS 按 await 之前的收窄判断,这里重新读一次。)
        if (connection().state === 'revoked') throw new BackendError('revoked')
        log(`${key}: closed locally while in flight`)
        throw new BackendError('timeout')
      }
      if (d.deferStart && my !== gen) throw new BackendError(connection().state === 'revoked' ? 'revoked' : 'timeout')
      const code = transportErrorCode(e)
      if (code === 'revoked') revoke()
      else log(`${key}: ${code}`)
      throw new BackendError(code)
    }
    if (my !== gen || connection().state === 'revoked') throw new BackendError('revoked')
    let json: unknown = null
    try { json = res.json() } catch { /* 非 JSON:交给状态码判断 */ }
    if (key === 'GET /v1/notebook/unseen' || key === 'GET /v1/notebook/deletions') {
      const error = typeof json === 'object' && json !== null && 'error' in json ? json.error : undefined
      // Old phone panels reject unregistered routes before dispatching them.
      if (res.status === 404 || error === 'unknown_route' || (res.status === 403 && error === 'route_not_allowed')) {
        if (key === 'GET /v1/notebook/unseen') notebookUnseenMissing = true
        return { key, json: null }
      }
    }
    const mapped = key === 'POST /v1/knowledge/facts/set_fact_status' && res.status < 400 ? null : mapPhoneError(res.status, json)
    if (mapped) {
      if (mapped === 'revoked') revoke()
      else log(`${key}: ${res.status} ${mapped}`)
      throw new BackendError(mapped)
    }
    return { key, json }
  }

  /** 类型化客户端的传输(F3):路径由 PHONE_CALLS 拼，响应过 PHONE_API_SCHEMAS。 */
  const send: PhoneTransport = async req => {
    const { key, json } = await requestJson(routes => phoneRouteRequest(req, routes))
    const schema = key === req.key
      ? PHONE_API_SCHEMAS[req.key] : RESPONSE_SCHEMAS[key]
    const p = schema ? schema.safeParse(json) : null
    if (!p || !p.success) { log(`${key}: response did not match schema`); throw new BackendError('unknown') }
    if (key === req.key) { dispatch({ t: 'synced', at: now() }); return p.data }
    // v1 shares the data but some routes omit the legacy success envelope.
    // Parse the phone projection from raw JSON too: the desktop union may strip
    // phone-only fields, including the optional task.networkSuspended observation.
    const data = json as Record<string, unknown>
    const projected = key === 'POST /v1/matter/say' ? { ok: true, result: data }
      : key === 'GET /v1/matter/owner-chat/search' ? { ok: true, hits: (data.hits as Array<Record<string, unknown>>).map(h => {
        const text = String(h.text ?? '')
        return { id: h.id, role: h.kind === 'user' ? 'me' : 'cc', text: text.slice(0, 600), truncated: text.length > 600, at: h.createdAt, source: h.source ?? null }
      }) }
      : { ...data, ok: true }
    const phone = PHONE_API_SCHEMAS[req.key]?.safeParse(projected)
    if (!phone?.success) throw new BackendError('unknown')
    dispatch({ t: 'synced', at: now() })
    return phone.data
  }
  const api = makePhoneApi(send)
  let capability: ReturnType<typeof api.places.get> | undefined
  const places = () => capability ??= api.places.get().finally(() => { capability = undefined })
  // Recheck before dispatch, including revalidation of old query slots on reconnect.
  const goalOnly = async <T>(run: () => Promise<T>): Promise<T> => {
    if (!(await places()).standingGoals) throw new BackendError('standing_goals_off')
    return run()
  }
  const goals: GoalBackend = {
    list: query => goalOnly(() => api.goals.list({query})),
    async read(matterId) {
      try { return await goalOnly(() => api.goals.read({query:{matterId}})) }
      catch (error) {
        if (error instanceof BackendError && error.code === 'not_found') return {goal:null}
        throw error
      }
    },
    draft: (original, projectId) => goalOnly(() => api.goals.draft({body:{original, projectId}, retry:false})),
    write: attempt => goalOnly(async () => {
      switch (attempt.kind) {
        case 'create': return (await api.goals.create({body:attempt.body, retry:false})).goal
        case 'update': return (await api.goals.update({body:attempt.body, retry:false})).goal
        case 'control': return (await api.goals.control({body:attempt.body, retry:false})).goal
        case 'decide': return (await api.goals.decide({body:attempt.body, retry:false})).goal
      }
    }),
    receipt: attempt => goalOnly(async () => (await api.goals.read({query:{
      id: attempt.kind === 'create' ? undefined : attempt.body.id, requestId: attempt.body.requestId,
    }})).goal),
  }
  // 已配对设备走共同路由。目前 PHONE_CALLS 还没有本子的声明。
  async function notebookResult<T>(call: WireCall, schema: { safeParse(input: unknown): { success: true; data: T } | { success: false } }): Promise<T> {
    const { json } = await requestJson(() => call)
    const parsed = schema.safeParse(json)
    if (!parsed.success) throw new BackendError('unknown')
    dispatch({ t: 'synced', at: now() })
    return parsed.data
  }
  function strip<T extends { ok: true }>(r: T): Omit<T, 'ok'> {
    const { ok: _ok, ...rest } = r
    return rest
  }

  regs.set(LIVENESS, { topic: LIVENESS, cbs: new Set(), off: null, pinned: true })
  if (!d.deferStart) start()

  const backend: Backend = {
    mode: 'live',
    goals,
    connection: () => conn,
    onConnection(cb) { connLs.add(cb); cb(conn); return () => { connLs.delete(cb) } },
    subscribe<T>(topic: Topic, cb: (data: T) => void): Unsubscribe {
      let reg = regs.get(topic)
      if (!reg) { reg = { topic, cbs: new Set(), off: null, pinned: false }; regs.set(topic, reg); attach(reg) }
      const r = reg
      const f = cb as (x: unknown) => void
      r.cbs.add(f)
      if (r.last !== undefined) f(r.last)
      return () => {
        r.cbs.delete(f)
        if (r.cbs.size > 0 || r.pinned || regs.get(topic) !== r) return
        regs.delete(topic)
        const off = r.off
        r.off = null
        if (off) later(off)
      }
    },
    hasCurrentPhoneJoinSnapshot() {
      return client !== null && connection().state === 'online' && regs.get('phone-joins')?.last !== undefined
    },
    async resolvePhoneJoin(input) {
      const c = client, at = gen, epoch = connection().epoch
      if (!c || connection().state !== 'online') return 'unavailable'
      const result = await resolvePhoneJoin(c, input)
      return at === gen && connection().epoch === epoch ? result : 'unavailable'
    },
    async roster(_signal) { return api.roster.get() },
    places,
    async placeSeen(key) { await api.places.seen({ body: { key } }) },
    async placeAnswer(id, answer) { await api.places.answer({ body: { id, answer } }) },
    async topics(p) { return api.topics.list({ query: p }) },
    async topicDetail(p) { return api.topics.detail({ query: p }) },
    async topicEdit(action, input) { await api.topics[action]({ body: input as never }) },
    async topicUnmerge(id) { await api.topics.unmerge({ body: { id } }) },
    async topicMoveFolder(input) { await api.topics.moveFolder({ body: input }) },
    async topicOpen(id, requestId) { return api.topics.open({ body: { id, requestId }, retry: true }) },
    async matterHistory() {
      if (conn.state === 'revoked') throw new BackendError('revoked')
      if (!client) throw new BackendError('offline')
      if (client.routes?.() !== 'v1') return (await api.matters.list({ query: {} })).matters
      const my = gen
      const res = await client.request({ method: 'GET', path: '/v1/matters?status=open,replied,done,archived&exclude=chat,act,terminal&limit=200&taskState=1' })
      if (gen !== my || connection().state === 'revoked') throw new BackendError('offline')
      if (res.status !== 200) throw new BackendError(res.status === 404 ? 'not_found' : 'unavailable')
      const parsed = Matter.array().safeParse(res.json<{ matters?: unknown }>().matters)
      if (!parsed.success) throw new BackendError('unknown')
      return parsed.data
    },
    async matters() {
      return (await api.matters.list({ query: {} })).matters
    },
    async ccActs() {
      return (await api.matters.list({ query: { kind: 'act' } })).matters.filter(m => m.kind === 'act')
    },
    async matter(id) {
      return strip(await api.matters.get({ query: { id } }))
    },
    async matterInputReceipt(id, requestId) {
      try {
        return (await api.matters.inputReceipt({ query: { id, requestId } })).input
      } catch (e) {
        if (e instanceof BackendError && e.code === 'not_found') return null
        throw e
      }
    },
    async insight(id, lang) {
      const r = await api.matters.insight({ query: { id, lang } })
      return { explanations: r.explanations, progress: r.progress }
    },
    async changes(id) {
      return (await api.matters.changes({ query: { id } })).turn
    },
    async reviewMark(p) {
      await api.matters.reviewMark({ body: { id: p.id, artifactId: p.artifactId, path: p.path, mark: 'accepted' } })
    },
    async reviewReturn(p) {
      if (p.comment.length > PHONE_SAY_MAX_CHARS) throw new BackendError('invalid')
      await api.matters.reviewReturn({ body: { id: p.id, artifactId: p.artifactId, paths: p.paths, comment: p.comment } })
    },
    // 行评论(切片 4):建按 commentId 幂等(同内容回原行);删也幂等(哪儿都没有这个 id ⇒ daemon 当已删过)⇒ 超时可自动重发。
    // 发出不自动重发(retry:false,协议客户端超时只拒不重发):重发时草稿多半已记成已发出,会回「没有草稿」。
    async reviewComment(p) {
      if (p.body.length > 2000) throw new BackendError('invalid')
      await api.matters.reviewComment({ body: { id: p.id, commentId: p.commentId, artifactId: p.artifactId, path: p.path, hunk: p.hunk, hunkSha256: p.hunkSha256, body: p.body }, retry: true })
    },
    async reviewCommentDelete(p) {
      await api.matters.reviewComment({ body: { id: p.id, commentId: p.commentId, delete: true }, retry: true })
    },
    async reviewCommentsSend(p) {
      if ((p.summary?.length ?? 0) > 2000) throw new BackendError('invalid')
      const r = await api.matters.reviewCommentsSend({ body: { id: p.id, inputRequestId: p.requestId, ...(p.summary ? { summary: p.summary } : {}) }, retry: false })
      return { sent: r.sent ?? 0, remaining: r.remaining ?? 0, skippedDiscarded: r.skippedDiscarded ?? 0 }
    },
    async rewindPreview(p) {
      return (await api.matters.rewindPreview({ query: { id: p.id, artifactId: p.artifactId } })).preview
    },
    async rewind(p) {
      // 不自动重发:超时 ⇒ 不确定(页面说「过一会儿看看」),重发要主人自己再点 —— 那时 token 多半已过期,会重拉预览
      await api.matters.rewind({ body: { id: p.id, artifactId: p.artifactId, token: p.token } })
    },
    conversationEvents: since=>api.conversation.events({query:{since}}),
    stopConversation: async turnId=>{await api.conversation.stop({body:{turnId}})},
    conversationWindow: p => api.conversation.window({query:p}),
    conversationWork: async () => {
      const workReferences=new Map<string,NonNullable<Awaited<ReturnType<NonNullable<Backend['conversationWork']>>>>['references'][number]>()
      const workResults=new Map<string,NonNullable<Awaited<ReturnType<NonNullable<Backend['conversationWork']>>>>['results'][number]>()
      let workScope:string|undefined
      let cursor:string|undefined
      const visited=new Set<string>()
      do {
        const page=await api.conversation.work({query:{cursor}})
        if(page.scope&&page.scope!==workScope){workReferences.clear();workResults.clear();workScope=page.scope}
        for(const ref of page.references)workReferences.set(ref.id,ref)
        for(const result of page.results)workResults.set(result.id,result)
        cursor=page.nextCursor??undefined
        if(cursor){if(visited.has(cursor))throw new BackendError('unknown');visited.add(cursor)}
      }while(cursor)
      return {references:[...workReferences.values()],results:[...workResults.values()]}
    },
    async chat(p) {
      return strip(await api.chat.page({ query: { before: p.before || undefined, limit: p.limit } }))
    },
    async chatSay(text, requestId, materials) {
      if (text.length > PHONE_SAY_MAX_CHARS) throw new BackendError('invalid')
      const body = materials?.attachmentIds.length ? { requestId, text, draftId: materials.draftId, attachmentIds: materials.attachmentIds } : { requestId, text }
      return (await api.chat.say({ body, retry: true })).job
    },
    async chatSearch(q,before) {
      const query = q.trim()
      if (!query || query.length > 200) throw new BackendError('invalid')
      if(before){const w=await api.conversation.window({query:{q:query,before,limit:30}});return w.messages.reverse().map(m=>({id:m.messageId,role:m.kind==='user'?'me' as const:'cc' as const,text:m.text.slice(0,600),truncated:m.text.length>600,at:m.createdAt,source:m.source}))}
      return (await api.chat.search({ query: { q: query } })).hits
    },
    async notebookPage(query) {
      const params = new URLSearchParams()
      if (query.day) params.set('day', query.day)
      if (query.after) params.set('after', query.after)
      if (query.fonts) params.set('fonts', query.fonts)
      /* link-scan: device-only */
      return notebookResult({ method: 'GET', key: 'GET /v1/notebook', path: `/v1/notebook?${params}` }, NotebookPageResponse)
    },
    async notebookUnseen() {
      if (notebookUnseenMissing) return undefined
      try {
        /* link-scan: device-only */
        const { json } = await requestJson(() => ({ method: 'GET', key: 'GET /v1/notebook/unseen', path: '/v1/notebook/unseen' }))
        const result = NotebookUnseenResponse.safeParse(json)
        return result.success && result.data.unseen ? result.data.day ?? undefined : undefined
      } catch { return undefined }
    },
    async notebookSeen(ids) {
      const body = { ids }
      if (!NotebookSeenRequest.safeParse(body).success) throw new BackendError('invalid')
      /* link-scan: device-only */
      await notebookResult({ method: 'POST', key: 'POST /v1/notebook/seen', path: '/v1/notebook/seen', body }, NotebookSeenResponse)
    },
    async notebookWrite(body) {
      /* link-scan: device-only */
      const result = await notebookResult({ method: 'POST', key: 'POST /v1/notebook/write', path: '/v1/notebook/write', body }, NotebookWriteResponse)
      return 'entry' in result ? result.entry : null
    },
    async notebookDelete(id) {
      /* link-scan: device-only */
      const result = await notebookResult({ method: 'POST', key: 'POST /v1/notebook/delete', path: '/v1/notebook/delete', body: { id } }, NotebookDeleteResponse)
      return result.deleted
    },
    async notebookDeletions(after) {
      /* link-scan: device-only */
      const { json } = await requestJson(() => ({ method: 'GET', key: 'GET /v1/notebook/deletions', path: `/v1/notebook/deletions?after=${after}` }))
      if (json === null) return undefined
      return NotebookDeletionsResponse.parse(json)
    },
    async notebookStrike(id, struck) {
      /* link-scan: device-only */
      await notebookResult({ method: 'POST', key: 'POST /v1/notebook/strike', path: '/v1/notebook/strike', body: { id, struck } }, NotebookStrikeResponse)
    },
    async notebookPaper(paper) {
      /* link-scan: device-only */
      const result = await notebookResult({ method: 'POST', key: 'POST /v1/notebook/paper', path: '/v1/notebook/paper', body: { paper } }, NotebookPaperResponse)
      return result.paper
    },
    async memory() {
      return strip(await api.memory.get())
    },
    async correctMemory(id, verdict) {
      await api.memory.correct({ body: { id, verdict } })
    },
    async memoryRetractions() {
      return (await api.memory.retractions()).items
    },
    async restoreMemory(key) {
      const r = await api.memory.restore({ body: { key } })
      return { restored: r.restored, note: r.note }
    },
    async pocket() {
      // 这一条还带名字、SVG 画像、表情库;App 只取待办与 PNG 画像
      const r = await api.state.get()
      return { todos: { active: r.todos.active, settled: r.todos.settled }, portraitPng: r.portraitPng ?? null }
    },
    async setTodo(id, status) {
      // 不自动重发:超时 ⇒ 不确定,页面重拉
      await api.todos.set({ body: { id, status } })
    },
    async uploadChunk(p) {
      // 不自动重发:同一块重传由上传循环先问进度再续(uploadStatus),不在协议层盲重试。
      return strip(await api.attachments.chunk({ body: p }))
    },
    async uploadStatus(id, draftId) {
      return strip(await api.attachments.upload({ query: { id, draftId } }))
    },
    async discardUpload(id, draftId) {
      await api.attachments.discard({ body: { id, draftId } })
    },
    async chatModel() { return strip(await api.chat.model()) },
    async setChatModel(provider, model) { return strip(await api.chat.setModel({ body: { provider, model } })) },
    async chatFileChunk(p) {
      return strip(await api.chat.file({ query: { id: p.messageId, i: p.index, offset: p.offset } }))
    },
    async jobs() {
      return strip(await api.jobs.list())
    },
    async jobsAction(id, action) {
      // 正文恰好 { id, action }(daemon 多一个键就 400)
      await api.jobs.action({ body: { id, action } })
    },
    async activity(p) {
      return strip(await api.activity.list({ query: { cursor: p?.cursor || undefined } }))
    },
    async letters() {
      return (await api.letters.list()).letters
    },
    async letterPageChunk(p) {
      return strip(await api.letters.page({ query: { id: p.id, p: p.page, offset: p.offset } }))
    },
    async chatVoice(messageId, index) {
      return strip(await api.chat.voice({ query: { id: messageId, i: index } }))
    },
    async transcribeStatus() {
      return { configured: (await api.chat.transcribeStatus()).configured }
    },
    async transcribe(p) {
      // 一帧装不下的在手机上就拦,不白传;不自动重发(转一次就够,重发会让电脑再转一遍)。
      if (p.audioBase64.length > Math.ceil(PHONE_TRANSCRIBE_MAX_BYTES / 3) * 4) throw new BackendError('too_large')
      if (!p.audioBase64 || !(PHONE_TRANSCRIBE_MIMES as readonly string[]).includes(p.mime)) throw new BackendError('invalid')
      return (await api.chat.transcribe({ body: { mime: p.mime, audioBase64: p.audioBase64 } })).text
    },
    async sticker(file) {
      return strip(await api.stickers.get({ suffix: file, query: { b64: 1 } }))
    },
    async connections(refreshUsage) {
      return strip(await api.connections.get(refreshUsage ? { query: { usage: 'refresh' }, retry: false } : { query: {} }))
    },
    async setOwnComputer(id, active) {
      if (client?.routes?.() === 'v1') {
        try {
          const { json } = await requestJson(() => ({
            key: 'POST /v1/hands/own',
            method: 'POST',
            path: '/v1/hands/own',
            body: { id, active },
            retry: false,
          }))
          const parsed = RESPONSE_SCHEMAS['POST /v1/hands/own']?.safeParse(json)
          if (!parsed?.success) return { ok: false, error: 'unknown' }
          const data = parsed.data as { ok: true; id: string; active: boolean; online: boolean } | { ok: false; error: string }
          if (data.ok) {
            dispatch({ t: 'synced', at: now() })
            return { ok: true, id: data.id, active: data.active, online: data.online }
          }
          return { ok: false, error: data.error }
        } catch (e) {
          return { ok: false, error: e instanceof BackendError ? e.code : 'unknown' }
        }
      }
      try {
        const res = await api.set.apply({ body: { op: 'set_own_computer', id, active } })
        if (res && typeof res === 'object' && 'ok' in res && res.ok === true) {
          return { ok: true, id, active, online: 'online' in res && typeof res.online === 'boolean' ? res.online : false }
        }
        const err = res && typeof res === 'object' && 'error' in res && typeof res.error === 'string' ? res.error : 'unknown'
        return { ok: false, error: err }
      } catch (e) {
        return { ok: false, error: e instanceof BackendError ? e.code : 'unknown' }
      }
    },
    checkup:()=>api.checkup.get(),
    checkupEstimate:()=>api.checkup.estimate({body:{full:false}}),
    checkupRun:expectedTargetKey=>api.checkup.run({body:{full:false,expectedTargetKey},retry:false}),
    checkupCancel:()=>api.checkup.cancel({body:{},retry:false}),
    checkupSettings:periodicProbe=>api.checkup.settings({body:{periodicProbe},retry:false}),
    async sessions(provider, cursor, q) {
      if (q !== undefined && (q.length > 200 || q.includes('\0'))) throw new BackendError('invalid')
      const r = await api.sessions.list({ query: { provider, cursor: cursor || undefined, q: q ? q.trim() : undefined } })
      return { items: r.items, nextCursor: r.nextCursor, ...(r.names ? { names: r.names } : {}) }
    },
    async session(key, cursor, window) {
      if (window === 'recent' && cursor !== undefined) throw new BackendError('invalid')
      return strip(await api.sessions.get({ query: { key, cursor: cursor || undefined, window: window || undefined } }))
    },
    async continuePreview(key) {
      return strip(await api.sessions.continuePreview({ query: { key } }))
    },
    async continueSession(key) {
      // 幂等(spec D9):超时后协议客户端可以原样重发,daemon 回同一件事。
      const r = await api.sessions.continue({ body: { key }, retry: true })
      return { matterId: r.matterId }
    },
    async handoff(p) {
      // 幂等(requestId;一件事也只交一次):超时后协议客户端可以原样重发,daemon 回同一件。
      const r = await api.matters.handoff({ body: { id: p.id, requestId: p.requestId, providerId: p.providerId }, retry: true })
      return { matterId: r.matterId }
    },
    async cliSessions(sessionId) {
      return (await api.cli.sessions({ query: sessionId ? { session_id: sessionId } : { unhooked: '1' } })).sessions
    },
    async cliPermission(p) {
      // 有码就带码:防止这期间换了一项待批,手机批到了没看过的那一项。
      return (await api.cli.permission({ body: { session_id: p.sessionId, ...(p.hash ? { hash: p.hash } : {}), decision: p.decision, ...(p.remember ? { remember: true } : {}) } })).rule
    },
    cliStop:async(sessionId,runId)=>{await api.cli.stop({body:{session_id:sessionId,run_id:runId,confirmed:true}})},
    async cliSay(sessionId, text) {
      const r = await api.cli.say({ body: { session_id: sessionId, text } })
      return { sayId: r.say_id ?? null }
    },
    async cliActivity(sessionId) {
      return (await api.cli.activity({ query: { session_id: sessionId } })).items
    },
    async today() {
      return (await api.today.get()).today
    },
    async home() {
      // 此刻页只要 CC 在干什么 + 最近一张带回来的东西;20 条够盖住一天里的想法 / 聊天日摘要。
      const r = await api.home.get({ query: { limit: HOME_LIMIT } })
      return { presence: r.presence, seenUntil: r.seen_until, unread: r.unread, events: r.events }
    },
    async markSeen(until) {
      return (await api.home.seen({ body: { until } })).seen_until
    },
    async decide(p) {
      return (await api.matters.permission({ body: { id: p.id, runId: p.runId, requestId: p.requestId, decision: p.decision, ...(p.reason ? { reason: p.reason } : {}), ...(p.remember ? { remember: true } : {}) } })).rule
    },
    async permissionScript(p) { return await api.permissions.script({query:p}) },
    async artifactChunk(p) {
      const r = strip(await api.matters.artifact({ query: { id: p.id, artifactId: p.artifactId, sha256: p.sha256, offset: p.offset } }))
      return { offset: r.offset, nextOffset: r.nextOffset, size: r.size, contentBase64: r.contentBase64 }
    },
    async stop(p) {
      await api.matters.stop({ body: { id: p.id, runId: p.runId } })
    },
    async worktree(p) {
      return strip(await api.matters.worktree({ body: { id: p.id, action: p.action } }))
    },
    async worktreeScript(p) {
      return strip(await api.matters.worktree({ body: { id: p.id, action: p.action } }))
    },
    async answer(p) {
      if (p.answers !== null && JSON.stringify(p.answers).length > PHONE_ANSWER_MAX_JSON) throw new BackendError('invalid')
      await api.matters.answer({ body: { id: p.id, runId: p.runId, requestId: p.requestId, answers: p.answers } })
    },
    async say(id, text, requestId, options) {
      if (text.length > PHONE_SAY_MAX_CHARS) throw new BackendError('invalid')
      // A reconnect checks the durable receipt. Only an explicit user retry replays the POST.
      return (await api.matters.say({ body: { id, text, requestId, ...(options?.runId ? { runId: options.runId } : {}), ...(options?.attachmentIds?.length && options.draftId ? { draftId: options.draftId, attachmentIds: options.attachmentIds } : {}) }, retry: false })).result
    },
    async entryModels(providerId, projectId) {
      return (await api.entry.models({ query: { providerId, projectId: projectId || undefined } })).catalog
    },
    async entryOptions() {
      return strip(await api.entry.options())
    },
    async create(p) {
      const body = {
        requestId: p.requestId, text: p.text,
        target: p.projectId ? { kind: 'project', projectId: p.projectId, ...(p.isolation ? { isolation: 'worktree', ...(p.base ? { base: p.base } : {}) } : {}) } : { kind: 'managed' },
        ...(p.providerId ? { providerId: p.providerId } : {}),
        ...(p.attachmentIds?.length && p.draftId ? { draftId: p.draftId, attachmentIds: p.attachmentIds } : {}),
        ...(p.execution && (p.execution.model || p.execution.reasoningEffort) ? { execution: { ...(p.execution.model ? { model: p.execution.model } : {}), ...(p.execution.reasoningEffort ? { reasoningEffort: p.execution.reasoningEffort } : {}) } } : {}),
        // 做到条件成立为止(10-20):只跟独立工作区一起带;daemon 没开独立工作区会回 until_requires_worktree
        ...(p.until && p.projectId && p.isolation ? { until: { command: p.until.command, maxRounds: p.until.maxRounds } } : {}),
      }
      try {
        const r = await api.matters.create({ body, retry: true })
        return { matterId: r.receipt.matterId }
      } catch (e) {
        if (!(e instanceof BackendError) || e.code !== 'timeout') throw e
        // 超时不等于没收到:按 requestId 查一次回执,查到就当成功。
        try {
          const r = await api.matters.createReceipt({ query: { requestId: p.requestId } })
          return { matterId: r.receipt.matterId }
        } catch (e2) {
          // 查回执时发现被撤销:如实报 revoked,别让原来的超时盖掉。
          if (e2 instanceof BackendError && e2.code === 'revoked') throw e2
          throw e
        }
      }
    },
    async devices() {
      return (await api.set.state()).remote.devices
    },
    async renameDevice(label) {
      const me = (await backend.devices()).find(x => x.current)
      if (!me) throw new BackendError('unknown')
      await api.set.apply({ body: { op: 'label_device', id: me.id, label } })
    },
    async registerPush(platform, token) {
      await api.push.register({ body: { platform, token } })
    },
    async testPush() {
      return (await api.push.test({ body: {} })).result
    },
    async unpair() {
      await api.set.apply({ body: { op: 'unpair_self' } })
      backend.dispose()
    },
    setActive(active) {
      if (disposed) return
      if (active) start()
      else closeClient()
    },
    dispose() { disposed = true; closeClient() },
  }
  return backend
}
