/**
 * 主人说「截个屏」/「看看屏幕」/「/屏幕」⇒ 截主脑这台电脑的屏幕,发回主人私聊(设计稿 2026-12-07 §1)。
 *
 * 只走管理命令那条路(admin-commands.ts 的 screen 行,只有主人、只在私聊;群里由那一行先拒掉),**不经过模型**:
 * 截图不进对话上下文、不交给任何 LLM,发出去也不报给媒体镜像(不进 App 的消息库)。
 * 截之前先新起子进程静默查权限(capture.ts);没允许 ⇒ 只回一句话,告诉主人去哪打开。
 * 全程异步(子进程、上传都限时),主线程不阻塞。
 */
import { execFile } from 'node:child_process'
import { hostname } from 'node:os'
import type { ScreenCaptureState } from '../../lib/screen-access'
import { detectPermissionsRuntime, type PermissionsRuntime } from '../setup-permissions/service'
import { captureScreensProbeFirst, type ScreencaptureSpawn } from './capture'
import { CAPTURE_FAILED_TEXT, screenCaptionText, screenUnavailableText, SEND_FAILED_TEXT } from './text'

export interface ScreenCommandDeps {
  stateDir: string
  /** 新起子进程只查不问(makeScreenChildRunner()('probe'))。 */
  probe: () => Promise<ScreenCaptureState>
  /** 发一张图到这个 chat(微信经 CDN 上传);失败抛错。 */
  sendImage: (chatId: string, path: string) => Promise<void>
  sendText: (chatId: string, text: string) => Promise<unknown>
  log: (tag: string, line: string) => void
  platform?: NodeJS.Platform
  runtime?: PermissionsRuntime
  machineName?: () => Promise<string>
  now?: () => Date
  spawn?: ScreencaptureSpawn
}

export interface ScreenCommand {
  /** 截屏并发给 chatId(调用方已确认是主人私聊)。从不抛。 */
  capture(chatId: string): Promise<void>
}

/** 这台电脑给人看的名字(macOS「电脑名称」),异步、限时;拿不到用主机名。 */
export function machineNameAsync(platform: NodeJS.Platform = process.platform): Promise<string> {
  const fallback = hostname().replace(/\.local$/, '')
  if (platform !== 'darwin') return Promise.resolve(fallback)
  return new Promise((done) => {
    try {
      execFile('/usr/sbin/scutil', ['--get', 'ComputerName'], { timeout: 3_000, encoding: 'utf8', windowsHide: true }, (err, out) => {
        done(!err && out.trim() ? out.trim() : fallback)
      })
    } catch { done(fallback) }
  })
}

export function makeScreenCommand(deps: ScreenCommandDeps): ScreenCommand {
  const platform = deps.platform ?? process.platform
  const say = (chatId: string, text: string) => deps.sendText(chatId, text).then(() => {}, () => {})
  return {
    async capture(chatId) {
      const runtime = deps.runtime ?? detectPermissionsRuntime(platform)
      const r = await captureScreensProbeFirst({
        stateDir: deps.stateDir, reason: 'command', by: chatId, probe: deps.probe, platform, log: deps.log,
        ...(deps.now ? { now: deps.now } : {}), ...(deps.spawn ? { spawn: deps.spawn } : {}),
      })
      if (r.kind === 'unavailable') { await say(chatId, screenUnavailableText(r.state, runtime)); return }
      if (r.files.length === 0) { await say(chatId, CAPTURE_FAILED_TEXT); return }
      const machine = await (deps.machineName ?? (() => machineNameAsync(platform)))()
      await say(chatId, screenCaptionText(machine, (deps.now ?? (() => new Date()))(), r.files.length))
      let sent = 0
      for (const file of r.files) {
        try { await deps.sendImage(chatId, file); sent++ }
        catch (err) { deps.log('SCREEN', `send to ${chatId} failed: ${err instanceof Error ? err.message : String(err)}`) }
      }
      if (sent === 0) await say(chatId, SEND_FAILED_TEXT)
    },
  }
}
