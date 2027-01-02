/**
 * away-say.ts — 主人从手机对「在另一台电脑上的会话」说一句(设计稿 2026-12-17 §4 ④ 家到手)。
 *
 * 不另写一套规矩:家里只把这句经那条加密连接交过去,在跑 / 等批准 / 开着窗口 / 已经结束怎么办,都由会话所在的那台
 * 按它自己「手机说一句」的规矩定(phone-actions.ts 的 say)。
 *
 * 一句话最多送一遍:断线不重发;交出去了没回音 ⇒ 'silent',照实说不确定,不当成没送到(主人重发就成了两遍)。
 */
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import z from 'zod'
import type { CliSessionInfo } from '../../app/cli-events'
import type { YiHub } from '../../app/yi-hub'
import { SESSION_IMAGE_CHUNK_BYTES } from './session-pictures'
import { PHONE_CLI_SAY_MAX, SAY_PICTURE_MAX_BYTES, SAY_PICTURES_MAX, type AwaySay, type CliPhoneActions, type CliPhoneSayError as SayError } from './phone-actions'

/** 那台只会回这几种;别的(版本不同)一律当接不上。 */
const ERRORS: ReadonlySet<string> = new Set<SayError>(['not_found', 'cli_session_busy', 'cli_session_ended', 'cli_session_gone', 'cli_folder_gone', 'invalid_attachment'])

/** 那台收下只是登记一下,用不了多久。 */
export const AWAY_SAY_MS = 10_000
/** 送进窗口的小进程最多跑 90 秒,那台等到有结果为止。 */
export const AWAY_SETTLE_MS = 100_000
const SETTLE_POLL_MS = 500
const ID = /^[A-Za-z0-9._:-]{1,200}$/
/** 一块 128 KB,慢网里也够。 */
const AWAY_FILE_MS = 30_000
const MAX_COMING = 8
const FileChunk = z.object({
  id: z.string().uuid(), mime: z.string().regex(/^image\/(png|jpeg|gif|webp)$/), size: z.number().int().min(1).max(SAY_PICTURE_MAX_BYTES),
  sha256: z.string().regex(/^[0-9a-f]{64}$/), offset: z.number().int().min(0), contentBase64: z.string().max(Math.ceil(SESSION_IMAGE_CHUNK_BYTES / 3) * 4),
})
const Files = z.array(z.string().uuid()).min(1).max(SAY_PICTURES_MAX).optional()
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

async function sendPicture(hub: Pick<YiHub, 'cliFile'>, handId: string, path: string, allowed: () => boolean): Promise<string | null> {
  const bytes = readFileSync(path), id = randomUUID(), sha256 = createHash('sha256').update(bytes).digest('hex')
  const mime = `image/${path.slice(path.lastIndexOf('.') + 1).replace('jpg', 'jpeg')}`
  for (let offset = 0; offset < bytes.length; offset += SESSION_IMAGE_CHUNK_BYTES) {
    // 送到一半主人可能就不认这台了
    if (!allowed()) return null
    const part = bytes.subarray(offset, offset + SESSION_IMAGE_CHUNK_BYTES)
    const r = await hub.cliFile(handId, { id, mime, size: bytes.length, sha256, offset, contentBase64: part.toString('base64') }, AWAY_FILE_MS)
    if (!r.sent || !isObj(r.result) || r.result.ok !== true) return null
  }
  return id
}

/** 会话所在的那台:一块一块收,齐了、对得上才算;要说的那一刻才落成文件,用一次就忘。 */
export function makeAwayFiles(keep: (images: Array<{ mime: string; bytes: Uint8Array }>) => string[]) {
  const coming = new Map<string, { mime: string; size: number; sha256: string; parts: Buffer[]; got: number; whole?: Buffer }>()
  return {
    receive: async (raw: unknown): Promise<unknown> => {
      const ask = FileChunk.safeParse(raw)
      if (!ask.success) return { ok: false, error: 'invalid' }
      const { id, mime, size, sha256, offset, contentBase64 } = ask.data, bytes = Buffer.from(contentBase64, 'base64')
      if (!offset) { coming.delete(id); coming.set(id, { mime, size, sha256, parts: [], got: 0 }) }
      if (coming.size > MAX_COMING) coming.delete(coming.keys().next().value!)
      const f = coming.get(id)
      if (!f || f.whole || f.mime !== mime || f.size !== size || f.sha256 !== sha256 || f.got !== offset || !bytes.length || offset + bytes.length > size) return { ok: false, error: 'invalid' }
      f.parts.push(bytes); f.got += bytes.length
      if (f.got === size) {
        const whole = Buffer.concat(f.parts)
        f.parts = []
        if (createHash('sha256').update(whole).digest('hex') !== sha256) { coming.delete(id); return { ok: false, error: 'invalid' } }
        f.whole = whole
      }
      return { ok: true }
    },
    /** 缺一张 ⇒ 抛。 */
    take(ids: readonly string[]): string[] {
      const images = ids.map(id => { const f = coming.get(id); if (!f?.whole) throw new Error('invalid_attachment'); return { mime: f.mime, bytes: f.whole } })
      for (const id of ids) coming.delete(id)
      return keep(images)
    },
  }
}

/** 家里这一头。 */
export function makeAwaySay(deps: { hub: Pick<YiHub, 'cliSay' | 'cliFile' | 'takesFiles'>; mine(handId: string): boolean }): AwaySay {
  return {
    takesPictures: handId => deps.mine(handId) && deps.hub.takesFiles(handId),
    async say(s, text, images = []) {
      if (!s.origin_agent || !deps.mine(s.origin_agent)) return { state: 'refused', error: 'cli_session_remote' }
      const files: string[] = []
      for (const path of images) {
        // 图没送全,这句就不说:一个字都还没送出去,重发不会成两遍
        const id = await sendPicture(deps.hub, s.origin_agent, path, () => deps.mine(s.origin_agent!))
        if (!id) return { state: 'refused', error: deps.mine(s.origin_agent) ? 'cli_computer_offline' : 'cli_session_remote' }
        files.push(id)
      }
      if (!deps.mine(s.origin_agent)) return { state: 'refused', error: 'cli_session_remote' }
      const r = await deps.hub.cliSay(s.origin_agent, { session_id: s.session_id, text, ...(files.length ? { files } : {}) }, AWAY_SAY_MS)
      if (!r.sent) return { state: 'refused', error: r.why === 'offline' ? 'cli_computer_offline' : 'cli_session_remote' }
      const a = r.result
      if (!isObj(a)) return { state: 'silent' }
      if (a.ok === true) return { state: 'accepted', ...(typeof a.say_id === 'string' && ID.test(a.say_id) ? { say_id: a.say_id } : {}) }
      return { state: 'refused', error: typeof a.error === 'string' && ERRORS.has(a.error) ? a.error as SayError : 'cli_session_remote' }
    },
    async settled(s, sayId) {
      if (!s.origin_agent) return null
      const r = await deps.hub.cliSay(s.origin_agent, { session_id: s.session_id, say_id: sayId }, AWAY_SETTLE_MS + 5_000)
      const a = r.sent ? r.result : null
      if (!isObj(a) || a.ok !== true || (a.state !== 'sent' && a.state !== 'failed')) return null
      return { state: a.state, ...(typeof a.error === 'string' && a.error ? { error: a.error.slice(0, 300) } : {}) }
    },
  }
}

/** 会话所在的那台:按这台自己的规矩说。starting:没开窗口时是另起一轮接着跑,它的钩子是静默的,要替它告诉家里;回的函数撤掉这一次。 */
export function makeAwaySayHandler(deps: { actions: Pick<CliPhoneActions, 'say' | 'lastSay'>; files?: Pick<ReturnType<typeof makeAwayFiles>, 'take'>; starting(sessionId: string): () => void }): (raw: unknown) => Promise<unknown> {
  return async raw => {
    const b = isObj(raw) ? raw : {}, id = b.session_id
    if (typeof id !== 'string' || !ID.test(id)) return { ok: false, error: 'invalid' }
    if (typeof b.say_id === 'string') {
      for (const until = Date.now() + AWAY_SETTLE_MS; Date.now() < until;) {
        const last = deps.actions.lastSay?.(id)
        if (!last || last.id !== b.say_id) return { ok: false, error: 'not_found' }
        if (last.state !== 'sending') return { ok: true, state: last.state, ...(last.error ? { error: last.error } : {}) }
        await new Promise<void>(r => { setTimeout(r, SETTLE_POLL_MS) })
      }
      return { ok: false, error: 'timeout' }
    }
    const text = typeof b.text === 'string' ? b.text.trim() : ''
    if (!text || text.length > PHONE_CLI_SAY_MAX || text.includes('\0')) return { ok: false, error: 'invalid' }
    const files = Files.safeParse(b.files)
    if (!files.success || files.data && !deps.files) return { ok: false, error: 'invalid' }
    const cancel = deps.starting(id)
    const r = await deps.actions.say(id, text, ...(files.data ? [() => deps.files!.take(files.data!)] : []))
    if (!r.ok || r.say_id) cancel()
    return r
  }
}
