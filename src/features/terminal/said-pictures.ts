/**
 * said-pictures.ts —— 主人从手机发给终端会话的图(2027-01-02)。
 *
 * 图落成会话所在那台电脑上的一个文件:Codex 接着跑时直接带上(`-i`);Claude / Cursor 接话时只收文字,所以在话的末尾写上
 * 文件在哪、让它打开看。给人看的时候那一段收掉,图按文件读回来,和在电脑上贴的图同一个样子(session-pictures.ts)。
 */
import { randomUUID } from 'node:crypto'
import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const DIR = 'session-pictures'
/** 会话过后还会回头看;一个月没人要就清。 */
const KEEP_MS = 30 * 24 * 60 * 60_000
const EXT: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' }
const MIME = Object.fromEntries(Object.entries(EXT).map(([mime, ext]) => [ext, mime]))
const FILE = /^[0-9a-f-]{36}\.(?:png|jpg|gif|webp)$/
const LINE = String.raw`[^\n]*[\\/]${DIR}[\\/][0-9a-f-]{36}\.(?:png|jpg|gif|webp)`
const BLOCK = new RegExp(String.raw`\n*\[图片 ×\d\] 主人从手机发来的图[^\n]*((?:\n${LINE}(?=[\s<]|$))+)`)

/** 落成这台上的一个文件,回它的路径。不认的格式 ⇒ 抛。 */
export function keepSaidPicture(stateDir: string, mime: string, bytes: Uint8Array, now = Date.now()): string {
  const ext = EXT[mime], dir = join(stateDir, DIR)
  if (!ext || !bytes.length) throw new Error('invalid_image')
  mkdirSync(dir, { recursive: true, mode: 0o700 }); chmodSync(dir, 0o700)
  for (const name of readdirSync(dir)) {
    if (!FILE.test(name)) continue
    try { if (now - lstatSync(join(dir, name)).mtimeMs > KEEP_MS) rmSync(join(dir, name)) } catch { /* 下次再清 */ }
  }
  const path = join(dir, `${randomUUID()}.${ext}`)
  writeFileSync(path, bytes, { mode: 0o600, flag: 'wx' })
  return path
}

/** 只收文字的那几家:话的末尾写上图在哪。 */
export function withPicturePaths(text: string, paths: readonly string[] = []): string {
  return paths.length ? `${text}\n\n[图片 ×${paths.length}] 主人从手机发来的图,先打开看再答:\n${paths.join('\n')}` : text
}

/** 那一段里的图。 */
export function saidPicturePaths(text: string): Array<{ mime: string; path: string }> {
  return (BLOCK.exec(text)?.[1] ?? '').split('\n').filter(Boolean).map(path => ({ mime: MIME[path.slice(path.lastIndexOf('.') + 1)]!, path }))
}
/** 给人看的那句话:不带那一段。 */
export const saidWords = (text: string): string => text.replace(BLOCK, '')

export function readSaidPicture(path: string, max: number): Buffer | 'too_large' | null {
  try {
    const s = lstatSync(path)
    return !s.isFile() ? null : s.size > max ? 'too_large' : readFileSync(path)
  } catch { return null }
}
