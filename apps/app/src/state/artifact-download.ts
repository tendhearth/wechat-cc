import { BackendError, type Backend, type FileChunkT } from '../backend/types'
import { base64ToBytes } from './image-upload'

/** 手机上一次最多读多大的成果(2026-10-06):整份放在内存里再交给预览 / 分享,太大的请到电脑上看。 */
export const ARTIFACT_MAX_BYTES = 20 * 1024 * 1024

export type ArtifactRef = { id: string; name: string; mime: string; size: number; sha256: string }
export type ArtifactPreview = { kind: 'image' | 'text' | 'file' }
/** 图片在 app 里直接看;文字类(Markdown / 纯文本 / JSON / CSV)用阅读视图;其它(PDF / 网页 / 表格 / 压缩包)交给系统打开。 */
export function previewKind(mime: string, name: string): ArtifactPreview['kind'] {
  mime = mime.split(';')[0]!.trim().toLowerCase()
  if (/^image\/(png|jpeg|gif|webp)$/.test(mime)) return 'image'
  if (/^text\/(plain|markdown|csv)$/.test(mime) || mime === 'application/json' || /\.(md|markdown|txt|csv|json)$/i.test(name)) return 'text'
  return 'file'
}

/**
 * 按块把一份成果读完(与 /m 同一条路由),核对总长与 sha256(digest 由调用方给:RN 用 expo-crypto,测试用 node)。
 * 读到一半那份换了(daemon 回 artifact_changed / sha 对不上)⇒ BackendError('stale');太大 ⇒ 'too_large'。
 */
export async function downloadArtifact(
  backend: Pick<Backend, 'artifactChunk'>, matterId: string, a: ArtifactRef, sha256Hex: (bytes: Uint8Array) => Promise<string>,
): Promise<Uint8Array> {
  if (a.size > ARTIFACT_MAX_BYTES) throw new BackendError('too_large')
  const out = new Uint8Array(a.size)
  let offset = 0
  while (offset < a.size) {
    const c = await backend.artifactChunk({ id: matterId, artifactId: a.id, sha256: a.sha256, offset })
    const bytes = base64ToBytes(c.contentBase64)
    if (c.offset !== offset || c.size !== a.size || c.nextOffset !== offset + bytes.length || bytes.length === 0 || c.nextOffset > a.size) throw new BackendError('stale')
    out.set(bytes, offset)
    offset = c.nextOffset
  }
  if ((await sha256Hex(out)) !== a.sha256) throw new BackendError('stale')
  return out
}

export function humanSize(n: number): string {
  return n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(0)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`
}

/**
 * 按块读完一份电脑上的文件(chat/file 与 letters/page 同一个形状):大小与 sha256 由第一块告诉我们,读完整份核对。
 * 中途那份换了(大小 / 哈希变了)⇒ 'stale';超过 maxBytes(缺省 20MB,电脑那边也会 413)⇒ 'too_large',不往下读。
 */
export async function downloadChunks(
  fetchChunk: (offset: number) => Promise<FileChunkT>, sha256Hex: (bytes: Uint8Array) => Promise<string>, maxBytes = ARTIFACT_MAX_BYTES,
): Promise<Uint8Array> {
  let offset = 0, out: Uint8Array | null = null, size = 0, sha = ''
  for (;;) {
    const c = await fetchChunk(offset)
    if (!out) {
      if (c.size > maxBytes) throw new BackendError('too_large')
      out = new Uint8Array(c.size); size = c.size; sha = c.sha256
    }
    const bytes = base64ToBytes(c.contentBase64)
    if (c.size !== size || c.sha256 !== sha || c.offset !== offset || c.nextOffset !== offset + bytes.length || c.nextOffset > size) throw new BackendError('stale')
    out.set(bytes, offset)
    offset = c.nextOffset
    if (offset >= size) break
    if (!bytes.length) throw new BackendError('stale')
  }
  if ((await sha256Hex(out)) !== sha) throw new BackendError('stale')
  return out
}

/** CC 回复里的一个文件(GET /m/api/chat/file,2026-10-06)。maxBytes:对话里直接画成图的只读这么大(大图点开再看)。 */
export function downloadReplyFile(
  backend: Pick<Backend, 'chatFileChunk'>, messageId: string, index: number, sha256Hex: (bytes: Uint8Array) => Promise<string>, maxBytes?: number,
): Promise<Uint8Array> {
  return downloadChunks(offset => backend.chatFileChunk({ messageId, index, offset }), sha256Hex, maxBytes)
}

/** 一封信的第 page 页(GET /m/api/letters/page,2026-10-18)。 */
export function downloadLetterPage(
  backend: Pick<Backend, 'letterPageChunk'>, id: string, page: number, sha256Hex: (bytes: Uint8Array) => Promise<string>,
): Promise<Uint8Array> {
  return downloadChunks(offset => backend.letterPageChunk({ id, page, offset }), sha256Hex)
}

export interface SessionPicture { mime: string; bytes: Uint8Array }
/** 终端会话里贴的一张图(GET /v1/cli/session-image,2027-01-02);图在别的电脑上时家里现去取。 */
export async function downloadSessionImage(
  backend: Pick<Backend, 'cliImageChunk'>, at: { sessionId: string; stepId: string; index: number }, sha256Hex: (bytes: Uint8Array) => Promise<string>, maxBytes?: number, wanted: () => boolean = () => true,
): Promise<SessionPicture> {
  let mime = ''
  const bytes = await downloadChunks(async offset => {
    // 页面走了:剩下的块不取了,别占着后面排队的
    if (!wanted()) throw new BackendError('unknown')
    const c = await backend.cliImageChunk({ ...at, offset }); mime = c.mime; return c
  }, sha256Hex, maxBytes)
  return { mime, bytes }
}

let queue: Promise<unknown> = Promise.resolve()
/** 一个做完再做下一个;轮到时已经不要了(页面走了)⇒ 不做,回 null。 */
export function oneAtATime<T>(run: () => Promise<T>, wanted: () => boolean): Promise<T | null> {
  const next = queue.then(() => (wanted() ? run() : null))
  queue = next.catch(() => {})
  return next
}
