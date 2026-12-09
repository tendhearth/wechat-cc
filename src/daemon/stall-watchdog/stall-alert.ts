/**
 * stall-alert.ts — 卡死 / 恢复时跟主人说的话,以及发给谁、记在哪。
 *
 * 文案给最终用户看:不出现 pid、线程、调用栈这类词;技术现场只进日志和事故记录。
 */
import { appendFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { readJsonFile } from '../../lib/read-json-file'

export const STALL_INCIDENTS_FILE = 'stall-incidents.jsonl'

export function formatDuration(ms: number): string {
  const s = Math.max(1, Math.round(ms / 1000))
  if (s < 90) return `${s} 秒`
  return `约 ${Math.round(s / 60)} 分钟`
}

export function stalledText(input: { machine: string; stalledForMs: number; waitingOnFile: boolean; /** 截图那半句(stall-screen.ts),可省。 */ screenNote?: string }): string {
  const head = `「${input.machine}」上的 Tendhearth CC 卡住了,已经 ${formatDuration(input.stalledForMs)}没反应,微信和手机 App 暂时不会回你。`
  const why = input.waitingOnFile
    ? '看起来它在等这台电脑屏幕上的一个系统权限框 —— 到屏幕前点「允许」就会恢复。'
    : '原因还不清楚,现场已经记下来了。'
  return `${head}${why}${input.screenNote ?? ''}恢复了我再告诉你。`
}

export function recoveredText(input: { machine: string; stalledForMs: number }): string {
  return `「${input.machine}」上的 Tendhearth CC 恢复了(刚才卡了${formatDuration(input.stalledForMs)})。`
}

/** 这台电脑给人看的名字:macOS 用「电脑名称」,别的平台用主机名。 */
export function machineName(platform: NodeJS.Platform = process.platform): string {
  if (platform === 'darwin') {
    try {
      const r = spawnSync('/usr/sbin/scutil', ['--get', 'ComputerName'], { encoding: 'utf8', timeout: 3_000, windowsHide: true })
      const name = r.status === 0 ? r.stdout.trim() : ''
      if (name) return name
    } catch { /* fall through */ }
  }
  return hostname().replace(/\.local$/, '')
}

/** 收报警的人:和开机通知同一套 —— access.json 的 admins,没有就 allowFrom。读不到 ⇒ 空。 */
export function alertRecipients(stateDir: string): string[] {
  try {
    const a = readJsonFile<{ admins?: unknown; allowFrom?: unknown }>(join(stateDir, 'access.json'))
    const list = (v: unknown) => Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.length > 0) : []
    const admins = list(a.admins)
    return admins.length ? admins : list(a.allowFrom)
  } catch {
    return []
  }
}

export interface StallIncidentRecord {
  ts: string
  kind: 'stalled' | 'recovered'
  stalledForMs: number
  frames?: string[]
  waitingOnFile?: boolean
  notified: number
  /** 附了几张屏幕截图(送出去的张数)。 */
  screens?: number
}

/** 事故流水:一行一条,看门狗线程自己追加(主线程卡着,不能指望它写)。 */
export function appendStallIncident(stateDir: string, rec: StallIncidentRecord): void {
  try { appendFileSync(join(stateDir, STALL_INCIDENTS_FILE), JSON.stringify(rec) + '\n', { mode: 0o600 }) } catch { /* best-effort */ }
}
