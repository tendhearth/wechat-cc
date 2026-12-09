/**
 * fs-access.ts — daemon 自己能不能读主人的文件夹(macOS TCC)。
 *
 * WHY(2026-09-04):权限缺失的失败方式是**静默的**。daemon 读 ~/Documents 拿到
 * EPERM,记一行日志,主人在微信里看到的是「读不到那个文件」或者干脆一句
 * 编出来的回答 —— 没有任何地方说「系统没给我权限」。今晚 owner 和我都撞了
 * 同一堵墙。
 *
 * 这个探针**在 daemon 进程里**跑:权限记在责任进程上,CLI(终端里)能读不
 * 代表 daemon 能读。结果进 /v1/health、doctor、桌面「此刻」页。
 *
 * 顺带:LaunchAgent 起的 daemon 第一次读受保护目录会触发系统弹框(如果它的
 * 责任进程有 Info.plist 用途说明,见 apps/desktop/src-tauri/Info.plist)——
 * 所以这个探针也是引导页「授权文件访问」按钮背后的动作。
 *
 * 但弹框期间那次 readdir 会**一直等到有人点**(2026-12-07 homes 真机:launchd 起的 bun,
 * fs_usage 实测 `openat ~/Documents` 卡 43.9 秒,SIGTERM 才以 EINTR 返回)。同步版放在
 * daemon 主线程上,一次 /v1/health 就把整个 daemon 冻住:微信轮询、中继隧道、内部 API 全停。
 * 所以 daemon 里只用 createFsAccessMonitor(异步、带超时、卡住的那次不重复发);
 * 同步的 probeFsAccess 只给前台 CLI(doctor)用 —— 那边弹框就在主人眼前。
 */
import { closeSync, openSync, readdirSync, promises as fsPromises } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export type FolderKey = 'documents' | 'desktop' | 'downloads'

export interface FolderAccess {
  folder: FolderKey
  path: string
  /** 'ok' 能列目录;'denied' EPERM(TCC);'missing' 目录不存在;'unknown' 别的错。 */
  state: 'ok' | 'denied' | 'missing' | 'unknown'
  error?: string
  /** 限时内没返回:多半是系统权限框正弹着、等人在这台电脑上点(state 仍是 unknown)。 */
  waiting?: true
}

export interface FsAccessReport {
  platform: NodeJS.Platform
  /** 非 macOS 上没有 TCC,一律 ok —— 但仍然真的去列一次目录,别假装。 */
  folders: FolderAccess[]
  /** 任一受保护目录 denied ⇒ true。 */
  anyDenied: boolean
  /** 任一目录的探测卡在系统权限框上、等人点 ⇒ true。 */
  anyWaiting: boolean
  /** 系统设置里对应的面板(macOS 13+ 的 deep link)。 */
  settingsUrl: string
}

const FOLDERS: Record<FolderKey, string> = { documents: 'Documents', desktop: 'Desktop', downloads: 'Downloads' }

/** 一条 readdir 的结果分类。EPERM 是 TCC 的签名;ENOENT 是目录不在。 */
export function classifyFsError(err: unknown): FolderAccess['state'] {
  const code = (err as { code?: string } | null)?.code
  if (code === 'EPERM' || code === 'EACCES') return 'denied'
  if (code === 'ENOENT') return 'missing'
  return 'unknown'
}

const FOLDER_KEYS = Object.keys(FOLDERS) as FolderKey[]
const errorText = (err: unknown) => err instanceof Error ? err.message : String(err)

function fsAccessReport(platform: NodeJS.Platform, folders: FolderAccess[]): FsAccessReport {
  return {
    platform,
    folders,
    anyDenied: folders.some(f => f.state === 'denied'),
    anyWaiting: folders.some(f => f.waiting === true),
    settingsUrl: 'x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles',
  }
}

/** 同步探针:只给前台 CLI 用(见文件头)。daemon 里用 createFsAccessMonitor。 */
export function probeFsAccess(opts: { home?: string; platform?: NodeJS.Platform; readdir?: (p: string) => unknown } = {}): FsAccessReport {
  const home = opts.home ?? homedir()
  const platform = opts.platform ?? process.platform
  const readdir = opts.readdir ?? ((p: string) => readdirSync(p))
  const folders: FolderAccess[] = FOLDER_KEYS.map(folder => {
    const path = join(home, FOLDERS[folder])
    try { readdir(path); return { folder, path, state: 'ok' as const } }
    catch (err) { return { folder, path, state: classifyFsError(err), error: errorText(err) } }
  })
  return fsAccessReport(platform, folders)
}

export const FS_PROBE_TIMEOUT_MS = 3_000

export interface FsAccessMonitor {
  /** 上一次探完的结果(还没探完 ⇒ 各目录 unknown),同时在后台再探一次。从不等、从不卡调用方。 */
  snapshot(): FsAccessReport
  /** 探一次,等它出结果(最多 timeoutMs;卡住的目录记 unknown)。 */
  refresh(): Promise<FsAccessReport>
  /** 上一次探完的结果,**不**触发新的探测(读目录可能弹框:只想看看的地方用它)。 */
  peek(): FsAccessReport
}

/**
 * daemon 用的文件夹权限探针:异步 readdir(跑在运行时的线程池上,不在主线程),每个目录限时
 * timeoutMs,超时记 unknown 并写明原因。某个目录的 readdir 还没返回(多半是系统权限框在等人点)
 * 时,下一次探测复用那一次,不会再发一个 —— 线程池里最多卡住三个线程,不会越积越多。
 */
export function createFsAccessMonitor(opts: { home?: string; platform?: NodeJS.Platform; readdir?: (p: string) => Promise<unknown>; timeoutMs?: number } = {}): FsAccessMonitor {
  const home = opts.home ?? homedir()
  const platform = opts.platform ?? process.platform
  const readdir = opts.readdir ?? ((p: string) => fsPromises.readdir(p))
  const timeoutMs = opts.timeoutMs ?? FS_PROBE_TIMEOUT_MS
  const unsettled = new Map<string, Promise<FolderAccess>>()
  let inflight: Promise<FsAccessReport> | null = null
  let last = fsAccessReport(platform, FOLDER_KEYS.map(folder => ({ folder, path: join(home, FOLDERS[folder]), state: 'unknown' as const, error: '还没探完' })))

  const probeFolder = (folder: FolderKey): Promise<FolderAccess> => {
    const path = join(home, FOLDERS[folder])
    let attempt = unsettled.get(path)
    if (!attempt) {
      attempt = Promise.resolve()
        .then(() => readdir(path))
        .then((): FolderAccess => ({ folder, path, state: 'ok' }), (err): FolderAccess => ({ folder, path, state: classifyFsError(err), error: errorText(err) }))
        .finally(() => { unsettled.delete(path) })
      unsettled.set(path, attempt)
    }
    const pending = attempt
    return new Promise<FolderAccess>(resolve => {
      const timer = setTimeout(() => resolve({ folder, path, state: 'unknown', waiting: true, error: `${timeoutMs}ms 内没返回(多半是系统权限框在等人点)` }), timeoutMs)
      ;(timer as { unref?: () => void }).unref?.()
      void pending.then(r => { clearTimeout(timer); resolve(r) })
    })
  }

  const refresh = (): Promise<FsAccessReport> => {
    inflight ??= Promise.all(FOLDER_KEYS.map(probeFolder))
      .then(folders => (last = fsAccessReport(platform, folders)))
      .finally(() => { inflight = null })
    return inflight
  }

  return { snapshot: () => { void refresh(); return last }, refresh, peek: () => last }
}

/** 给人看的一句。 */
export function describeFsAccess(r: FsAccessReport): string {
  const denied = r.folders.filter(f => f.state === 'denied').map(f => FOLDERS[f.folder])
  if (denied.length === 0) {
    const waiting = r.folders.filter(f => f.waiting).map(f => FOLDERS[f.folder])
    if (waiting.length > 0) return `Tendhearth CC 在等这台电脑上有人点「允许」(想读「${waiting.join('」「')}」)—— 点完就好,不用重启`
    if (r.folders.some(f => f.state === 'unknown')) return '文件访问还在检查'
    return '文件访问正常'
  }
  return `系统没给 Tendhearth CC 读「${denied.join('」「')}」的权限 —— 去 系统设置 › 隐私与安全性 › 完全磁盘访问 勾上 Tendhearth CC,然后重启 Tendhearth CC`
}

/**
 * 完全磁盘访问(FDA)探针 —— **不会弹框**。
 *
 * WHY(2026-10-04 真机):主人两天里被弹了 18 次「"wechat-cc" 想访问其他 App 的数据」
 * (kTCCServiceSystemPolicyAppData)。统一日志里的证据链:
 *   - 访问者是 daemon 每 5 分钟(以及开机第 1 秒)跑的 wxvault `sync.py --changed-only`
 *     (Xcode 的 python3,责任进程记在 com.tendhearth.wechat-cc 头上),读的是微信的
 *     容器 ~/Library/Containers/com.tencent.xinWeChat/。
 *   - tccd 先查 FDA:「Failed to match existing code requirement for subject
 *     com.tendhearth.wechat-cc and service kTCCServiceSystemPolicyAllFiles」——
 *     系统设置里那个 FDA 勾是 09-28 换 Developer ID 签名**之前**(ad-hoc,cdhash 当指定
 *     要求)勾的,对现在的签名不算数。
 *   - 于是落到「访问其他 App 的数据」这一档,它的「允许」是**按进程会话**记的
 *     (「Session scoped auth is invalid for client」):daemon 一重启就作废,再弹。
 *
 * 所以后台(无人值守)碰别的 App 的容器之前,先用这个探针问一句「有没有 FDA」:
 * 打开 TCC 自己的数据库只受 FDA 管,没有 FDA 时是**静默**的 EPERM,不弹任何框
 * (macOS 上探测 FDA 的通用做法;真机上 sqlite3 打开它被拒时 tccd 没有 PROMPTING)。
 * 没有 FDA ⇒ 后台不去碰,改在 health / doctor 里告诉主人去重新勾一次。
 *
 * 返回 null:非 macOS,或者结果说明不了问题(文件不在等)—— 调用方当「不知道」处理。
 */
export function hasFullDiskAccess(opts: { home?: string; platform?: NodeJS.Platform; open?: (p: string) => void } = {}): boolean | null {
  const platform = opts.platform ?? process.platform
  if (platform !== 'darwin') return null
  const path = join(opts.home ?? homedir(), 'Library', 'Application Support', 'com.apple.TCC', 'TCC.db')
  const open = opts.open ?? ((p: string) => { closeSync(openSync(p, 'r')) })
  try { open(path); return true }
  catch (err) { return classifyFsError(err) === 'denied' ? false : null }
}

/** 没有 FDA 时给主人的一句话(health / doctor / 日志共用)。 */
export const FDA_MISSING_HINT =
  '微信聊天记录的后台同步暂停了:系统没给 Tendhearth CC「完全磁盘访问」(或者那个勾是旧签名时勾的,对现在的版本不算数)。' +
  '去 系统设置 › 隐私与安全性 › 完全磁盘访问,把 Tendhearth CC 先用「−」删掉、再用「+」从「应用程序」里重新加入 Tendhearth CC 并打开,然后重启 Tendhearth CC。' +
  '只需做一次;之后不会再弹「想访问其他 App 的数据」。'
