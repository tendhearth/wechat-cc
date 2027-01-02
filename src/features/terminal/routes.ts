import {participationRoutes,type ParticipationRoutesDeps} from './participation-routes'
/**
 * 终端会话的路由(spec 2026-09-09-cli-hook-push-design §6.1;架构终态 A5 从 internal-api/routes-cli-events.ts 搬来):
 * hooks 报进来的事件、权限中继、登记处列表、CC 代主人说一句、接上 / 撤掉 hooks、「今天」一眼看完。
 * 由 terminal 模块自己挂(internalApi.mount;路由表标了 module: 'terminal')—— 模块还没挂上 / 不是 ok 时,
 * 模块门统一回 module_starting / module_degraded,处理器里不再写「没接线」的分支。
 *
 * 只做转交:压 / 撤 / 措辞全在 core/cli-events.ts 的 hub 里。body 已由 internal-api 按 schema.ts 的
 * CliEventRequest 校验过。
 *
 * 分级 trusted:`wechat-cc hook` 子命令读的是 internal-api-info.json 指向的 FILE
 * token(= trusted),与 `wechat-cc agent` 同源;admin 会让每一条 hook 都 403。
 */
import { terminalOwnerHandlers } from './phone-routes'
import type { CliPhoneActions } from './phone-actions'
import type { RouteHandler, RouteTable } from '../../daemon/internal-api/types'
import type { CliEvent, CliEventAction } from '../../app/cli-events'
import type { CliPermissionRelay, CliPermissionRequest } from '../../app/cli-permission-relay'
import type { CliSessionListOptions, CliSessionView } from '../../ports/cli-session'
import type { OverseerToday } from '../../domain/overseer-today'
import { workbenchErrorHttp } from '@wechat-cc/protocol'
import { TERMINAL_SAY_POLL_CAP_MS, type TerminalSay } from './terminal-say'
import type { TerminalHooksService } from './hooks'
import type { makeTerminalFocus } from './focus'
import type { makeSessionPages } from './session-pages'
import type { ProjectMemoryRequest } from './project-memory'
import type { SessionTopic } from './session-topic'

/** 这几条路由要的(以前是 InternalApiDeps 的 cliEvents / cliPermissions / terminalSay / cliHooks / overseerToday)。 */
export interface TerminalRoutesDeps {
  participation?:ParticipationRoutesDeps
  terminalFocus?: ReturnType<typeof makeTerminalFocus>
  /** 这条会话的项目在本机开着哪些网页(session-pages.ts)。 */
  sessionPages?: ReturnType<typeof makeSessionPages>
  scanPresessions?: () => Promise<void>
  projectMemory(request: ProjectMemoryRequest): Promise<{ context: string; reason: string }>
  /** 终端 claude / codex 会话的 hook 事件入口 + 登记处(v76)。 */
  cliEvents: {
    ingest(ev: CliEvent): CliEventAction | Promise<CliEventAction>
    /** 终端会话登记处:GET /v1/cli/sessions。 */
    list(opts?: CliSessionListOptions): CliSessionView[]
    /**
     * GET /v1/cli/sessions?detail=1(CC 的 terminal_sessions,2026-10-24):每条补上开没开着窗口、此刻在做哪一步。
     * 要读记录尾巴,所以只在带 detail 时算;桌面「此刻」不带。缺席 ⇒ 不补。
     */
    detail?(sessionIds: string[]): Record<string, { live_window: boolean; now_step: string | null }>
  }
  /** 终端会话权限 → 微信 y/n(§6.3)。 */
  cliPermissions: Pick<CliPermissionRelay, 'open' | 'status' | 'wait' | 'expire'>
  /** CC 代主人对终端会话说一句、等它回话(terminal_say,2026-10-24);只给主人自己那条聊天的 admin 会话(isOwnerChat)。 */
  terminalSay: Pick<TerminalSay, 'say' | 'wait' | 'claim'> & { isOwnerChat(chatId: string): boolean }
  /** 接上 / 撤掉终端里的 Claude Code / Codex(2026-10-14)。只在主人点了确认时调,绝不自动装。 */
  cliHooks: Pick<TerminalHooksService, 'install' | 'uninstall'>
  /** 「今天」一眼看完(core/overseer-today.ts,2026-10-14):终端 + 一起做,过去 24 小时。只读,只在被问时算。 */
  overseerToday: () => OverseerToday
  /**
   * 手机令牌(设备 / 链接)读 GET /v1/cli/sessions 时回的那一份(P3c-2,phone-sessions.ts 的 phoneCliSessionRows):
   * 只给目录名、不给 cwd / origin_agent,最多 50 条,带拍板的码与此刻那一步。缺 ⇒ 手机令牌 503 cli_sessions_not_wired
   * (绝不退回桌面那一份)。
   */
  phoneSessions?: (sessionId?:string, frameBudget?:number, includeUnhooked?:boolean) => object[]
  ownerActions?: CliPhoneActions
  /** 屏幕顶上的小岛订的主题(session-topic.ts):登记处变了才回。缺 ⇒ 503。 */
  sessionTopic?: Pick<SessionTopic<object>, 'wait'>
  recap?: (id: string) => import('@wechat-cc/protocol').SessionRecapT | undefined
}

/** GET /v1/cli/sessions 默认给多少条。 */
export const CLI_SESSIONS_DEFAULT_LIMIT = 100

/** 一次 GET 最多等这么久再回;hook 那头自己循环。 */
export const CLI_PERMISSION_POLL_CAP_MS = 25_000

/** 小岛的一次长轮询最多挂这么久(桌面宿主代理 35 秒超时,桌面用 20 秒)。 */
export const TERMINAL_TOPIC_WAIT_CAP_MS = 25_000

/** 手机设置面板那一口的令牌(设备 / 链接)。 */
const fromPhone = (caller: Parameters<RouteHandler>[2]): boolean => caller?.origin === 'device' || caller?.origin === 'link'

export function terminalOwnerRoutes(actions?:CliPhoneActions, recap?: TerminalRoutesDeps['recap']):RouteTable {
  const shared:RouteTable={}
  for(const [key,handler] of Object.entries(terminalOwnerHandlers({cliActions:actions}))) {
    shared[key]=async(q,body,caller)=>{
      if(caller?.tier!=='admin'||!['operator','device'].includes(caller.origin))return {status:403,body:{error:'forbidden'}}
      const [method,path]=key.split(' '),url=new URL(path!,'http://127.0.0.1');url.search=String(q)
      const response=await handler(url,new Request(url,{method,...(method==='POST'?{headers:{'content-type':'application/json'},body:JSON.stringify(body)}:{})}),{operator:caller.origin === 'operator'})
      const result = await response.json() as Record<string, unknown>
      const id = q.get('session_id')
      if (key === 'GET /v1/cli/activity' && caller.origin === 'operator' && id && !q.has('before')) {
        const noTranscript = response.status === 409 && result.error === 'no_transcript'
        const note = response.ok || noTranscript ? recap?.(id) : undefined
        if (note && noTranscript) {
          // Hook-backed sessions can have a stored recap even when their transcript is unavailable.
          const paged = q.has('full') || q.has('limit') || q.has('before')
          return { status: 200, body: { ok: true, items: [], ...(paged ? { earlier: null } : {}), recap: note } }
        }
        if (note) result.recap = note
      }
      return { status: response.status, body: result }
    }
  }
  return shared
}

export function terminalRoutes(deps: TerminalRoutesDeps): RouteTable {
  const ownerSession = (caller: Parameters<RouteHandler>[2]): boolean =>
    caller?.origin === 'session' && caller.tier === 'admin' && !!caller.chatId && deps.terminalSay.isOwnerChat(caller.chatId)
  const sayError = (code: string) => { const h = workbenchErrorHttp(code, 'desktop'); return { status: h.status, body: { ok: false, error: h.error } } }
  return {
    ...terminalOwnerRoutes(deps.ownerActions, deps.recap),
    ...(deps.participation?participationRoutes(deps.participation):{}),
    'POST /v1/cli/project-memory': async (_q, body, caller) => {
      if (caller?.origin !== 'file') return { status: 403, body: { error: 'forbidden' } }
      return { status: 200, body: await deps.projectMemory(body as ProjectMemoryRequest) }
    },
    'POST /v1/cli/event': async (_q, body, caller) => {
      const action = await deps.cliEvents.ingest(body as CliEvent)
      return { status: 200, body: { ok: true, action } }
    },
    // 权限中继(§6.3):PermissionRequest hook 先 POST 登记(主人在场就直接回
    // owner_present,终端自己问),再 GET 轮询到 y/n 或过期。
    'POST /v1/cli/permission': async (_q, body, caller) => {
      const req = body as CliPermissionRequest
      const fromHook = caller?.origin === 'file'
      const opened = await (fromHook ? deps.cliPermissions.open(req, { ownerHook: true }) : deps.cliPermissions.open(req))
      return { status: 200, body: opened }
    },
    'GET /v1/cli/permission': async (q, _b, caller) => {
      const hash = q.get('hash') ?? ''
      if (q.get('abandon') === '1') {
        if (caller?.origin !== 'file') return { status: 403, body: { error: 'forbidden' } }
        deps.cliPermissions.expire(hash)
        return { status: 200, body: { hash, status: deps.cliPermissions.status(hash) } }
      }
      const waitRaw = Number(q.get('wait_ms') ?? '0')
      const waitMs = Math.max(0, Math.min(Number.isFinite(waitRaw) ? waitRaw : 0, CLI_PERMISSION_POLL_CAP_MS))
      const status = waitMs > 0 ? await deps.cliPermissions.wait(hash, waitMs) : deps.cliPermissions.status(hash)
      return { status: 200, body: { hash, status } }
    },
    // 终端会话登记处(v76):主人在 CC 外面开的 claude / codex 会话,等你批准的在前,其余按最近事件
    // 倒序;running / waiting 超过 30 分钟没事件读成 idle(stale=true)。admin 档,operator 凭据。
    // 手机令牌(P3c-2,原 /m/api/cli/sessions):回手机那一份(phone-sessions.ts),设备可显式请求 unhooked；手机列表不给已结束的和 detail。
    'POST /v1/cli/focus': async (_q, body, caller) => {
      if (caller?.origin !== 'operator' || caller.tier !== 'admin') return { status: 403, body: { error: 'forbidden' } }
      const sessionId = (body as { session_id: string }).session_id
      return { status: 200, body: await deps.terminalFocus?.focus(sessionId) ?? { ok: false, method: 'none', reason: 'no_location' } }
    },
    'GET /v1/cli/pages': async (q, _body, caller) => {
      if (caller?.origin !== 'operator' || caller.tier !== 'admin') return { status: 403, body: { error: 'forbidden' } }
      return { status: 200, body: await deps.sessionPages?.(q.get('session_id') ?? '') ?? { ok: true, here: false, pages: [] } }
    },
    'GET /v1/cli/sessions': async (q, _body, caller) => {
      const includeUnhooked = q.get('unhooked') === '1' && (caller?.origin === 'device' || caller?.origin === 'operator')
      if (fromPhone(caller)||(caller?.origin==='operator'&&q.get('owner')==='1')) {
        if (!deps.phoneSessions) return { status: 503, body: { error: 'cli_sessions_not_wired' } }
        try {
          const rows = deps.phoneSessions(q.get('session_id') ?? undefined, caller?.frameBudget, includeUnhooked)
          const sessions = caller?.origin === 'operator' ? rows.map(row => {
            const id = (row as { session_id?: string }).session_id
            return id ? { ...row, ...deps.terminalFocus?.metadata(id) } : row
          }) : rows
          return { status: 200, body: { ok: true, sessions } }
        }
        catch { return { status: 503, body: { error: 'unavailable' } } }
      }
      const limitRaw = Number(q.get('limit') ?? CLI_SESSIONS_DEFAULT_LIMIT)
      const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(Math.trunc(limitRaw), 500)) : CLI_SESSIONS_DEFAULT_LIMIT
      const rows = deps.cliEvents.list({ includeEnded: q.get('ended') === '1', ...(includeUnhooked ? { includeUnhooked } : {}), limit })
      const sessions = caller?.tier === 'admin' && deps.terminalFocus
        ? rows.map(row => ({ ...row, ...deps.terminalFocus?.metadata(row.session_id) })) : rows
      if (q.get('detail') !== '1' || !deps.cliEvents.detail) return { status: 200, body: { ok: true, sessions } }
      // detail=1(CC 的 terminal_sessions):补开没开着窗口、此刻在做哪一步。读不出来就不补,列表照回。
      let extra: Record<string, { live_window: boolean; now_step: string | null }> = {}
      try { extra = deps.cliEvents.detail(sessions.filter(s => !s.unhooked).map(s => s.session_id)) } catch { extra = {} }
      return { status: 200, body: { ok: true, sessions: sessions.map(s => extra[s.session_id] ? { ...s, ...extra[s.session_id] } : s) } }
    },
    // 小岛订的主题(设计稿 2026-12-14-island-design §4.2):行和上面桌面那一份一样(不含已结束 / 没接 hook 的,最多 30 条)。
    // since 不给 ⇒ 马上回;给了 ⇒ 登记处变了才回,最多挂 wait_ms。读不出来回 503,不拿旧的一份顶。
    'GET /v1/subscribe/terminal': async (q, _body, _caller, ctx) => {
      if (!deps.sessionTopic) return { status: 503, body: { error: 'unavailable' } }
      const sinceRaw = q.get('since')
      const since = sinceRaw === null || sinceRaw === '' ? null : Number(sinceRaw)
      if (since !== null && !Number.isFinite(since)) return { status: 400, body: { error: 'since must be a number' } }
      const waitRaw = Number(q.get('wait_ms') ?? '0')
      const waitMs = Math.max(0, Math.min(Number.isFinite(waitRaw) ? waitRaw : 0, TERMINAL_TOPIC_WAIT_CAP_MS))
      const { cursor, sessions } = await deps.sessionTopic.wait(since, waitMs, ctx?.signal)
      if (!sessions) return { status: 503, body: { error: 'unavailable' } }
      return { status: 200, body: { cursor, sessions } }
    },
    // CC 代主人对终端会话说一句(terminal_say,2026-10-24):送话走「@码」同一个 core,回一张票;GET 带票等回话。
    // 档位 admin(路由表),再加一道:只认主人自己那条聊天的会话令牌 —— admin 档的别的聊天、file / operator 令牌都不行。
    'POST /v1/cli/say': async (_q, body, caller) => {
      if (!ownerSession(caller)) return sayError('terminal_say_not_owner')
      const { code, text } = body as { code: string; text: string }
      const r = deps.terminalSay.say(code.toLowerCase(), text)
      if (!r.ok) return { status: sayError(r.error).status, body: r }
      return { status: 200, body: r }
    },
    'GET /v1/cli/say': async (q, _body, caller, ctx) => {
      if (!ownerSession(caller)) return sayError('terminal_say_not_owner')
      const waitRaw = Number(q.get('wait_ms') ?? '0')
      const waitMs = Math.max(0, Math.min(Number.isFinite(waitRaw) ? waitRaw : 0, TERMINAL_SAY_POLL_CAP_MS))
      // 请求断开(MCP 子进程死了)⇒ 立刻不算在等:这次轮询带不回去,Stop 要照常推、终局要告诉主人(评审 #662-2a)
      const ticket = q.get('ticket') ?? ''
      const v = await deps.terminalSay.wait(ticket, waitMs, ctx?.signal)
      if (!v) return sayError('terminal_say_ticket_unknown')
      // 终局只在回包真写出去之后才算被领走(写不出去 ⇒ terminal_say 自己兜底告诉主人,评审 #662 二轮 #1)
      if (v.final) ctx?.onSent(() => deps.terminalSay.claim(ticket))
      return { status: 200, body: { ok: true, ...v } }
    },
    // 接上 / 撤掉终端里的 Claude Code / Codex(2026-10-14)。主人在桌面上点了确认才会来;body 已按
    // CliHooksRequest 校验过。回每一家的结果 + 新的状态(桌面据此刷新「CC 现在怎么样」)。
    'POST /v1/cli/hooks/install': async (_q, body) => {
      const sources = (body as { sources?: Array<'claude' | 'codex' | 'cursor'> } | undefined)?.sources
      const result = deps.cliHooks.install(sources)
      if (result.ok) await deps.scanPresessions?.()
      return { status: 200, body: result }
    },
    'POST /v1/cli/hooks/uninstall': async (_q, body) => {
      const sources = (body as { sources?: Array<'claude' | 'codex' | 'cursor'> } | undefined)?.sources
      return { status: 200, body: deps.cliHooks.uninstall(sources) }
    },
    // 「今天」一眼看完(2026-10-14):终端 + 一起做,过去 24 小时;等你 / 做完 / 在跑 / 可能卡住。
    // 结构化数据,微信那段纯文本由调用方(CC 的 today_digest 工具)用 formatOverseerToday 排。admin 档。
    // 手机令牌(P3c-2,原 /m/api/today)读同一份:里面只有目录名、没有完整路径,手机口径原样给(并之前手机那条也是原样)。
    'GET /v1/overseer/today': async () => {
      try { return { status: 200, body: { ok: true, today: deps.overseerToday() } } }
      catch { return { status: 503, body: { error: 'unavailable' } } }
    },
  }
}
