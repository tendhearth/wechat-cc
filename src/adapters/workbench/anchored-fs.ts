import {closeSync, constants, fstatSync, mkdirSync, readSync, readdirSync, type BigIntStats, type Dirent} from 'node:fs'
import {isAbsolute, join} from 'node:path'
import {isPlainPart, openAnchored, O_NONBLOCK, verifyChain} from '../../lib/runtime/anchored-path'

export {lstatNoLink, openAnchored, O_NONBLOCK, sameFile, verifyChain, verifyFromFilesystemRoot, verifyOpened, type FileIdentity} from '../../lib/runtime/anchored-path'

/**
 * 逐级建目录:每一级建完(或已存在)都从 base 起把整条链重核一遍 —— 只 lstat 新建的那一级不够,
 * lstat 会穿过已经被换成链接的上一级。返回叶子路径;**往里开文件请从 base 开整条链**(见文件头)。
 */
export function mkdirAnchored(base: string, parts: readonly string[], error: string): string {
  let cursor = verifyChain(base, [], error).path
  parts.forEach((part, index) => {
    if (!isPlainPart(part)) throw new Error(error)
    try { mkdirSync(join(cursor, part), {mode: 0o700}) } catch (mkdirError) {
      if ((mkdirError as NodeJS.ErrnoException).code !== 'EEXIST') throw new Error(error)
    }
    cursor = verifyChain(base, parts.slice(0, index + 1), error, {leafDirectory: true}).path
  })
  return cursor
}

/** 列目录:名字来自 readdir,从不解析任何一项的路径。列完再核一遍链路,防目录被换。 */
export function readdirAnchored(base: string, parts: readonly string[], error: string): Dirent[] {
  const {path} = verifyChain(base, parts, error, {leafDirectory: true})
  let entries: Dirent[]
  try { entries = readdirSync(path, {withFileTypes: true}) } catch { throw new Error(error) }
  verifyChain(base, parts, error, {leafDirectory: true})
  return entries
}

/**
 * 读满一个已打开的普通文件,读前读后 fstat 必须一致(大小 / mtime / ctime),超过 maxBytes 拒。
 * 不是普通文件(目录、FIFO)算 sizeError —— 和之前 openat 版本一致。
 */
export function readBounded(fd: number, maxBytes: number, sizeError: string, changedError: string): {bytes: Buffer; before: BigIntStats} {
  const before = fstatSync(fd, {bigint: true})
  if (!before.isFile() || before.size > BigInt(maxBytes)) throw new Error(sizeError)
  const bytes = Buffer.allocUnsafe(maxBytes + 1)
  let length = 0
  while (length < bytes.length) {
    const n = readSync(fd, bytes, length, bytes.length - length, null)
    if (n === 0) break
    length += n
  }
  if (length > maxBytes) throw new Error(sizeError)
  const after = fstatSync(fd, {bigint: true})
  if (BigInt(length) !== before.size || after.size !== before.size || after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs) throw new Error(changedError)
  return {bytes: bytes.subarray(0, length), before}
}

/** Read a bounded regular file under a verified root without following links. */
export function readAnchoredFile(root:string,relativeName:string,maxBytes:number,errors:{path:string;size:string;changed:string}):Buffer {
  if(!Number.isSafeInteger(maxBytes)||maxBytes<1)throw new Error(errors.size)
  if(!isAbsolute(root)||isAbsolute(relativeName))throw new Error(errors.path)
  const parts=relativeName.split(/[\\/]/)
  if(!parts.length||!parts.every(isPlainPart))throw new Error(errors.path)
  const fd=openAnchored(root,parts,constants.O_RDONLY|O_NONBLOCK,0,errors.path)
  try{return readBounded(fd,maxBytes,errors.size,errors.changed).bytes}
  finally{closeSync(fd)}
}
