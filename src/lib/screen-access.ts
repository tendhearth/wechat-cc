/**
 * screen-access.ts —— 「屏幕录制」权限(设计稿 docs/superpowers/specs/2026-12-07-hub-watchdog-and-screen-design.md §0 / §3)。
 *
 * 两个入口,性质完全不同:
 *   - checkScreenCaptureSilent():只查不问(CGPreflightScreenCaptureAccess),**从不弹框**,运行时随便用。
 *   - requestScreenCapture():会弹「Tendhearth CC 想录制这台电脑的屏幕」。**只许在设置时、在子进程里**调 ——
 *     唯一的调用方是隐藏子命令 `wechat-cc permissions _request-screen`(src/cli/commands/permissions.ts),
 *     由 daemon 派生(子进程继承 daemon 的责任进程,框上写的是 Tendhearth CC)。daemon 自己绝不 import 它:
 *     2026-12-07 主脑的主线程卡在权限框上整台停摆。守卫:screen-access.guard.test.ts。
 *
 * 一个坑:屏幕录制的授权一般只对**新起的进程**生效,同一个进程里再查 preflight 可能一直是旧答案。
 * 所以 daemon 要新鲜的结果就起一个新子进程查(`permissions _probe-screen`),不在自己进程里查。
 *
 * 非 macOS ⇒ 'unsupported';FFI 加载失败(Node 运行时、系统太老)⇒ 'unknown'。都不抛。
 */
import { openNativeBoolFunctions } from './runtime/native-bool'

/** granted:已允许;not_granted:没允许(没问过 / 被拒 / 没点 —— 系统不区分);unsupported:非 macOS;unknown:查不了。 */
export type ScreenCaptureState = 'granted' | 'not_granted' | 'unsupported' | 'unknown'
export const SCREEN_CAPTURE_STATES: readonly ScreenCaptureState[] = ['granted', 'not_granted', 'unsupported', 'unknown']

/** 系统设置 › 隐私与安全性 › 屏幕录制。 */
export const SCREEN_CAPTURE_SETTINGS_URL = 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture'

const CORE_GRAPHICS = '/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics'
const PREFLIGHT = 'CGPreflightScreenCaptureAccess'
const REQUEST = 'CGRequestScreenCaptureAccess'

export interface ScreenCaptureApi {
  /** 只查不问。 */
  preflight(): boolean
  /** 可能弹框。 */
  request(): boolean
  close?(): void
}
export type LoadScreenCaptureApi = () => Promise<ScreenCaptureApi>

/** 真的去 dlopen CoreGraphics(只在 macOS 上、真要查的时候)。 */
export const defaultLoadScreenCaptureApi: LoadScreenCaptureApi = async () => {
  const lib = await openNativeBoolFunctions(CORE_GRAPHICS, [PREFLIGHT, REQUEST])
  return { preflight: () => lib.call(PREFLIGHT), request: () => lib.call(REQUEST), close: () => lib.close() }
}

export interface ScreenAccessOptions {
  platform?: NodeJS.Platform
  load?: LoadScreenCaptureApi
}

async function withApi(opts: ScreenAccessOptions, use: (api: ScreenCaptureApi) => boolean): Promise<ScreenCaptureState> {
  if ((opts.platform ?? process.platform) !== 'darwin') return 'unsupported'
  const load = opts.load ?? defaultLoadScreenCaptureApi
  let api: ScreenCaptureApi | null = null
  try {
    api = await load()
    return use(api) ? 'granted' : 'not_granted'
  } catch {
    return 'unknown'
  } finally {
    try { api?.close?.() } catch { /* 关不掉也不影响结果 */ }
  }
}

/** 只查不问,从不弹框。注意同一进程里授权后可能仍是旧答案(见文件头)。 */
export function checkScreenCaptureSilent(opts: ScreenAccessOptions = {}): Promise<ScreenCaptureState> {
  return withApi(opts, api => api.preflight())
}

/**
 * 请求屏幕录制权限 —— **会弹框**。只给设置时的隐藏子命令用(见文件头);已经允许过就不再问。
 * 返回的是这一刻的答案:多半是 not_granted(框刚弹出来,人还没点),要等结果得另起进程再查。
 */
export function requestScreenCapture(opts: ScreenAccessOptions = {}): Promise<ScreenCaptureState> {
  return withApi(opts, api => api.preflight() || api.request())
}
