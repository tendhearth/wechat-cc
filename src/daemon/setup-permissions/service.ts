/**
 * 设置时的系统权限(设计稿 docs/superpowers/specs/2026-12-07-hub-watchdog-and-screen-design.md §0 / §3):
 * 屏幕录制 + 三个文件夹,**只在设置时请求一次**,用的时候只做静默检查。
 *
 *   - request():引导页 / `service install` / `wechat-cc permissions request` 经 `POST /v1/permissions/request` 叫它。
 *       · 文件夹:用 daemon 里已有的异步探针(createFsAccessMonitor,读目录在运行时线程池上、带超时,不卡主线程),
 *         第一次读受保护目录时系统弹框;每 ~2 秒再探一次,直到有了答案或到时限(~2 分钟)。
 *       · 屏幕:先起子进程只查;没允许才起子进程请求(弹框),然后每 ~2 秒起一个新子进程查,直到允许或到时限。
 *       · 两样并行;到时限还没答案 ⇒ 记 pending(「待授权」,多半是屏幕前没人)。
 *   - status() / snapshot():存下的结果 + 屏幕的静默检查(子进程 preflight,缓存 ~5 分钟)。**从不弹框**:
 *     文件夹只看上一次探到的(peek),不为了看状态去读目录。
 *
 * 源码版(裸 bun,不在 App 包里)不提供请求:权限会记在 bun 上,不是 Tendhearth CC。非 macOS ⇒ 全部 unsupported。
 * 主线程上只有异步等待;会弹框的调用只出现在子进程里(守卫 screen-access.guard.test.ts)。
 */
import { appBundleRootOf } from '../../lib/app-identity'
import type { FsAccessMonitor, FsAccessReport } from '../../lib/fs-access'
import { SCREEN_CAPTURE_SETTINGS_URL, type ScreenCaptureState } from '../../lib/screen-access'
import type { SetupPermissionsRequestResponseT, SetupPermissionsViewT } from '@wechat-cc/protocol/desktop-api'
import type { ScreenChildRunner } from './screen-child'
import { FOLDER_ITEMS, PERMISSION_ITEMS, readPermissions, writePermissions, type FolderItem, type PermissionItem, type PermissionRecord, type PermissionState, type PermissionsFile } from './store'

export type PermissionsRuntime = 'app' | 'source' | 'unsupported'

export const REQUEST_BUDGET_MS = 120_000
export const POLL_MS = 2_000
export const SCREEN_CHECK_TTL_MS = 5 * 60_000
export const FOLDERS_SETTINGS_URL = 'x-apple.systempreferences:com.apple.preference.security?Privacy_FilesAndFolders'

/** 源码版的提示(只给开发者看;设计稿 §0 第 4 条)。 */
export const SOURCE_MODE_HINT = '这是源码版:系统权限会记在 bun 上,不是 Tendhearth CC。正式使用请装 Tendhearth CC,在它的引导页里授权。'

/** 非 macOS ⇒ unsupported;可执行文件在 `X.app/Contents/MacOS/` 里 ⇒ app;否则 ⇒ source(裸 bun)。 */
export function detectPermissionsRuntime(platform: NodeJS.Platform = process.platform, execPath: string = process.execPath): PermissionsRuntime {
  if (platform !== 'darwin') return 'unsupported'
  return appBundleRootOf(execPath) ? 'app' : 'source'
}

/** 给人看的一句(屏幕那一项)。health / doctor / 桌面共用。 */
export function describeScreenAccess(state: PermissionState, runtime: PermissionsRuntime): string {
  if (runtime === 'unsupported' || state === 'unsupported') return '这台电脑没有屏幕可截'
  if (runtime === 'source') return SOURCE_MODE_HINT
  if (state === 'granted') return '已允许 Tendhearth CC 看屏幕(出问题时给你截图)'
  return '还没允许 Tendhearth CC 看屏幕(出问题时给你截图要用):去 系统设置 › 隐私与安全性 › 屏幕录制,打开 Tendhearth CC'
}

export interface SetupPermissionsDeps {
  stateDir: string
  fsAccess: FsAccessMonitor
  screenChild: ScreenChildRunner
  runtime?: PermissionsRuntime
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  budgetMs?: number
  pollMs?: number
  screenTtlMs?: number
  log?: (tag: string, line: string) => void
}

export interface SetupPermissions {
  readonly runtime: PermissionsRuntime
  /** 不等、不弹框:存下的结果 + 缓存的屏幕检查;缓存过期就在后台再查一次。 */
  snapshot(): SetupPermissionsViewT
  /** 屏幕的静默检查过期了就等它查完(子进程,不弹框),再给结果。 */
  status(): Promise<SetupPermissionsViewT>
  /** 设置时:触发授权框、等结果、记下来。同一时刻只跑一轮(并发的请求拿同一个结果)。 */
  request(items?: readonly PermissionItem[]): Promise<SetupPermissionsRequestResponseT>
}

const defaultSleep = (ms: number) => new Promise<void>(r => { const t = setTimeout(r, ms); (t as { unref?: () => void }).unref?.() })

function folderState(report: FsAccessReport, folder: FolderItem): PermissionState | null {
  const f = report.folders.find(x => x.folder === folder)
  if (!f) return null
  if (f.state === 'ok') return 'granted'
  if (f.state === 'denied') return 'denied'
  if (f.state === 'missing') return 'unsupported'
  return null   // unknown:还没探完 / 在等人点 / 别的错 —— 没有答案
}

export function createSetupPermissions(deps: SetupPermissionsDeps): SetupPermissions {
  const runtime = deps.runtime ?? detectPermissionsRuntime()
  const now = deps.now ?? Date.now
  const sleep = deps.sleep ?? defaultSleep
  const budgetMs = deps.budgetMs ?? REQUEST_BUDGET_MS
  const pollMs = deps.pollMs ?? POLL_MS
  const ttlMs = deps.screenTtlMs ?? SCREEN_CHECK_TTL_MS
  const iso = () => new Date(now()).toISOString()

  // 没有状态目录(只接了一半的测试替身)⇒ 只在内存里记。
  let file: PermissionsFile = deps.stateDir ? readPermissions(deps.stateDir) : { version: 1, items: {} }
  let screenCheckedAt = 0   // 上一次静默检查(成功拿到答案)的时刻,0 = 还没查过
  let screenCheck: Promise<void> | null = null
  let inflight: Promise<SetupPermissionsRequestResponseT> | null = null

  const save = (patch: Partial<Record<PermissionItem, PermissionRecord>>) => {
    file = { version: 1, items: { ...file.items, ...patch } }
    if (!deps.stateDir) return
    try { writePermissions(deps.stateDir, file) }
    catch (err) { deps.log?.('PERMS', `permissions.json write failed: ${err instanceof Error ? err.message : String(err)}`) }
  }

  /** 屏幕的答案 ⇒ 记录里的状态。系统不区分「被拒」和「没人点」,所以屏幕只有 granted / pending(/ unsupported)。 */
  const screenState = (s: ScreenCaptureState): PermissionState => s === 'granted' ? 'granted' : s === 'unsupported' ? 'unsupported' : 'pending'

  /** 静默检查的一个答案 ⇒ 记录(设置时记的 requestedAt 留着)。查不了(unknown)不改。 */
  const noteScreen = (s: ScreenCaptureState): void => {
    if (s === 'unknown') return
    const req = file.items.screen?.requestedAt
    save({ screen: { state: screenState(s), ...(req ? { requestedAt: req } : {}), checkedAt: iso() } })
  }

  const checkScreen = (): Promise<void> => {
    screenCheck ??= deps.screenChild('probe')
      .then(s => { if (s !== 'unknown') screenCheckedAt = now(); noteScreen(s) })
      .catch(() => { /* 查不了就当这次没查 */ })
      .finally(() => { screenCheck = null })
    return screenCheck
  }
  const screenStale = () => runtime === 'app' && now() - screenCheckedAt >= ttlMs

  const entry = (item: PermissionItem): SetupPermissionsViewT['items']['screen'] => {
    if (runtime === 'unsupported') return { state: 'unsupported', ...(file.items[item]?.checkedAt ? { checkedAt: file.items[item]!.checkedAt } : {}) }
    const rec = file.items[item]
    let state: PermissionState = rec?.state ?? 'pending'
    // 文件夹:只看上一次探到的(不为了看状态去读目录),探到了明确答案就以它为准。
    if (item !== 'screen' && runtime === 'app') state = folderState(deps.fsAccess.peek(), item) ?? state
    return { state, ...(rec?.requestedAt ? { requestedAt: rec.requestedAt } : {}), ...(rec?.checkedAt ? { checkedAt: rec.checkedAt } : {}) }
  }

  const view = (): SetupPermissionsViewT => ({
    ok: true,
    runtime,
    items: { screen: entry('screen'), documents: entry('documents'), desktop: entry('desktop'), downloads: entry('downloads') },
    settingsUrls: { screen: SCREEN_CAPTURE_SETTINGS_URL, folders: FOLDERS_SETTINGS_URL },
    ...(runtime === 'source' ? { hint: SOURCE_MODE_HINT } : {}),
  })

  async function requestFolders(folders: readonly FolderItem[], deadline: number, requestedAt: string): Promise<void> {
    let report = await deps.fsAccess.refresh()
    // 只在「系统框在等人点」(探测超时)时接着等;别的错不会因为多等一会儿就有答案。
    const waiting = (r: FsAccessReport) => folders.some(f => r.folders.find(x => x.folder === f)?.waiting === true)
    while (waiting(report) && now() + pollMs < deadline) {
      await sleep(pollMs)
      report = await deps.fsAccess.refresh()
    }
    const checkedAt = iso()
    save(Object.fromEntries(folders.map(f => [f, { state: folderState(report, f) ?? 'pending', requestedAt, checkedAt }])))
  }

  async function requestScreen(deadline: number, requestedAt: string): Promise<void> {
    let s = await deps.screenChild('probe')
    if (s !== 'granted' && s !== 'unsupported') {
      deps.log?.('PERMS', 'asking for screen recording (a system prompt should appear on this Mac)')
      const asked = await deps.screenChild('request')
      if (asked === 'granted') s = 'granted'
      while (s !== 'granted' && now() + pollMs < deadline) {
        await sleep(pollMs)
        s = await deps.screenChild('probe')   // 新进程才看得到新授权
      }
    }
    if (s !== 'unknown') screenCheckedAt = now()
    save({ screen: { state: screenState(s), requestedAt, checkedAt: iso() } })
  }

  async function runRequest(items: readonly PermissionItem[]): Promise<SetupPermissionsRequestResponseT> {
    const requestedAt = iso()
    if (runtime === 'unsupported') {
      save(Object.fromEntries(items.map(i => [i, { state: 'unsupported' as const, requestedAt, checkedAt: requestedAt }])))
      return view()
    }
    const deadline = now() + budgetMs
    const folders = FOLDER_ITEMS.filter(f => items.includes(f))
    deps.log?.('PERMS', `setup request: ${items.join(', ')}`)
    await Promise.all([
      folders.length > 0 ? requestFolders(folders, deadline, requestedAt) : null,
      items.includes('screen') ? requestScreen(deadline, requestedAt) : null,
    ])
    const v = view()
    deps.log?.('PERMS', `setup result: ${items.map(i => `${i}=${v.items[i].state}`).join(' ')}`)
    return v
  }

  return {
    runtime,
    snapshot() {
      if (screenStale()) void checkScreen()
      return view()
    },
    async status() {
      if (screenStale()) await checkScreen()
      return view()
    },
    request(items = PERMISSION_ITEMS) {
      if (runtime === 'source') return Promise.resolve({ ok: false as const, skipped: 'source_mode' as const, runtime: 'source' as const, hint: SOURCE_MODE_HINT })
      const wanted = PERMISSION_ITEMS.filter(i => items.includes(i))
      inflight ??= runRequest(wanted).finally(() => { inflight = null })
      return inflight
    },
  }
}
