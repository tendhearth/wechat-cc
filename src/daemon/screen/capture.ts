/**
 * capture.ts —— 全仓**唯一**起 `screencapture` 的地方(设计稿 docs/superpowers/specs/2026-12-07-hub-watchdog-and-screen-design.md
 * §1.2 / §2.2 第 2 步 / §3.3)。守卫:screencapture.guard.test.ts。
 *
 * 规矩(owner 2026-12-07:用的时候绝不弹权限框):
 *   - 截之前**每次**先新起一个子进程静默查一次屏幕录制权限(`permissions _probe-screen`,只查不问)。不用 daemon 进程里
 *     缓存的答案:授权只对新进程生效,daemon 起来以后才给的授权它自己可能一直看不见;反过来权限过期了(macOS 15 起的
 *     「定期再确认」)缓存也不知道。
 *   - 只有答案是 granted 才起 screencapture;别的一律不截,由调用方只发文字。宁可没有截图,也不在无人值守的机器上碰
 *     可能弹框的路径。
 *   - 全程异步 spawn、每块屏限时,超时杀掉 —— 主线程只异步等,绝不阻塞。
 *
 * 先叫醒显示器(2026-12-08 homes 真机):无人值守的主脑显示器 10 分钟就睡了,睡着时 screencapture 照样退出 0,
 * 但图是全黑的 —— 截了等于没截。所以允许了以后、截之前先起 `caffeinate -u -t 5`(声明「有人在用」,把显示器点亮,
 * 5 秒后自己退出、不改任何设置),等 ~1.5 秒亮起来再截。锁着屏的机器叫醒后看到的是锁屏界面,那也比黑图有用。
 *
 * 多块屏:`-D 1`、`-D 2`… 逐个截,哪一块截不出来(退出码非 0 / 没写出文件)就停,最多 MAX_DISPLAYS 块。这比先跑
 * system_profiler 数屏幕快得多(单屏机器只多起一次进程)。
 *
 * 文件放 `<stateDir>/screens/`(目录 0700、文件 0600),24 小时后由 screens 模块删掉(retention.ts);
 * 不在备份 / 延续包的白名单里(src/lib/backup.ts 只拷白名单)。截图只发给主人私聊,从不交给模型。
 */
import { spawn as nodeSpawn } from 'node:child_process'
import { chmod, mkdir, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { ScreenCaptureState } from '../../lib/screen-access'

export const SCREENS_DIR = 'screens'
export const SCREENCAPTURE_BIN = '/usr/sbin/screencapture'
export const MAX_DISPLAYS = 8
export const CAPTURE_TIMEOUT_MS = 15_000
export const CAFFEINATE_BIN = '/usr/bin/caffeinate'
/** 显示器从睡眠到亮起、能截到内容要等的时间。 */
export const WAKE_SETTLE_MS = 1_500

export type CaptureReason = 'command' | 'watchdog'
export type ScreencaptureSpawn = typeof nodeSpawn

export type CaptureResult =
  /** 允许了、截了;files 为空 ⇒ 一块都没截出来。 */
  | { kind: 'captured'; files: string[] }
  /** 没截:非 macOS(unsupported)、没允许(not_granted)、查不出来(unknown)。 */
  | { kind: 'unavailable'; state: Exclude<ScreenCaptureState, 'granted'> }

export interface CaptureOptions {
  stateDir: string
  reason: CaptureReason
  /** 审计日志里的触发者(主人的 chat id / watchdog)。 */
  by?: string
  /** 新起子进程只查不问(setup-permissions/screen-child.ts 的 probe)。 */
  probe: () => Promise<ScreenCaptureState>
  platform?: NodeJS.Platform
  spawn?: ScreencaptureSpawn
  now?: () => Date
  timeoutMs?: number
  maxDisplays?: number
  /** 截之前把显示器叫醒;缺省 = 起 caffeinate -u 再等 wakeSettleMs。 */
  wake?: () => Promise<void>
  wakeSettleMs?: number
  log?: (tag: string, line: string) => void
}

export function screensDir(stateDir: string): string {
  return join(stateDir, SCREENS_DIR)
}

function stamp(d: Date): string {
  return d.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')
}

/** 起一次 screencapture;退出码 0 ⇒ true。超时杀掉 ⇒ false。从不抛。 */
function runScreencapture(spawn: ScreencaptureSpawn, args: string[], timeoutMs: number): Promise<boolean> {
  return new Promise<boolean>((done) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const finish = (ok: boolean) => { if (!settled) { settled = true; if (timer) clearTimeout(timer); done(ok) } }
    let child: ReturnType<ScreencaptureSpawn>
    try {
      child = spawn(SCREENCAPTURE_BIN, args, { stdio: 'ignore', windowsHide: true })
    } catch { finish(false); return }
    timer = setTimeout(() => { try { child.kill('SIGKILL') } catch { /* 已经走了 */ } finish(false) }, timeoutMs)
    ;(timer as { unref?: () => void }).unref?.()
    child.on('error', () => finish(false))
    child.on('close', (code: number | null) => finish(code === 0))
  })
}

/** 点亮显示器:`caffeinate -u -t 5` 不等它退出(它 5 秒后自己走),只等显示器亮起来。从不抛。 */
export async function wakeDisplay(spawn: ScreencaptureSpawn, settleMs: number = WAKE_SETTLE_MS): Promise<void> {
  try {
    const child = spawn(CAFFEINATE_BIN, ['-u', '-t', '5'], { stdio: 'ignore', windowsHide: true, detached: true })
    child.on('error', () => { /* 没有 caffeinate 就当没叫醒,照截 */ })
    child.unref?.()
  } catch { /* 同上 */ }
  if (settleMs > 0) await new Promise<void>(r => { const t = setTimeout(r, settleMs); (t as { unref?: () => void }).unref?.() })
}

async function nonEmptyFile(path: string): Promise<boolean> {
  try { const st = await stat(path); return st.isFile() && st.size > 0 } catch { return false }
}

/**
 * 先查、再截。返回截出来的文件(一块屏一张,按 -D 的顺序)。从不抛。
 * 每次调用记一行审计:`[SCREEN] capture by=<chat> reason=<command|watchdog> files=N`(没截时带上 screen=<答案>)。
 */
export async function captureScreensProbeFirst(opts: CaptureOptions): Promise<CaptureResult> {
  const by = opts.by ?? opts.reason
  const audit = (files: number, state?: string) =>
    opts.log?.('SCREEN', `capture by=${by} reason=${opts.reason} files=${files}${state ? ` screen=${state}` : ''}`)
  if ((opts.platform ?? process.platform) !== 'darwin') { audit(0, 'unsupported'); return { kind: 'unavailable', state: 'unsupported' } }

  let state: ScreenCaptureState
  try { state = await opts.probe() } catch { state = 'unknown' }
  if (state !== 'granted') { audit(0, state); return { kind: 'unavailable', state } }

  const spawn = opts.spawn ?? nodeSpawn
  const timeoutMs = opts.timeoutMs ?? CAPTURE_TIMEOUT_MS
  const max = opts.maxDisplays ?? MAX_DISPLAYS
  const dir = screensDir(opts.stateDir)
  const files: string[] = []
  await (opts.wake ?? (() => wakeDisplay(spawn, opts.wakeSettleMs)))().catch(() => {})
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 })
    await chmod(dir, 0o700)
    const base = `${stamp((opts.now ?? (() => new Date()))())}-${opts.reason}-${Math.random().toString(36).slice(2, 8)}`
    for (let display = 1; display <= max; display++) {
      const file = join(dir, `${base}-d${display}.png`)
      const ok = await runScreencapture(spawn, ['-x', '-t', 'png', '-D', String(display), file], timeoutMs)
      if (!ok || !(await nonEmptyFile(file))) { await rm(file, { force: true }).catch(() => {}); break }
      await chmod(file, 0o600)
      files.push(file)
    }
  } catch (err) {
    opts.log?.('SCREEN', `capture failed: ${err instanceof Error ? err.message : String(err)}`)
  }
  audit(files.length)
  return { kind: 'captured', files }
}
