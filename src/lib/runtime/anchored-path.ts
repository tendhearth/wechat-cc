import {closeSync, constants, fstatSync, lstatSync, openSync, type BigIntStats} from 'node:fs'
import {isAbsolute, join, parse} from 'node:path'

/**
 * anchored-path.ts — 工作台和持续目标共用的纯 JS 锚定路径操作。
 *
 * 之前这三处靠 原生 openat / mkdirat / unlinkat(每一级都从上一级的目录描述符打开,
 * 路径检查与打开之间没有缝)。代价是:Windows 整个没有、macOS 上 TinyCC 要 Xcode CLT 许可、
 * 出了问题只能靠人查 Bun 的怪癖(2026-09-16 定案换掉,见 docs/cc-workbench.md 修订记录)。
 *
 * 威胁模型(2026-10-01 owner 定案,全文见 docs/reference/workbench-file-guard.md):
 *   防的是 agent / 用户的失误与项目里的路径把戏 —— `..`、任何一级指出去的链接(含 Windows junction)、
 *   大小写 / Unicode 归一化别名、Windows 的 ADS 与尾点别名。
 *   **不防**与我们并发、专挑两次 lstat 之间换目录的恶意本机进程:它已经有用户的全部权限。
 *   下面的"先开再核"能顺带抓住大部分换法,抓不住的(硬链接、挂载点)与接受的残留
 *   在那份文档里逐条写明、由 anchored-fs.threat-model.test.ts 钉住。
 *
 * 这里的做法是 **先开再核**,而不是"先查再开":
 *   1. 开之前按路径逐级 lstat,任何一级是链接就拒(拦住明摆着的越界)。
 *   2. 用 O_NOFOLLOW(有的平台)打开叶子,拿到描述符。
 *   3. **拿到描述符之后**再逐级 lstat 一遍,并核对 fstat(fd) 与 lstat(叶子) 的 (dev, ino) 一致。
 * 第 3 步是关键:我们读写的是那个描述符;核对证明"此刻这条不含链接的路径指向的就是这个文件"。
 * 攻击者要骗过它,得让一条不含链接的路径解析到项目之外的文件 —— 只剩硬链接和挂载点这两条
 * 老路,而 openat 方案对它们同样无能为力(API 文件那边另外用 nlink === 1 拦硬链接)。
 *
 * 用法上的一条规矩:**base 是锚点,base 自己的祖先不核**(要核用 verifyFromFilesystemRoot)。
 * 所以 base 应当是项目 / 状态目录本身,而不是 mkdirAnchored 交回来的深层路径 —— 从深层路径
 * 打开,打开后的复核就看不见中间那几级(2026-10-01 之前附件落盘就是这么写的)。
 *
 * 每个平台差异都写在用到的地方;win32 没有 O_NOFOLLOW / O_NONBLOCK,靠 lstat 前后核对。
 */

const FLAGS = constants as unknown as Record<string, number | undefined>
export const O_NOFOLLOW = FLAGS.O_NOFOLLOW ?? 0
export const O_NONBLOCK = FLAGS.O_NONBLOCK ?? 0
const O_CLOEXEC = FLAGS.O_CLOEXEC ?? 0

export interface FileIdentity { dev: bigint; ino: bigint }
export const sameFile = (a: FileIdentity, b: FileIdentity): boolean => a.dev === b.dev && a.ino === b.ino

const WIN32 = process.platform === 'win32'
/**
 * 路径里的一级名字。空、`.`、`..`、分隔符、NUL 一律拒;win32 上再拒 `:`(ADS:`f.txt:hidden`
 * 是同一个文件的另一条数据流)和尾部的点 / 空格(Win32 归一化会把 `docs.` 当成 `docs`)。
 */
export function isPlainPart(part: string): boolean {
  if (!part || part === '.' || part === '..' || /[\\/\0]/.test(part)) return false
  if (WIN32 && (part.includes(':') || /[. ]$/.test(part))) return false
  return true
}
/** 锚点必须是绝对路径,且不含 `.` / `..` 段:`<root>/link/..` 内核会先跟进 link,path.join 却按字面消掉。 */
function plainBase(base: string): boolean {
  return isAbsolute(base) && !base.split(/[\\/]/).some(segment => segment === '.' || segment === '..')
}

/** lstat,且不许是链接;任何失败都归到调用方的错误码,不泄漏系统路径。 */
export function lstatNoLink(path: string, error: string): BigIntStats {
  let stat: BigIntStats
  try { stat = lstatSync(path, {bigint: true}) } catch { throw new Error(error) }
  if (stat.isSymbolicLink()) throw new Error(error)
  return stat
}

/**
 * 从 base 起逐级核对 parts:base 与每一级中间目录都得是"真目录"(非链接),叶子不许是链接。
 * 返回叶子的路径与 lstat。`leafDirectory` 要求叶子也是目录。
 */
export function verifyChain(base: string, parts: readonly string[], error: string, opts: {leafDirectory?: boolean; directories?: readonly FileIdentity[]} = {}): {path: string; stat: BigIntStats} {
  if (!plainBase(base)) throw new Error(error)
  const check = (path: string, depth: number, directory: boolean) => {
    const stat = lstatNoLink(path, error)
    const expected = opts.directories?.[depth]
    if ((directory || expected) && !stat.isDirectory()) throw new Error(error)
    if (expected && !sameFile(expected, stat)) throw new Error(error)
    return stat
  }
  let cursor = base
  let stat = check(cursor, 0, true)
  parts.forEach((part, index) => {
    if (!isPlainPart(part)) throw new Error(error)
    cursor = join(cursor, part)
    stat = check(cursor, index + 1, index < parts.length - 1 || opts.leafDirectory === true)
  })
  return {path: cursor, stat}
}

/** 从文件系统根开始核对:项目目录的每一个祖先都不能是链接(API 文件那边的要求)。 */
export function verifyFromFilesystemRoot(directory: string, error: string): {path: string; stat: BigIntStats} {
  if (!plainBase(directory)) throw new Error(error)
  const {root} = parse(directory)
  const parts = directory.slice(root.length).split(/[\\/]/).filter(Boolean)
  return verifyChain(root, parts, error, {leafDirectory: true})
}

/** 拿到描述符之后再核一遍链路,并证明描述符就是这条路径此刻指向的文件。 */
export function verifyOpened(fd: number, base: string, parts: readonly string[], error: string, directories?: readonly FileIdentity[]): BigIntStats {
  const {stat} = verifyChain(base, parts, error, {directories})
  const opened = fstatSync(fd, {bigint: true})
  if (!sameFile(opened, stat)) throw new Error(error)
  return opened
}

/**
 * 锚定地打开 base 下 parts 指向的文件。带 O_CREAT 时叶子可以尚不存在(只核对目录链);
 * 否则整条链先核一遍。打开后一律再核(见文件头)。失败统一抛 error。
 */
export function openAnchored(base: string, parts: readonly string[], flags: number, mode: number, error: string): number {
  if (parts.length === 0) throw new Error(error)
  const creating = (flags & constants.O_CREAT) !== 0
  const {path: directory} = verifyChain(base, parts.slice(0, -1), error, {leafDirectory: true})
  if (!creating) verifyChain(base, parts, error)
  let fd: number
  try { fd = openSync(join(directory, parts.at(-1)!), flags | O_NOFOLLOW | O_CLOEXEC, mode) } catch { throw new Error(error) }
  try { verifyOpened(fd, base, parts, error) } catch (verifyError) { closeSync(fd); throw verifyError }
  return fd
}
