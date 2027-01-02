import { PHONE_FRAME_BUDGET_BYTES, framedTooLargeFor } from '../../domain/matters/phone-scope'
import z from 'zod'
import { ownsMethod, type PhoneHandler } from '../../lib/phone-route-table'
import { ACTIVITY_FULL_MAX, ACTIVITY_MAX_ITEMS, ACTIVITY_TEXT_MAX, DETAIL_MAX } from './cli-activity'
import { imageChunk } from './session-pictures'
import { KEPT_STEP, PHONE_CLI_SAY_MAX, SAY_PICTURES_MAX, type CliPhoneActions } from './phone-actions'

/**
 * 主人终端操作的共享 HTTP 处理器，由 terminal/routes.ts 接到同一条 /v1 路由。
 * operator 与配对设备沿用同一套拍板码、会话恢复与运行轮次校验；旧 /m/api 地址只做改名。
 * /v1/cli/permission 仍是 CLI 钩子的登记 / 等答案口，不与这里的主人决定口混用。
 */
export interface TerminalPhoneRoutesDeps {
  cliActions?: CliPhoneActions
}
/** 同 CliEventRequest:1–200 字的串;再挡掉控制字符。 */
const SESSION_ID_RE = /^[^\u0000-\u001f]{1,200}$/
const HASH_RE = /^[a-z0-9]{5}$/
async function bodyOf(req: Request): Promise<Record<string, unknown> | null> {
  try { const b = await req.json(); return b && typeof b === 'object' && !Array.isArray(b) ? b as Record<string, unknown> : null } catch { return null }
}
const json = (body: object, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } })

/**
 * 旧中继一帧 512 KiB(终审 M1):body 由 build(max) 生成,太大就把每段正文的上限减半再生成(不删条目、不动 cursor),
 * 绝不 413 整页。max 降到 64 仍超(条目本身就多到离谱)也照发 —— 那是中继的事,不是吞掉整页。
 */
function fitted(build: (max: number) => object, max: number): Response {
  let body = JSON.stringify(build(max))
  while (max > 64 && framedTooLargeFor(body, PHONE_FRAME_BUDGET_BYTES)) { max = Math.floor(max / 2); body = JSON.stringify(build(max)) }
  return new Response(body, { status: 200, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } })
}

/** 先传到这台暂存的图(同跟 CC 说的那一套)。 */
const SayPicturesBody = z.object({ draftId: z.string().uuid().toLowerCase(), attachmentIds: z.array(z.string().uuid().toLowerCase()).min(1).max(SAY_PICTURES_MAX).refine(ids => new Set(ids).size === ids.length) })

export function terminalOwnerHandlers(deps: TerminalPhoneRoutesDeps): Record<string,PhoneHandler<{ operator: boolean } | undefined>> {
  return {
    'POST /v1/cli/session-stop': ownsMethod(async(_url,req)=>{
      if(req.method!=='POST')return json({ok:false,error:'method_not_allowed'},405)
      const b=await bodyOf(req)
      if(typeof b?.session_id!=='string'||!SESSION_ID_RE.test(b.session_id)||typeof b.run_id!=='string'||b.run_id.length>128||b.confirmed!==true)return json({ok:false,error:'invalid'},400)
      return deps.cliActions?.stop?.(b.session_id,b.run_id)?json({ok:true}):json({ok:false,error:'input_stale'},409)
    }),
    // 这条会话派出去的小助手(2026-12-28):一行一个;helper=<id> 时另给它做的每一步。只读。
    'GET /v1/cli/helpers': ownsMethod(async (url: URL, req: Request) => {
      if (req.method !== 'GET') return json({ ok: false, error: 'method_not_allowed' }, 405)
      const q = url.searchParams, id = q.get('session_id'), helper = q.get('helper')
      if (!id || !SESSION_ID_RE.test(id) || (helper !== null && !/^[A-Za-z0-9_-]{1,120}$/.test(helper)) || ['session_id', 'helper'].some(key => q.getAll(key).length > 1)) return json({ ok: false, error: 'invalid' }, 400)
      if (!deps.cliActions?.helpers) return json({ ok: false, error: 'cli_actions_not_wired' }, 503)
      try {
        const r = deps.cliActions.helpers(id, helper ?? undefined)
        if (!r.ok) return json(r, r.error === 'not_found' ? 404 : 409)
        // 同「看着它跑」:一帧放不下就把每段文字减半,不删步
        const cut = (t: string, max: number) => (t.length > max ? t.slice(0, max - 1) + '…' : t)
        return fitted(max => ({ ok: true, helpers: r.helpers, ...(r.cut ? { cut: true } : {}), ...(r.items ? { items: r.items.map(({ full, codexInstructions: _i, codexUserAuthored: _a, ...item }) => ({
          ...item, text: cut(item.text, max), ...(item.detail ? { detail: cut(item.detail, max) } : {}), ...(full && !item.notice ? { full: cut(full, max) } : {}) })) } : {}) }), ACTIVITY_FULL_MAX)
      } catch { return json({ ok: false, error: 'unavailable' }, 503) }
    }),
    // 看着它跑(2026-10-17):一条终端会话最近几步。手机展开那一行时每几秒拉一次;只读,和「看 码」同一份记录。
    'GET /v1/cli/activity': ownsMethod(async (url: URL, req: Request, ctx?: { operator: boolean }) => {
      if (req.method !== 'GET') return json({ ok: false, error: 'method_not_allowed' }, 405)
      if (!deps.cliActions) return json({ ok: false, error: 'cli_actions_not_wired' }, 503)
      const q = url.searchParams
      const id = q.get('session_id'), full = q.get('full'), limit = q.get('limit'), before = q.get('before')
      if (!id || !SESSION_ID_RE.test(id) || ['session_id', 'full', 'limit', 'before'].some(key => q.getAll(key).length > 1) ||
        (full !== null && full !== '1') || (limit !== null && !/^(?:[1-9][0-9]?|100)$/.test(limit)) ||
        (before !== null && !/^[A-Za-z0-9_-]{1,64}$/.test(before))) return json({ ok: false, error: 'invalid' }, 400)
      const paged = full !== null || limit !== null || before !== null
      try {
        const page = paged ? { limit: limit === null ? ACTIVITY_MAX_ITEMS : Number(limit), ...(before !== null ? { before } : {}) } : undefined
        const r = ctx?.operator ? deps.cliActions.activity(id, page, true) : deps.cliActions.activity(id, page)
        if (!r.ok) return json({ ok: false, error: r.error }, r.error === 'invalid' ? 400 : r.error === 'not_found' ? 404 : 409)
        // 旧中继一帧 512 KiB:每步文字上限减半直到放得下(不删步)。
        const cut = (t: string, max: number) => (t.length > max ? t.slice(0, max - 1) + '…' : t)
        return fitted(max => ({
          ok: true,
          items: r.items.map(({ full: stored, codexInstructions, codexUserAuthored: _authored, id: itemId, ...i }) => {
            const text = cut(i.text, Math.min(ACTIVITY_TEXT_MAX, max))
            const canExpand = full === '1' && (i.notice !== 'codex_instructions' || ctx?.operator)
            const expanded = canExpand && (i.kind !== 'step' || i.notice) && stored ? cut(stored, max) : undefined
            return {
              ...i, text,
              ...(ctx?.operator && full === '1' && codexInstructions ? { codexInstructions: cut(codexInstructions, max) } : {}),
              ...(paged || i.images ? { id: itemId } : {}),
              ...(i.detail ? { detail: cut(i.detail, full === '1' ? Math.min(DETAIL_MAX, max * 3) : max * 3) } : {}),
              ...(expanded && (i.notice || expanded.length > text.length) ? { full: expanded } : {}),
            }
          }),
          ...(paged ? { earlier: r.earlier ?? null } : {}),
          ...(ctx?.operator && r.source ? { source: r.source } : {}),
        }), full === '1' ? ACTIVITY_FULL_MAX : ACTIVITY_TEXT_MAX)
      } catch { return json({ ok: false, error: 'unavailable' }, 503) }
    }),
    // 主人在会话里贴的图(2026-12-30):id = 「看着它跑」给的那一步,i = 第几张。按块给,形状同 owner-chat/file。
    // 编号带 KEPT_STEP 的是主人另一台电脑上的会话:去那台取,这里不存。
    'GET /v1/cli/session-image': ownsMethod(async (url: URL, req: Request) => {
      if (req.method !== 'GET') return json({ ok: false, error: 'method_not_allowed' }, 405)
      const q = url.searchParams, id = q.get('session_id'), step = q.get('id'), i = q.get('i'), offset = Number(q.get('offset') ?? '0')
      if (!id || !SESSION_ID_RE.test(id) || !step || !/^(?:h\.)?[0-9a-z]{1,11}$/.test(step) || !i || !/^\d{1,2}$/.test(i) || !/^\d{1,9}$/.test(q.get('offset') ?? '0')) return json({ ok: false, error: 'invalid' }, 400)
      if (!deps.cliActions?.image) return json({ ok: false, error: 'cli_actions_not_wired' }, 503)
      try {
        const away = step.startsWith(KEPT_STEP)
        const r = !away ? deps.cliActions.image(id, step, Number(i)) : await deps.cliActions.awayImage?.(id, step, Number(i), offset) ?? { ok: false as const, error: 'not_found' as const }
        if (!r.ok) return json(r, r.error === 'not_found' ? 404 : r.error === 'too_large' ? 413 : r.error === 'unavailable' ? 503 : 409)
        const chunk = 'chunk' in r ? r.chunk : imageChunk(r.image, offset)
        if (!chunk) return json({ ok: false, error: 'invalid' }, 400)
        return json({ ok: true, name: `图片 ${Number(i) + 1}.${chunk.mime.slice(6).replace('jpeg', 'jpg')}`, ...chunk })
      } catch { return json({ ok: false, error: 'not_found' }, 404) }
    }),
    // 拍板终端会话等批准的那一项 —— 与微信「y/n 码」同一条路(features/terminal/phone-actions.ts)。
    'POST /v1/cli/decide': ownsMethod(async (url: URL, req: Request) => {
      if (req.method !== 'POST') return json({ ok: false, error: 'method_not_allowed' }, 405)
      if (!deps.cliActions) return json({ ok: false, error: 'cli_actions_not_wired' }, 503)
      const b = await bodyOf(req)
      const hash = b?.['hash'], sessionId = b?.['session_id'], decision = b?.['decision'], remember = b?.['remember']
      if (!b || (decision !== 'allow' && decision !== 'deny')
        || (remember !== undefined && (remember !== true || decision !== 'allow' || !hash || !sessionId))
        || (hash !== undefined && (typeof hash !== 'string' || !HASH_RE.test(hash)))
        || (sessionId !== undefined && (typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId)))
        || (hash === undefined && sessionId === undefined)) return json({ ok: false, error: 'invalid' }, 400)
      try {
        const target = { ...(typeof hash === 'string' ? { hash } : {}), ...(typeof sessionId === 'string' ? { session_id: sessionId } : {}) }
        const r = remember ? deps.cliActions.permission(target, decision, true) : deps.cliActions.permission(target, decision)
        if (r.ok) return json(r)
        return json({ ok: false, error: r.error }, r.error === 'not_found' ? 404 : 409)
      } catch { return json({ ok: false, error: 'unavailable' }, 503) }
    }),
    // 对终端会话接着说一句 —— 与微信「@码」同一个 core;收下即回,结果成为这条会话的下一句。
    'POST /v1/cli/session-say': ownsMethod(async (_url: URL, req: Request) => {
      if (req.method !== 'POST') return json({ ok: false, error: 'method_not_allowed' }, 405)
      if (!deps.cliActions) return json({ ok: false, error: 'cli_actions_not_wired' }, 503)
      const b = await bodyOf(req)
      const staged = b?.['attachmentIds'] === undefined && b?.['draftId'] === undefined ? undefined : SayPicturesBody.safeParse(b)
      if (staged && !staged.success) return json({ ok: false, error: 'invalid' }, 400)
      const sessionId = b?.['session_id'], said = typeof b?.['text'] === 'string' ? (b['text'] as string).trim() : ''
      // 只发图、一个字没写:和在电脑上只贴图一个写法
      const text = said || (staged ? '[图片]' : '')
      if (!b || typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId) || !text || text.length > PHONE_CLI_SAY_MAX || text.includes('\0')) return json({ ok: false, error: 'invalid' }, 400)
      try {
        if (staged && !deps.cliActions.pictures) return json({ ok: false, error: 'images_not_wired' }, 503)
        const r = await deps.cliActions.say(sessionId, text, ...(staged ? [deps.cliActions.pictures!(staged.data)] : []))
        if (r.ok) return json({ ok: true, accepted: true, ...(r.say_id ? { say_id: r.say_id } : {}) })
        return json({ ok: false, error: r.error }, r.error === 'not_found' ? 404 : 409)
      } catch { return json({ ok: false, error: 'unavailable' }, 503) }
    }),
  }
}
