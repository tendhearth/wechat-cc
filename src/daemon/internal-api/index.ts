/**
 * internal-api — localhost HTTP entry that the standalone wechat-mcp
 * stdio MCP server (RFC 03 §5) calls back into for tool implementations
 * (reply, memory, voice, projects, ...). Without this, the stdio MCP
 * subprocess would have no way to reach the daemon's ilink connection,
 * memory directory, etc.
 *
 * Trust model:
 *   - Binds 127.0.0.1 only (never reachable off-host)
 *   - Random port (binds to :0, captures actual port post-listen)
 *   - 32-byte random bearer token written to <stateDir>/internal-token
 *     mode 0600. MCP children read it and present in Authorization header.
 *   - Constant-time compare via crypto.timingSafeEqual
 *
 * Token rotation: a fresh token is generated on every daemon start. If
 * a stale MCP child has an old token, it gets 401 — handled by the
 * client by re-reading the token file. (Daemon overwrites in place.)
 *
 * This file owns the server lifecycle and the auth/body/dispatch
 * middleware. Route handler implementations live in ./routes.ts; deps
 * + interface types live in ./types.ts. The split is purely organisational
 * — no behaviour change vs the pre-split monolithic internal-api.ts.
 */
import { makeRouteUsage } from '../../lib/route-usage'
import { writeFileAtomic } from '../../lib/json-file'
import { createServer, type Server, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { randomBytes } from 'node:crypto'
import { makeTokenRegistry, type TokenInfo, type TokenOrigin } from './token-registry'
import { minTierFor, moduleFor, PANEL_V1_ROUTES, tierMeets } from './route-tiers'
import { MODULE_UNAVAILABLE_CODE } from '@wechat-cc/protocol/routes'
import type { UserTier } from '../../domain/user-tier'
import type { AddressInfo } from 'node:net'
import {
  errMsg,
  LATE_KEYS,
  PANEL_CAUSE_HEADER,
  type InternalApi,
  type InternalApiDeps,
  type RouteTable,
} from './types'
import { makeMaybePrefix, makeRoutes } from './routes'
import { UNDER_TEST_RUNNER } from '../../lib/config'
import { RESPONSE_SCHEMAS } from '@wechat-cc/protocol/desktop-api'

/** 回包对不上响应契约 ⇒ 抛(只在测试里调)。没有契约的路由不核。 */
export function assertResponseContract(routeKey: string, body: unknown): void {
  const schema = RESPONSE_SCHEMAS[routeKey]
  if (!schema) return
  const r = schema.safeParse(body)
  if (!r.success) throw new Error(`response_contract ${routeKey}: ${JSON.stringify(r.error.issues).slice(0, 600)}`)
}
import { computePresence } from './routes-presence'
import { REQUEST_SCHEMAS } from './schema'
import { DESKTOP_ROUTE_ALIASES } from './legacy-desktop-routes'
import { ALL_CHATS, SEND_SCOPED_ROUTES, sendScopeDecision, sharedTokenTurn } from './send-scope'

/** 一件事上的动作(P3e,`/v1/matter/<动词>`):正文上限同它们的 `/v1/workbench/*` 双胞胎(128 KiB)。 */
const MATTER_ACTION_PATHS: ReadonlySet<string> = new Set(DESKTOP_ROUTE_ALIASES.map(r => r.to.slice(r.to.indexOf(' ') + 1)))

// 4,000 escaped supplementary code points (12 bytes each), 128 escaped
// clientId code units (6 bytes each), plus JSON keys, punctuation and spacing.
const NOTEBOOK_BODY_MAX_BYTES = 48 * 1024
/**
 * 声明长度超限、但不超过这么多的正文:先读完(丢掉)再回 413 并断开。
 * 还有没读的字节就断开,Windows 会回 RST,客户端看到「socket closed unexpectedly」
 * 而不是 413(合并队列 46239220627)。更大的照旧立刻拒,不替它收几十 MB。
 */
const REJECTED_BODY_DRAIN_MAX_BYTES = 1024 * 1024
/** 读那段被拒正文最多等这么久;客户端发到一半停了就不等了。 */
const REJECTED_BODY_DRAIN_MS = 5_000

export type {
  InternalApi,
  InternalApiDeps,
  InternalApiDelegateDep,
  InternalApiIlinkDep,
  InternalApiPrefixDeps,
  LateDeps,
  LateKey,
} from './types'

/**
 * 两个监听各认哪几种令牌(P3b「两个监听,只管谁能进门」):127.0.0.1 的内部 API 只认桌面 / 本机凭据,
 * 手机设置面板只认手机的。内部 API 不上局域网,面板不认桌面凭据 —— 和抽出共用分发之前一样。
 */
export type DispatchEntry = 'local' | 'panel'
const ENTRY_ORIGINS: Readonly<Record<DispatchEntry, ReadonlySet<TokenOrigin>>> = {
  local: new Set<TokenOrigin>(['file', 'session', 'operator']),
  panel: new Set<TokenOrigin>(['device', 'link']),
}
export function entryAccepts(entry: DispatchEntry, origin: TokenOrigin): boolean {
  return ENTRY_ORIGINS[entry].has(origin)
}

/** 面板令牌在查询串里(`?d=` 设备、`?t=` 链接),隧道再加 `_via=tunnel`:交给 `/v1` 处理器之前剥掉。 */
const PANEL_QUERY_KEYS = ['d', 't', '_via'] as const

/** dispatch 的结果:回包 + 传输层要做的两件事(413 后关连接、回包写出去以后调的回调)。 */
type DispatchResult = { headers?: Record<string,string>; status: number; body: unknown; cause?: string; closeConnection?: true; onSent?: Array<() => void> }

/** 面板那一口能走哪些 `/v1` 路由:默认从路由表推(`PANEL_V1_ROUTES`,带 `phone` 块的 `/v1` 行)。 */
export interface InternalApiOptions {
  /** 测试用:替换「路由表里带 phone 块的 /v1 行」这份名单(P3b 时表里还没有这样的行,正向路径只能这样测)。 */
  panelRoutes?: { device: ReadonlySet<string>; link: ReadonlySet<string> }
  /**
   * 测试用:false ⇒ 2xx 回包不对着响应契约核。只给 `/m/api` 金样(P3a)用 —— 那份金样钉的是面板这一层,底下的服务给的是
   * 照剧本回话的假实现(形状故意只有几个字段),核契约会把它们一律变成 500。别的测试别关。
   */
  responseContracts?: false
}

/** Fetch 的 Request 读 JSON 正文,带和 node 那边一样的上限语义(超了抛 request_body_too_large)。 */
async function readFetchJsonBody(req: Request, maxBytes?: number): Promise<unknown> {
  if (maxBytes !== undefined && Number(req.headers.get('content-length')) > maxBytes) throw Error('request_body_too_large')
  if (!req.body) return null
  const reader = req.body.getReader()
  const chunks: Uint8Array[] = []
  let bytes = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    bytes += value.byteLength
    if (maxBytes !== undefined && bytes > maxBytes) { try { await reader.cancel() } catch { /* 已经断了 */ } throw Error('request_body_too_large') }
    chunks.push(value)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  return text ? JSON.parse(text) : null
}

const TOKEN_FILE = 'internal-token'
// Separate admin-tier credential (option B security fix) — see the
// "OPERATOR token" note in token-registry.ts's module doc comment. Kept in
// its own file (not appended to / merged with TOKEN_FILE) so a process that
// only needs the daemon-wide trusted token never has admin sitting next to
// it on disk.
const OPERATOR_TOKEN_FILE = 'internal-operator-token'

export function createInternalApi(deps: InternalApiDeps, options: InternalApiOptions = {}): InternalApi {
  const panelRoutes = options.panelRoutes ?? PANEL_V1_ROUTES
  /** 面板那一口:设备令牌要这一行有 phone 块;链接令牌还要 link 是 read / write。别的 origin 一律不。 */
  const panelAllows = (origin: TokenOrigin, routeKey: string): boolean =>
    origin === 'device' ? panelRoutes.device.has(routeKey) : origin === 'link' ? panelRoutes.link.has(routeKey) : false
  const noteRouteUsage = makeRouteUsage(deps.stateDir)
  const tokenPath = join(deps.stateDir, TOKEN_FILE)
  const operatorTokenPath = join(deps.stateDir, OPERATOR_TOKEN_FILE)
  const registry = deps.tokenRegistry ?? makeTokenRegistry()
  let server: Server | null = null
  let boundPort: number | null = null
  let token: Buffer | null = null
  // Late binding for conversation controller — wired after buildBootstrap() returns.
  // Routes access deps.conversation at request time; we update the same deps object.
  // (deps is passed by reference to makeRoutes which closes over it, so mutations
  // are visible at request time without any additional indirection.)

  // Bug fix (fix round 1, alongside the routeAllow/TTL security fixes):
  // routes-federation.ts calls `deps.mintSessionToken(...)` directly, but
  // nothing ever assigned that field on the deps object — only test doubles
  // stubbed it, so the real wired route would have thrown `deps.
  // mintSessionToken is not a function` on first use. registry only exists
  // inside this closure, so createInternalApi is the one place that CAN
  // wire it: mutate deps right here (same pattern as the setKnowledge/
  // setPairing/... late-binders below, which also mutate this same `deps`
  // object that `makeRoutes` closed over), before ROUTES is built and long
  // before the HTTP listener can accept a first request.
  function mintSessionToken(tier: UserTier, sessionKey: string, opts?: import('./token-registry').MintTokenOpts): string {
    return registry.mint(tier, sessionKey, opts)
  }
  deps.mintSessionToken = mintSessionToken

  // Resolve the presented bearer to its { tier, origin } via the registry, or
  // null when unknown. Replaces the old single-token authOk so the route layer
  // can enforce the caller's tier (see token-registry.ts / route-tiers.ts).
  function authResolve(req: IncomingMessage): TokenInfo | null {
    const m = /^Bearer\s+([0-9a-f]+)$/i.exec(req.headers.authorization ?? '')
    if (!m) return null
    return registry.resolve(m[1]!.toLowerCase())
  }

  function send(res: ServerResponse, status: number, body: unknown, origin?: string): void {
    const payload = JSON.stringify(body)
    res.statusCode = status
    res.setHeader('content-type', 'application/json; charset=utf-8')
    res.setHeader('content-length', Buffer.byteLength(payload).toString())
    // CORS: echo the request Origin so the dashboard webview (Tauri's
    // `tauri://localhost` / `http://tauri.localhost`, or the dev shim's
    // `http://127.0.0.1:4174`) can read the response. The server only
    // listens on 127.0.0.1, so any caller already passed the trust
    // boundary — echoing is safe and avoids hard-coding origins per
    // platform / dev mode.
    if (origin) res.setHeader('Access-Control-Allow-Origin', origin)
    res.end(payload)
  }

  const maybePrefix = makeMaybePrefix(deps)
  /**
   * 功能模块自己挂上来的路由(架构终态 A3):路由表里标了 `module: X` 的那几条,由模块 X 在它的 init 里 `mount`。
   * 模块关着 / 坏了 ⇒ 下面的模块门回 module_off / module_degraded;开着但还没挂上(开机途中)⇒ module_starting。
   */
  const MOUNTED: RouteTable = {}
  const ROUTES = makeRoutes({
    deps,
    getDelegate: () => deps.delegate ?? null,
    maybePrefix,
    mounted: MOUNTED,
  })

  /** 把请求剩下的正文读完丢掉;读完、断了或超时都算完。 */
  function drainRequest(req: IncomingMessage, ms: number): Promise<void> {
    if (req.complete || req.readableEnded || req.destroyed) return Promise.resolve()
    return new Promise(resolve => {
      const done = () => { clearTimeout(timer); req.off('end', done); req.off('close', done); req.off('error', done); resolve() }
      const timer = setTimeout(done, ms)
      req.on('end', done); req.on('close', done); req.on('error', done)
      req.resume()
    })
  }

  async function readJsonBody(req: IncomingMessage,maxBytes?:number): Promise<unknown> {
    if(maxBytes!==undefined){
      const declared=Number(req.headers['content-length'])
      if(declared>maxBytes){
        if(declared<=REJECTED_BODY_DRAIN_MAX_BYTES)await drainRequest(req,REJECTED_BODY_DRAIN_MS)
        else req.resume()
        throw Error('request_body_too_large')
      }
      return new Promise((resolve,reject)=>{
        const chunks:Buffer[]= [];let bytes=0
        const cleanup=()=>{req.off('data',onData);req.off('end',onEnd);req.off('error',onError);req.off('aborted',onAborted)}
        const onError=(error:Error)=>{cleanup();reject(error)}
        const onAborted=()=>onError(Error('request_aborted'))
        const onData=(chunk:Buffer)=>{
          bytes+=chunk.length
          if(bytes>maxBytes){cleanup();chunks.length=0;req.resume();reject(Error('request_body_too_large'));return}
          chunks.push(chunk)
        }
        const onEnd=()=>{cleanup();try{const text=Buffer.concat(chunks).toString('utf8');resolve(text?JSON.parse(text):null)}catch(error){reject(error)}}
        req.on('data',onData);req.on('end',onEnd);req.on('error',onError);req.on('aborted',onAborted)
      })
    }
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c as string))
    const text = Buffer.concat(chunks).toString('utf8')
    if (!text) return null
    return JSON.parse(text)
  }

  /**
   * 一个分发(P3 设计稿「一个处理器、一个分发」,P3b):档位 → routeAllow → 模块门 → 请求 schema → chat 范围门 → 处理器 → 响应契约。
   * 两个监听都交给它,只是**谁能进门**各管各的(`entry`):
   *   - `local`:127.0.0.1 的内部 API,只认 file / session / operator(device / link 一律 401);
   *   - `panel`:手机设置面板(局域网 Bun.serve + 中继隧道),只认 device / link,并且路由表那一行得有 `phone` 块
   *     (link 令牌还得是 `link: read | write`)——没有 ⇒ 403 route_not_allowed,在查路由之前就挡,不让 404 / 503 变成探测口。
   * 传输层的事(读正文、断开信号、写回包、CORS)由调用方经 `io` 交进来,这里不碰 node:http / fetch。
   */
  async function dispatch(inp: {
    entry: DispatchEntry
    method: string
    url: URL
    rawUrl: string
    caller: TokenInfo
    /** 只在面板那一口有:帧预算与出生地(设计稿「按范围不按路径的差别」)。 */
    panel?: { frameBudget: number; client: 'app' | 'web' }
    headers?: Headers
    io: {
      readBody(maxBytes?: number): Promise<unknown>
      /** 处理器开跑前调一次:断开信号从这一刻起算(和抽出来之前一样的时刻)。 */
      signal(): AbortSignal
    }
  }): Promise<DispatchResult> {
    const { entry, method, url, rawUrl, caller } = inp
    const routeKey = `${method} ${url.pathname}`
    const isNotebook = url.pathname === '/v1/notebook' || url.pathname.startsWith('/v1/notebook/')
    const isTerminalSearch = url.pathname === '/v1/terminal/search'
    if (!entryAccepts(entry, caller.origin)) return { status: 401, body: { error: 'unauthorized' } }

    if (entry === 'panel') {
      // 面板那一口:令牌自己的 routeAllow(PHONE_ROUTES / LINK_ROUTES)精确命中 + 路由表那一行真有 phone 块。两道都过才往下。
      if (!caller.routeAllow?.has(routeKey) || !panelAllows(caller.origin, routeKey)) {
        deps.log?.('INTERNAL_API', `403 ${routeKey} caller=${caller.tier}/${caller.origin} route_not_allowed`, {
          event: 'route_not_allowed', path: routeKey, caller: caller.tier, origin: caller.origin, entry,
        })
        return { status: 403, body: { error: 'route_not_allowed' } }
      }
    }

    const route = ROUTES[routeKey] ?? MOUNTED[routeKey]

    if (!route && !moduleFor(routeKey)) {
      return { status: 404, body: { error: 'not_found', method, url: isTerminalSearch ? url.pathname : rawUrl } }
    }

    // Tier gate: the caller's tier (from its token) must meet the route's
    // declared minimum. Unlisted routes default to admin (fail-closed).
    const need = minTierFor(routeKey)
    if (!tierMeets(caller.tier, need)) {
      deps.log?.('INTERNAL_API', `403 ${routeKey} caller=${caller.tier} need=${need}`, {
        event: 'tier_denied', path: routeKey, caller: caller.tier, required: need,
      })
      return { status: 403, body: { error: 'forbidden', required: need } }
    }

    // Route-allow gate: some tokens (currently the operator token — see
    // token-registry.ts's "ROUTE-SCOPING" doc note) are restricted to a
    // fixed set of routes regardless of their tier, so an admin-tier grant
    // that leaks doesn't hand out the whole admin surface. Checked after
    // the tier gate so a route-scoped token still needs the right tier too.
    if (caller.routeAllow && !caller.routeAllow.has(routeKey)) {
      deps.log?.('INTERNAL_API', `403 ${routeKey} caller=${caller.tier}/${caller.origin} route_not_allowed`, {
        event: 'route_not_allowed', path: routeKey, caller: caller.tier, origin: caller.origin,
      })
      return { status: 403, body: { error: 'route_not_allowed' } }
    }

    // Module gate(第三批 3b,设计稿 2026-10-22-daemon-module-design):表里标了 module 的路由,那个模块此刻
    // 不是 ok ⇒ 统一 503,处理器里不用再写分支。放在鉴权两道门**之后**:没权限的照旧 401 / 403,
    // 不让「模块关着」变成探测装了什么功能的口子。主人关的 ⇒ module_off;开着却没起来 ⇒ module_degraded
    // 带原因 —— 别把坏了说成关了。subsystems 里找不到这个模块(测试 / 还没登记)⇒ 放给处理器,它自己的兜底照旧。
    const mod = moduleFor(routeKey)
    const legacy = mod ? MODULE_UNAVAILABLE_CODE[mod] : undefined
    const proxyHandlesOperator = entry === 'local' && caller.origin === 'operator' && !!deps.handProxy?.isHomeOnly(routeKey)
    if (mod && !proxyHandlesOperator) {
      const st = deps.subsystems?.().find(s => s.name === mod)
      if (st && st.state !== 'ok') {
        const code = st.state === 'off' ? 'module_off' : 'module_degraded'
        deps.log?.('INTERNAL_API', `503 ${routeKey} ${code} module=${mod}`, { event: code, path: routeKey, module: mod })
        if (legacy) return { status: 503, body: { error: legacy } }
        return { status: 503, body: { error: code, module: mod, ...(st.state !== 'off' && st.error ? { detail: st.error } : {}) } }
      }
    }

    // 表里有、模块也没说关着 / 坏了,只是处理器还没挂上来:开机途中(模块还没 init 到)。
    if (!route && !proxyHandlesOperator) return { status: 503, body: legacy ? { error: legacy } : { error: 'module_starting', module: mod } }

    let body: unknown = null
    if (method === 'POST') {
      try {
        body = await inp.io.readBody(isNotebook ? NOTEBOOK_BODY_MAX_BYTES
          : url.pathname === '/v1/workbench/attachment' ? 12 * 1024 * 1024
          : url.pathname.startsWith('/v1/workbench/') || MATTER_ACTION_PATHS.has(url.pathname) ? 128 * 1024
          : undefined)
      } catch (err) {
        if(err instanceof Error&&err.message==='request_body_too_large') return { status: 413, body: { error: 'request_body_too_large' }, closeConnection: true }
        return { status: 400, body: { error: 'malformed_json', ...(isNotebook || isTerminalSearch || url.pathname === '/v1/cli/permission' ? {} : { detail: errMsg(err) }) } }
      }
    }

    // Relay routes validate with their authenticated approval context to explain failures truthfully.
    const reqSchema = routeKey==='POST /v1/matter/plan'||routeKey==='POST /v1/matter/relay'?undefined:REQUEST_SCHEMAS[routeKey]
    if (reqSchema) {
      const input = method === 'POST'
        ? body
        : Object.fromEntries(url.searchParams.entries())
      const parsed = reqSchema.safeParse(input)
      if (!parsed.success) {
        if (isNotebook) return { status: 400, body: { error: 'notebook_invalid' } }
        // 只写哪个字段、哪种不合格,不写值:日志里那行看得出原因,又不带内容。
        const which = parsed.error.issues.slice(0, 5).map(i => `${i.path.map(k => /^\w{1,40}$/.test(String(k)) ? String(k) : '…').join('.') || '(body)'} ${i.code}`).join(', ')
        deps.log?.('INTERNAL_API', `400 ${routeKey} schema mismatch: ${which}`, {
          path: routeKey,
          issues: parsed.error.issues,
        })
        return { status: 400, body: { error: 'invalid_request', detail: parsed.error.flatten() } }
      }
      if (method === 'POST') body = parsed.data
      // GET: handler still reads from url.searchParams (legacy contract);
      // schema validation just gatekeeps.
    }

    // Derive the caller's chatId from a session token's sessionKey
    // (`provider/alias/chatId`) — chatId is everything after the SECOND
    // `/` so a chatId that itself contains `/` survives intact. File-origin
    // tokens (the daemon-wide operator token) never carry a sessionKey, so
    // chatId stays undefined for them — routes that scope by chatId (e.g.
    // memory/*) treat undefined + origin!=='session' as "unrestricted".
    const callerChatId = caller.origin === 'session' && caller.sessionKey
      ? caller.sessionKey.split('/').slice(2).join('/')
      : undefined
    // 共享令牌按本轮绑定(回复交付第 2 步):`agy-static` 的「自己的 chat」就是此刻正在跑的那一轮 agy 的
    // 聊天 —— 附件路由与发送类的 chat 范围门用它。其它路由(记忆 / 提醒……)照旧只看令牌里读出来的
    // chatId(agy-static 没有)。
    const sharedTurn = sharedTokenTurn(caller, {
      turnChatFor: deps.replyDelivery ? (p) => deps.replyDelivery!.turnChatFor(p) : undefined,
    })
    const turnChatId = sharedTurn?.kind === 'bound' ? sharedTurn.chatId : undefined
    // Pairing registers the stable device ID as `device:<id>` on the authenticated token.
    const deviceId = isNotebook && caller.origin === 'device' && caller.sessionKey?.startsWith('device:')
      ? caller.sessionKey.slice('device:'.length)
      : undefined
    const callerInfo = {
      tier: caller.tier, origin: caller.origin, chatId: callerChatId, ...(caller.sessionKey && (caller.origin === 'session' || caller.sessionKey === 'hand') ? { sessionKey: caller.sessionKey } : {}), // 'hand' = 主人的另一台电脑(settings-panel 的 HAND_CALLER):处理器要认得出它
      ...(deviceId ? { deviceId } : {}),
      ...(routeKey === 'POST /v1/matter/plan' && caller.recordMatterPlan ? { recordMatterPlan: caller.recordMatterPlan } : {}),
      ...(sharedTurn ? { sharedTurn: sharedTurn.kind, ...(turnChatId ? { turnChatId } : {}) } : {}),
      // 面板那一口才有(127.0.0.1 进来的不带,和抽出来之前一字不差):帧预算 ⇒ 要裁的处理器按它裁;出生地 ⇒ app / web。
      ...(inp.panel ? { frameBudget: inp.panel.frameBudget, client: inp.panel.client } : {}),
    }

    // Chat-scope gate for the send family (send-scope.ts): a session of ANY
    // tier may only send to / edit in its OWN chat (tightened 2026-10-04 for
    // admin too); the one cross-chat path is the admin-only `message` route,
    // allowed and logged (chat_scope_admin_cross); broadcast: admin sessions only. Runs after schema validation and BEFORE the handler,
    // so a denied request never reaches the App reply sink, the outbound
    // tap, or ilink. File / operator tokens are not affected.
    const sendTarget = SEND_SCOPED_ROUTES[routeKey]
    if (sendTarget) {
      const target = sendTarget(body)
      const decision = sendScopeDecision(target, sharedTurn
        ? { tier: caller.tier, origin: caller.origin, chatId: turnChatId, sessionKey: caller.sessionKey }
        : { ...callerInfo, sessionKey: caller.sessionKey }, routeKey)
      const targetLabel = target === ALL_CHATS ? '*' : target
      if (decision.kind === 'deny') {
        const own = sharedTurn ? (turnChatId ?? `-(agy-static turn=${sharedTurn.kind})`) : (callerChatId ?? '-')
        deps.log?.('INTERNAL_API', `403 ${routeKey} caller=${caller.tier}/${caller.origin} chat_scope own=${own} target=${targetLabel}`, {
          event: 'chat_scope_denied', path: routeKey, caller: caller.tier, origin: caller.origin,
          callerChat: (sharedTurn ? turnChatId : callerChatId) ?? null, target: targetLabel,
          ...(sharedTurn ? { sharedTurn: sharedTurn.kind } : {}),
        })
        return { status: 403, body: { error: 'chat_scope', message: decision.message } }
      }
      if (decision.kind === 'admin_cross') {
        // `message` 跨 chat(send-scope.ts):放行,记一笔审计 —— 主人「帮我告诉某人」的用量。
        deps.log?.('INTERNAL_API', `${routeKey} admin cross-chat own=${callerChatId ?? '-'} target=${targetLabel}`, {
          event: 'chat_scope_admin_cross', path: routeKey, callerChat: callerChatId ?? null, target: targetLabel,
        })
      }
    }

    // busy-registry hold (spec 2026-08-11 §2) — non-GET authenticated
    // request awaits the handler with a token held, released right after.
    // Same "worst case" motivation as markInboundActivity above: without
    // this, a slow handler is invisible to the idle self-restart check
    // between activity ticks. holdBusy itself must never break the request.
    const releaseBusy = method !== 'GET'
      ? (() => { try { return deps.holdBusy?.(`api:${routeKey}`) } catch { return undefined } })()
      : undefined
    try {
      // 调用方断开(MCP 子进程死了 / hook 放弃等待)⇒ signal 中止。
      // 终端长轮询和权限登记用它取消已经没有调用方的等待。
      // onSent:回包真写出去了才调 —— terminal_say 据此才算「回话被领走」;没写出去就留给它自己的兜底(告诉主人),评审 #662 二轮 #1。
      // 怎么判「断开」「写出去了」是传输层的事(见下面 handleRequest / panelDispatch)。
      const signal = inp.io.signal()
      const callLocal = async (overrideHeaders?: Headers) => {
        if (!route) return { status: 503, body: legacy ? { error: legacy } : { error: 'module_starting', module: mod } }
        const onSent: Array<() => void> = []
        const out = await route(url.searchParams, body, callerInfo, { headers: overrideHeaders ?? inp.headers, signal, onSent: (cb) => { onSent.push(cb) } })
        return { status: out.status, body: out.body, headers: out.headers, onSent, ...(typeof out.cause === 'string' ? { cause: out.cause } : {}) }
      }
      if (entry === 'local' && caller.origin === 'operator' && deps.handProxy) {
        const proxied = await deps.handProxy.handle({ method, url, body, headers: inp.headers, signal, callLocal })
        if (proxied !== null) {
          if (UNDER_TEST_RUNNER && options.responseContracts !== false && proxied.status >= 200 && proxied.status < 300) assertResponseContract(routeKey, proxied.body)
          return proxied
        }
      }
      const localResult = await callLocal()
      if (UNDER_TEST_RUNNER && options.responseContracts !== false && localResult.status >= 200 && localResult.status < 300) assertResponseContract(routeKey, localResult.body)
      return localResult
    } catch (err) {
      // 配置文件读不出来 / 刚被别处改过 ⇒ lib/json-file 拒写(3e,2026-10-22)。任何路由碰上都回一个看得懂的码,
      // 不是 500,daemon 也不退。
      if (isNotebook || isTerminalSearch) return { status: 500, body: { error: 'internal' } }
      const code = (err as { code?: unknown })?.code
      if (code === 'config_unreadable' || code === 'config_busy') {
        deps.log?.('INTERNAL_API', `409 ${method} ${rawUrl}: ${errMsg(err)}`, { event: 'config_write_refused', method, url: rawUrl, error: errMsg(err) })
        return { status: 409, body: { error: code, detail: errMsg(err) } }
      }
      deps.log?.('INTERNAL_API', `500 ${method} ${rawUrl}: ${errMsg(err)}`, {
        event: 'route_threw',
        method,
        url: rawUrl,
        error: errMsg(err),
      })
      return { status: 500, body: { error: 'internal', detail: errMsg(err) } }
    } finally {
      try { releaseBusy?.() } catch { /* release 幂等且不抛,防御性 */ }
    }
  }

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const origin = (req.headers.origin && typeof req.headers.origin === 'string') ? req.headers.origin : undefined

    // CORS preflight — browsers strip auth + custom headers off OPTIONS,
    // so it MUST NOT go through authOk. Replying 204 with the standard
    // Access-Control-* headers lets the actual GET/POST proceed with the
    // Authorization header attached. Without this, the dashboard's A2A
    // tab and any other webview fetch silently fails: preflight 401 →
    // browser blocks the real request, no error visible to the user
    // beyond a stale "loading…" or a "未启动?" banner.
    if (req.method === 'OPTIONS') {
      res.statusCode = 204
      if (origin) res.setHeader('Access-Control-Allow-Origin', origin)
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
      res.setHeader('Access-Control-Allow-Headers', 'authorization, content-type')
      res.setHeader('Access-Control-Max-Age', '600')  // cache preflight 10 min
      res.end()
      return
    }

    const caller = authResolve(req)
    // 127.0.0.1 这一口只认 file / session / operator:手机的 device / link 令牌在这里和不认识的令牌一样 401
    // (P3b:它们的 routeAllow 以后会带 /v1 键,只能经面板那一口进,内部 API 不替手机开第二个门)。
    if (!caller || !entryAccepts('local', caller.origin)) {
      const path = (req.url ?? '/').split('?')[0]
      const safeUrl = URL.parse(path ?? '/', 'http://internal')?.pathname === '/v1/terminal/search' ? '/v1/terminal/search' : req.url
      deps.log?.('INTERNAL_API', `401 ${req.method} ${safeUrl}`, {
        event: 'auth_rejected',
        method: req.method,
        url: safeUrl,
      })
      return send(res, 401, { error: 'unauthorized' }, origin)
    }

    const method = req.method ?? 'GET'

    // self-restart activity (spec 2026-08-03-daemon-self-restart-on-stale-code)
    // — an authenticated non-GET is the owner DOING something in the app, and
    // most of those never touch mw-messages OR SessionManager, so neither of
    // the idle signals would see them. The worst case is not a race but a
    // deterministic one: POST /v1/customer-review kicks off minutes of
    // sequential LLM calls in its own fire-and-forget Set, so a review longer
    // than IDLE_QUIET_MS would ALWAYS look idle, and restarting mid-review
    // makes the next boot reclaim it as `failed` — the owner sees "分析失败"
    // with no reason and the spent tokens gone. Marking here covers that plus
    // plugin install/upgrade, import-local, a2a install, memory write,
    // voice config — the whole class, at the one place they all pass through.
    //
    // GET is deliberately excluded: the desktop dashboard polls GETs every 5s
    // forever, so marking those would pin quietFor() below the threshold for
    // as long as the app is open and disable self-restart entirely.
    if (method !== 'GET') {
      try { deps.markInboundActivity?.() } catch { /* 绝不能因为记一笔就打断请求 */ }
    }

    const rawUrl = req.url ?? '/'
    const url = new URL(rawUrl, 'http://internal')
    if (caller.origin === 'operator' || DESKTOP_ROUTE_ALIASES.some(r => r.from === `${method} ${url.pathname}`)) noteRouteUsage('desktop', typeof req.headers['x-cc-desktop-version'] === 'string' ? req.headers['x-cc-desktop-version'] : undefined, `${method} ${url.pathname}`)
    // 断开信号:处理器开跑那一刻登记(dispatch 调 io.signal())。
    // Bun 的 node:http 客户端断开时不发 res 'close'(10-24 实测),只发 req 'aborted' 与 socket 'close';node 三个都发。
    const ac = new AbortController()
    const sock = req.socket
    const gone = () => { if (!res.writableFinished) ac.abort() }
    let attached = false
    try {
      const out = await dispatch({
        entry: 'local', method, url, rawUrl, caller,
        headers: new Headers(typeof req.headers['if-none-match'] === 'string' ? {'if-none-match':req.headers['if-none-match']} : {}),
        io: {
          readBody: (maxBytes) => readJsonBody(req, maxBytes),
          signal: () => {
            attached = true
            req.on('aborted', gone)
            res.on('close', gone)
            sock?.on('close', gone)
            // 登记前就已经断了(比如在读 body / 校验那段时间里断的)⇒ 那些事件不会再来,直接算断开(评审 #662 二轮 #2)
            // 正常读完 POST 也会自动销毁请求流，完整的请求体仍可在同一连接上回包。
            if (sock?.destroyed || (req.destroyed && !req.complete)) gone()
            return ac.signal
          },
        },
      })
      if (out.closeConnection) {
        // A rejected stream may still contain unread chunks. Do not reuse its
        // connection for a following request before the parser finishes it.
        // Bun's node:http compatibility layer needs the explicit end as well
        // as the header; end after finish so the 413 response is flushed first.
        const socket=req.socket
        res.once('finish',()=>{if(!socket.destroyed)socket.end()})
        res.setHeader('connection','close')
      }
      // onSent:回包真写出去了('finish';socket 已断时不发,Bun 与 node 都是,10-24 实测)才调。
      const onSent = out.onSent ?? []
      if (onSent.length && !ac.signal.aborted) res.once('finish', () => { for (const cb of onSent) { try { cb() } catch { /* 回调出错不影响已回的包 */ } } })
      for (const [key,value] of Object.entries(out.headers ?? {})) res.setHeader(key,value)
      send(res, out.status, out.body, origin)
    } finally {
      // keep-alive 的同一条连接上会来很多请求:这一个请求一结束(回完 / 断开 / 抛错)就摘掉,不在 socket 上越挂越多
      if (attached) sock?.off('close', gone)
    }
  }

  /**
   * 面板那一口(P3b):手机设置面板收到 `/v1/*` 时交到这里 —— 令牌面板已经认过(device / link),这里照 `dispatch` 的
   * `panel` 入口再判一遍。回包就是 `/v1` 的回包(不套 `{ ok }`、不换 phone 那一列错误码 —— 那些只活在别名里,P3c 起)。
   * 响应头:content-type + `cache-control: no-store`(手机这条线上的数据不进浏览器缓存);不回 CORS(面板在局域网上,不替任意网页开读权限)。
   * 查询串里的 `d` / `t`(令牌)与 `_via`(隧道标记)先剥掉:处理器读 searchParams、GET 的 schema 也按它校验。
   * onSent 在这一口不调:Response 交给 Bun.serve / 隧道以后写没写出去这里看不到,当没写出去(长轮询那条本来也不给手机)。
   */
  async function panelDispatch(req: Request, caller: TokenInfo, opts: { frameBudget: number; client: 'app' | 'web'; cause?: true }): Promise<Response> {
    const url = new URL(req.url)
    for (const k of PANEL_QUERY_KEYS) url.searchParams.delete(k)
    const rawUrl = `${url.pathname}${url.search}`
    const ac = new AbortController()
    if (req.signal.aborted) ac.abort()
    else req.signal.addEventListener('abort', () => ac.abort(), { once: true })
    const out = await dispatch({
      headers: req.headers, entry: 'panel', method: req.method, url, rawUrl, caller, panel: { frameBudget: opts.frameBudget, client: opts.client },
      io: { readBody: (maxBytes) => readFetchJsonBody(req, maxBytes), signal: () => ac.signal },
    })
    return new Response(out.status === 304 ? null : JSON.stringify(out.body), {
      status: out.status,
      headers: {
        'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store',
        ...out.headers,
        // 只给面板进程里的旧路由别名(opts.cause);它读完就丢,不写回手机
        ...(opts.cause && out.cause ? { [PANEL_CAUSE_HEADER]: out.cause } : {}),
      },
    })
  }

  return {
    async start() {
      if (server) throw new Error('internal-api already started')

      mkdirSync(dirname(tokenPath), { recursive: true, mode: 0o700 })
      const tokenHex = randomBytes(32).toString('hex')
      token = Buffer.from(tokenHex, 'hex')
      // Register the daemon-wide file token as `trusted` — it's shell-readable,
      // so it can't grant more than the least-trusted process that reads it.
      registry.registerFileToken(tokenHex)
      // Write atomically — token consumers may already be reading on rotate(lib/json-file:独立 tmp + fsync + rename,
      // Windows 上 rename 被占用会短重试)。
      writeFileAtomic(tokenPath, tokenHex + '\n', { mode: 0o600 })

      // Separate admin-tier operator token (option B) — a distinct random
      // secret, registered `admin`, written to its own 0600 file. See
      // token-registry.ts's module doc comment for the rationale: this is
      // the one deliberate exception to "admin never from a file", scoped
      // to a credential only the local machine owner can read. Same
      // generate → registerOperatorToken → atomic write pattern as the
      // trusted file token above.
      const opTokenHex = randomBytes(32).toString('hex')
      registry.registerOperatorToken(opTokenHex)
      writeFileAtomic(operatorTokenPath, opTokenHex + '\n', { mode: 0o600 })

      server = createServer(handleRequest)
      // Catch listener errors so we surface bind failures to start()'s caller.
      const listenError = new Promise<never>((_, reject) => {
        server!.once('error', reject)
      })
      const listen = new Promise<void>(resolve => {
        server!.listen({ host: '127.0.0.1', port: 0 }, () => resolve())
      })
      await Promise.race([listen, listenError])

      const addr = server.address() as AddressInfo | null
      if (!addr || typeof addr === 'string') {
        throw new Error('internal-api failed to bind: no address info')
      }
      boundPort = addr.port
      deps.log?.('INTERNAL_API', `listening on 127.0.0.1:${boundPort}`)

      return { port: boundPort, tokenFilePath: tokenPath, operatorTokenFilePath: operatorTokenPath }
    },

    async stop(opts) {
      if (!server) return
      await new Promise<void>((resolve, reject) => {
        server!.close((err) => err ? reject(err) : resolve())
      })
      server = null
      boundPort = null
      token = null
      if (opts?.unlinkToken) {
        const { unlinkSync, existsSync } = await import('node:fs')
        if (existsSync(tokenPath)) unlinkSync(tokenPath)
        if (existsSync(operatorTokenPath)) unlinkSync(operatorTokenPath)
      }
      deps.log?.('INTERNAL_API', 'stopped')
    },

    port() {
      if (boundPort === null) throw new Error('internal-api not started yet')
      return boundPort
    },

    tokenFilePath() {
      return tokenPath
    },

    mount(module, table) {
      for (const [key, handler] of Object.entries(table)) {
        if (moduleFor(key) !== module) throw new Error(`internal-api: ${module} mounted '${key}' but the route table does not mark it module: '${module}'`)
        if (ROUTES[key] || MOUNTED[key]) throw new Error(`internal-api: '${key}' is already registered`)
        MOUNTED[key] = handler
      }
    },

    provide(patch) {
      for (const k of LATE_KEYS) {
        const v = patch[k]
        if (v !== undefined) (deps as unknown as Record<string, unknown>)[k] = v
      }
    },

    getPresence() {
      return computePresence(deps)
    },
    mintSessionToken,
    invalidateSession(sessionKey: string) {
      registry.invalidateSession(sessionKey)
    },
    panelDispatch,
    // 手机设置面板的窄接口(梳理第 6 步):同一个注册表,只给 device / link 的登记、查、撤、列。
    panelTokens: {
      register: (tokenHex, info) => registry.register(tokenHex, info),
      resolve: (tokenHex) => registry.resolve(tokenHex),
      invalidateSession: (sessionKey) => registry.invalidateSession(sessionKey),
      listSessions: (origin) => registry.listSessions(origin),
    },
  }
}
