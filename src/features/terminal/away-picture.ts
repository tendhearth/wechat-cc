/**
 * away-picture.ts — 主人在手机上看「另一台电脑上的会话」里贴的图(2027-01-02)。
 *
 * 图只在那台的 Claude / Codex 记录里。家里只知道「这句有几张」(跟到家里的步带着),要看时按那一步的键去取,一次一块,
 * 家里转手就给手机,不存。给不给由那台定:家里认它是「我的电脑」、会话正在往家里送,而且这句现在还送(follow-hand.ts 的 sendsStep),每一块都问。
 */
import z from 'zod'
import type { YiHub } from '../../app/yi-hub'
import { STEP_KEY_PREFIX } from '../../ports/terminal-steps'
import type { AwayImage, CliPhoneActions } from './phone-actions'
import { imageChunk, SESSION_IMAGE_CHUNK_BYTES, SESSION_IMAGE_MAX_BYTES } from './session-pictures'

/** 一块 128 KB;比手机那头等一次请求的上限短,来得及照实说没取到。 */
export const AWAY_IMAGE_MS = 12_000
const size = z.number().int().min(0).max(SESSION_IMAGE_MAX_BYTES)
const Ask = z.object({ session_id: z.string().min(1).max(200), key: z.string().max(200).startsWith(STEP_KEY_PREFIX), i: z.number().int().min(0).max(99), offset: size })
const Chunk = z.object({
  ok: z.literal(true), mime: z.string().regex(/^image\/(png|jpeg|gif|webp)$/), size, sha256: z.string().regex(/^[0-9a-f]{64}$/),
  offset: size, nextOffset: size, contentBase64: z.string().max(Math.ceil(SESSION_IMAGE_CHUNK_BYTES / 3) * 4),
})
const Refused = z.object({ ok: z.literal(false), error: z.string() })

/** 家里这一头。 */
export function makeAwayImage(deps: { hub: Pick<YiHub, 'cliImage'>; mine(handId: string): boolean }): AwayImage {
  return async (s, key, index, offset) => {
    const from = s.origin_agent
    if (!from || !deps.mine(from)) return { ok: false, error: 'cli_session_remote' }
    const r = await deps.hub.cliImage(from, { session_id: s.session_id, key, i: index, offset }, AWAY_IMAGE_MS)
    if (!r.sent) return { ok: false, error: r.why === 'offline' ? 'cli_computer_offline' : 'cli_session_remote' }
    // 等的时候主人可能已经不认这台了
    if (!deps.mine(from)) return { ok: false, error: 'cli_session_remote' }
    const refused = Refused.safeParse(r.result)
    if (refused.success) return { ok: false, error: refused.data.error === 'too_large' ? 'too_large' : refused.data.error === 'not_ready' ? 'cli_computer_offline' : 'not_found' }
    const got = Chunk.safeParse(r.result)
    // 没等到回音,或者回来的对不上:当没取到,手机可以再点一次
    if (!got.success) return { ok: false, error: 'cli_computer_offline' }
    const { ok: _ok, ...chunk } = got.data
    const length = Buffer.from(chunk.contentBase64, 'base64').length
    if (chunk.offset !== offset || chunk.nextOffset !== offset + length || chunk.nextOffset > chunk.size || (!length && offset < chunk.size)) return { ok: false, error: 'cli_computer_offline' }
    return { ok: true, chunk }
  }
}

/** 会话所在的那台。 */
export function makeAwayImageHandler(deps: { image: NonNullable<CliPhoneActions['image']>; /** 会话正在往家里送。刚连上、还没问过家里 ⇒ false,过一会儿再来。 */ ready(): boolean; allowed(sessionId: string, key: string): Promise<boolean> }): (raw: unknown) => Promise<unknown> {
  return async raw => {
    const ask = Ask.safeParse(raw)
    if (!ask.success) return { ok: false, error: 'invalid' }
    const { session_id, key, i, offset } = ask.data
    if (!deps.ready()) return { ok: false, error: 'not_ready' }
    if (!await deps.allowed(session_id, key)) return { ok: false, error: 'not_found' }
    const r = deps.image(session_id, { key }, i)
    if (!r.ok) return { ok: false, error: r.error === 'too_large' ? 'too_large' : 'not_found' }
    const chunk = imageChunk(r.image, offset)
    return chunk ? { ok: true, ...chunk } : { ok: false, error: 'invalid' }
  }
}
