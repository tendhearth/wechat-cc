/**
 * session-pictures.ts —— 主人在终端会话里贴的图。
 *
 * 图本身一直在 Claude / Codex 自己的记录里(那一行的 base64),这里不另存:步里只记「这句带了几张」(TerminalStepPayload.images),
 * 要看的时候按那一步的位置(步的 key = 第几次读 : 字节位置)回到记录里取。记录删了、换了 ⇒ 取不到,不猜。
 */
import { createHash } from 'node:crypto'
import type { CliSource } from '../../app/cli-events'
import { makeStoredTerminalRecordReader, readTerminalBytes, type LocalTerminalTranscript } from '../../lib/terminal-record'
import type { TerminalStepStore } from '../../ports/terminal-steps'
import { readSaidPicture, saidPicturePaths } from './said-pictures'

/** 一张图最多这么大(同对话里的文件);一行记录可能带好几张,base64 又大三分之一。 */
export const SESSION_IMAGE_MAX_BYTES = 20 * 1024 * 1024
const RECORD_MAX_BYTES = 64 * 1024 * 1024
export const SESSION_IMAGE_CHUNK_BYTES = 128 * 1024
const CACHE_MS = 60_000

const MIME = /^image\/(png|jpeg|gif|webp)$/
type Part = { type?: unknown; text?: unknown; source?: { type?: unknown; media_type?: unknown; data?: unknown } | null; image_url?: unknown }

/** 这一行记录里主人贴的图(工具读出来的图在 tool_result 里面,不算)。 */
export function recordImages(record: Record<string, unknown>, source: CliSource): Array<{ mime: string; base64: string } | { mime: string; path: string }> {
  const parts = (content: unknown): Part[] => (Array.isArray(content) ? content.filter((p): p is Part => !!p && typeof p === 'object') : [])
  if (source === 'claude') {
    if (record.type !== 'user' || record.isMeta || record.isCompactSummary === true) return []
    const content = (record.message as { content?: unknown } | null | undefined)?.content
    if (typeof content === 'string') return saidPicturePaths(content)
    return parts(content).flatMap((p): ReturnType<typeof recordImages> => {
      // 从手机发来的图:话里写着它在这台的哪个文件(said-pictures.ts)
      if (p.type === 'text' && typeof p.text === 'string') return saidPicturePaths(p.text)
      const s = p.type === 'image' ? p.source : undefined
      return s?.type === 'base64' && typeof s.media_type === 'string' && MIME.test(s.media_type) && typeof s.data === 'string' ? [{ mime: s.media_type, base64: s.data }] : []
    })
  }
  if (source === 'codex') {
    const p = record.payload as { type?: unknown; role?: unknown; content?: unknown } | null | undefined
    if (record.type !== 'response_item' || p?.type !== 'message' || p.role !== 'user') return []
    return parts(p.content).flatMap(part => {
      if (part.type !== 'input_image' || typeof part.image_url !== 'string') return []
      const comma = part.image_url.indexOf(','), head = /^data:([^;,]+);base64$/.exec(part.image_url.slice(0, Math.max(0, comma)))
      return head && MIME.test(head[1]!) ? [{ mime: head[1]!, base64: part.image_url.slice(comma + 1) }] : []
    })
  }
  return []
}

export interface SessionImage { mime: string; bytes: Buffer; sha256: string }
export interface SessionImageChunk { mime: string; size: number; sha256: string; offset: number; nextOffset: number; contentBase64: string }
/** 从 offset 起的一块;offset 超出整张 ⇒ null。 */
export function imageChunk({ bytes, mime, sha256 }: SessionImage, offset: number): SessionImageChunk | null {
  if (offset > bytes.length) return null
  const nextOffset = Math.min(bytes.length, offset + SESSION_IMAGE_CHUNK_BYTES)
  return { mime, size: bytes.length, sha256, offset, nextOffset, contentBase64: bytes.subarray(offset, nextOffset).toString('base64') }
}
/** 哪一步:这台给出去的编号,或那一步的键(家里来取时用 —— 同一步在两台上编号不同,键一样)。 */
export type PictureStep = string | { key: string }

/** 取一张:sessionId 的 at 那一步的第 index 张。取不到 ⇒ null;太大 ⇒ 'too_large'。桌面分块来要,最近取过的一张留一分钟。 */
export function makeSessionPictures(deps: { store: TerminalStepStore; read?: typeof readTerminalBytes; now?: () => number; /** 主人从手机发来的图放在哪(said-pictures.ts)。 */ pictures?: string | undefined }) {
  const now = deps.now ?? Date.now
  let last: { key: string; at: number; image: SessionImage } | null = null
  return (sessionId: string, at: PictureStep, index: number, local: LocalTerminalTranscript): SessionImage | 'too_large' | null => {
    const { store } = deps
    const matterId = store.matterOf(sessionId)
    const payload = matterId && typeof at !== 'string' ? store.item(matterId, at.key) : null
    const row = !matterId ? null : typeof at === 'string' ? store.step(matterId, at) : payload && { key: at.key, payload }
    if (!matterId || row?.payload.kind !== 'you') return null
    const cacheKey = JSON.stringify([matterId, row.key, index, local.path])
    if (last && last.key === cacheKey && now() - last.at < CACHE_MS) { last.at = now(); return last.image }
    const recordOf = makeStoredTerminalRecordReader(sessionId, local, () => store.readState(matterId), deps.read,
      (older, current) => store.forwardRead?.(matterId, older, current) ?? false, RECORD_MAX_BYTES)
    // 一行可能出两步(Codex 的项目说明 + 你说的):图都在同一行
    const record = recordOf(row.key.replace(/:\d+$/, ':0'))
    const one = record && recordImages(record, local.source)[index]
    if (!one) return null
    const bytes = 'path' in one ? readSaidPicture(deps.pictures, one.path, SESSION_IMAGE_MAX_BYTES)
      : one.base64.length * 0.75 > SESSION_IMAGE_MAX_BYTES ? 'too_large' : Buffer.from(one.base64, 'base64')
    if (bytes === 'too_large' || !bytes?.length) return bytes === 'too_large' ? bytes : null
    const image = { mime: one.mime, bytes, sha256: createHash('sha256').update(bytes).digest('hex') }
    last = { key: cacheKey, at: now(), image }
    return image
  }
}
