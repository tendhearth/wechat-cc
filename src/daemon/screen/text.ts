/**
 * 截屏相关跟主人说的话。给最终用户看:不出现内部术语(进程、权限名的英文、运行时的名字)。
 * 「没允许」那句跟 doctor / 健康页同一份(setup-permissions/service.ts 的 describeScreenAccess)。
 */
import { describeScreenAccess, type PermissionsRuntime } from '../setup-permissions/service'
import type { ScreenCaptureState } from '../../lib/screen-access'

export const NO_SCREEN_TEXT = '这台机器没有屏幕可截'
export const GROUP_REFUSAL_TEXT = '截图只在私聊里给'
export const CAPTURE_FAILED_TEXT = '这次没截到屏幕,稍后再试一次。'
export const SEND_FAILED_TEXT = '屏幕截到了,但图片没发出去,稍后再试一次。'
const UNKNOWN_TEXT = '这次没能确认这台电脑让不让 Tendhearth CC 看屏幕,所以没截。稍后再试一次;一直这样的话,去 系统设置 › 隐私与安全性 › 屏幕录制,看看 Tendhearth CC 是不是打开了。'

/** 没截时回主人的那句(按需截图)。 */
export function screenUnavailableText(state: Exclude<ScreenCaptureState, 'granted'>, runtime: PermissionsRuntime): string {
  if (state === 'unsupported' || runtime === 'unsupported') return NO_SCREEN_TEXT
  if (state === 'unknown') return UNKNOWN_TEXT
  return `截不了屏:${describeScreenAccess('pending', runtime)}。`
}

/** 卡死报警里关于截图的那半句:有图 ⇒「截图见下」;没允许 ⇒ 告诉去哪打开;非 macOS / 关掉 ⇒ 不提。 */
export function stallScreenNote(input: { state: ScreenCaptureState | 'off'; files: number; runtime: PermissionsRuntime }): string {
  if (input.state === 'off' || input.state === 'unsupported' || input.runtime === 'unsupported') return ''
  if (input.state === 'granted') return input.files > 0 ? '这台电脑现在的屏幕截图见下。' : '(这次没截到屏幕。)'
  if (input.state === 'unknown') return '(这次没截到屏幕。)'
  return `(没附截图:${describeScreenAccess('pending', input.runtime)}。)`
}

const pad = (n: number) => String(n).padStart(2, '0')

/** 截图前那一行:机器名、时间(本机时区)、几块屏。 */
export function screenCaptionText(machine: string, at: Date, count: number): string {
  const when = `${at.getMonth() + 1}月${at.getDate()}日 ${pad(at.getHours())}:${pad(at.getMinutes())}:${pad(at.getSeconds())}`
  return `「${machine}」现在的屏幕(${when} 截的${count > 1 ? `,共 ${count} 块屏` : ''}):`
}
