/**
 * said-pictures.ts —— 主人从手机发给终端会话的图(2027-01-02)。
 *
 * 图落成会话所在那台电脑上的一个文件:Codex 接着跑时直接带上(`-i`);Claude / Cursor 接话时只收文字,所以在话的末尾写上
 * 文件在哪、让它打开看。给人看的时候那一段收掉,图按文件读回来,和在电脑上贴的图同一个样子(session-pictures.ts)。
 */
import { randomUUID } from 'node:crypto'
import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const DIR = 'session-pictures'
/** 会话过后还会回头看;一个月没人要就清。 */
const KEEP_MS = 30 * 24 * 60 * 60_000
const EXT: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' }
const MIME = Object.fromEntries(Object.entries(EXT).map(([mime, ext]) => [ext, mime]))
const SET = /^[0-9a-f-]{36}$/
const LINE = String.raw`[^\n]*[\\/]${DIR}[\\/][0-9a-f-]{36}[\\/][0-9a-f-]{36}\.(?:png|jpg|gif|webp)`
const BLOCK = new RegExp(String.raw`\n*\[图片 ×(\d)\] 主人从手机发来的图[^\n]*((?:\n${LINE}(?=[\s<]|$))+)`, 'g')
/** 真的是个文件夹,不是指到别处的链接。 */
const realDir = (path: string): boolean => lstatSync(path).isDirectory()

/** 这台上放这些图的文件夹。 */
export const saidPicturesRoot = (stateDir: string): string => join(stateDir, DIR)

/** 一句话的几张图落成一个自己的文件夹(准 Claude 读的就只有这一句的),回各张的路径。不认的格式 ⇒ 抛。 */
export function keepSaidPictures(stateDir: string, images: ReadonlyArray<{ mime: string; bytes: Uint8Array }>, now = Date.now()): string[] {
  if (images.some(i => !EXT[i.mime] || !i.bytes.length)) throw new Error('invalid_image')
  if (!images.length) return []
  const root = saidPicturesRoot(stateDir)
  mkdirSync(root, { recursive: true, mode: 0o700 })
  if (!realDir(root)) throw new Error('invalid_picture_folder')
  chmodSync(root, 0o700)
  for (const name of readdirSync(root)) {
    const old = join(root, name)
    try { if (SET.test(name) && realDir(old) && now - lstatSync(old).mtimeMs > KEEP_MS) rmSync(old, { recursive: true }) } catch { /* 下次再清 */ }
  }
  const dir = join(root, randomUUID())
  mkdirSync(dir, { mode: 0o700 })
  return images.map(({ mime, bytes }) => {
    const path = join(dir, `${randomUUID()}.${EXT[mime]}`)
    writeFileSync(path, bytes, { mode: 0o600, flag: 'wx' })
    return path
  })
}
/** 过路的那一份用完就扔。 */
export function dropSaidPictures(paths: readonly string[]): void {
  if (paths.length) rmSync(dirname(paths[0]!), { recursive: true, force: true })
}

/** 只收文字的那几家:话的末尾写上图在哪。 */
export function withPicturePaths(text: string, paths: readonly string[] = []): string {
  return paths.length ? `${text}\n\n[图片 ×${paths.length}] 主人从手机发来的图,先打开看再答:\n${paths.join('\n')}` : text
}

/** 那一段里的图。话里引用了上一句的,认最后那一段:这句的总是加在末尾。 */
export function saidPicturePaths(text: string): Array<{ mime: string; path: string }> {
  return ([...text.matchAll(BLOCK)].at(-1)?.[2] ?? '').split('\n').filter(Boolean).map(path => ({ mime: MIME[path.slice(path.lastIndexOf('.') + 1)]!, path }))
}
/** 给人看的那句话:不带那一段。图看不回来的(Cursor 的记录读不出图)留一句有几张。 */
export const saidWords = (text: string, shown = true): string => text.replace(BLOCK, (_all, n: string) => (shown ? '' : `\n[图片 ×${n}]`))

/** 路径写在会话记录里,谁都能写出一行像的:只读这台自己那个文件夹里的,一路上有链接也不跟。 */
export function readSaidPicture(root: string | undefined, path: string, max: number): Buffer | 'too_large' | null {
  try {
    const set = dirname(path)
    if (!root || dirname(set) !== root || !realDir(root) || !realDir(set)) return null
    const s = lstatSync(path)
    return !s.isFile() ? null : s.size > max ? 'too_large' : readFileSync(path)
  } catch { return null }
}
