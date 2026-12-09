/**
 * 卡死报警附屏幕截图(设计稿 2026-12-07 §2.2 第 2–3 步)。跑在看门狗线程里(stall-worker.ts),不碰主线程的任何东西:
 *
 *   1. 先新起子进程静默查屏幕录制权限(`permissions _probe-screen`;子进程是 daemon 自己的可执行文件,责任进程同一个),
 *      只有允许了才截(daemon/screen/capture.ts —— 全仓唯一起 screencapture 的地方);没允许 ⇒ 报警文字里说去哪打开。
 *   2. 先发文字,再给同一批收件人(主人)发图。图走 sendImageOnce:从磁盘读 token、自己上传,不经过主线程。
 *
 * 截图不交给模型。审计日志 `[SCREEN] capture by=watchdog reason=watchdog files=N`。
 */
import { captureScreensProbeFirst, type ScreencaptureSpawn } from '../screen/capture'
import { stallScreenNote } from '../screen/text'
import type { PermissionsRuntime } from '../setup-permissions/service'
import type { ScreenCaptureState } from '../../lib/screen-access'

/** 看门狗查权限的时限:比设置时短,报警别等太久。 */
export const STALL_SCREEN_PROBE_TIMEOUT_MS = 10_000

/** 看门狗要不要附截图:WECHAT_STALL_SCREEN=0 关;测试进程里没明确打开(=1)就不截 —— 别把开发机的屏幕截进测试目录。 */
export function resolveStallScreen(env: Record<string, string | undefined> = process.env): boolean {
  const raw = env['WECHAT_STALL_SCREEN']
  if (raw === '0') return false
  if (raw === '1') return true
  return !env['VITEST']
}

export interface StallShot {
  state: ScreenCaptureState | 'off'
  files: string[]
  /** 报警文字里关于截图的半句(可能为空)。 */
  note: string
}

export async function captureForStallAlert(deps: {
  enabled: boolean
  stateDir: string
  probe: () => Promise<ScreenCaptureState>
  runtime: PermissionsRuntime
  platform?: NodeJS.Platform
  spawn?: ScreencaptureSpawn
  log?: (tag: string, line: string) => void
}): Promise<StallShot> {
  if (!deps.enabled) return { state: 'off', files: [], note: '' }
  const r = await captureScreensProbeFirst({
    stateDir: deps.stateDir, reason: 'watchdog', by: 'watchdog', probe: deps.probe,
    ...(deps.platform ? { platform: deps.platform } : {}), ...(deps.spawn ? { spawn: deps.spawn } : {}), ...(deps.log ? { log: deps.log } : {}),
  })
  const state: ScreenCaptureState = r.kind === 'captured' ? 'granted' : r.state
  const files = r.kind === 'captured' ? r.files : []
  return { state, files, note: stallScreenNote({ state, files: files.length, runtime: deps.runtime }) }
}

/** 先发文字给每个收件人,文字发成功的人再收图。返回 {notified: 文字送达几人, images: 送出几张}。从不抛。 */
export async function sendStallAlert(input: {
  recipients: readonly string[]
  text: string
  files: readonly string[]
  sendText: (chatId: string, text: string) => Promise<boolean>
  sendImage: (chatId: string, path: string) => Promise<boolean>
}): Promise<{ notified: number; images: number }> {
  let notified = 0, images = 0
  for (const chatId of input.recipients) {
    const ok = await input.sendText(chatId, input.text).catch(() => false)
    if (!ok) continue
    notified++
    for (const f of input.files) if (await input.sendImage(chatId, f).catch(() => false)) images++
  }
  return { notified, images }
}
