// 桌面送给新对话画面的数据和回调。单独一份、没有画面代码:桌面的 modules/shared-thread.js 按它检查类型。
import type { Bubble } from '../view/chat'

/** index:在这条消息的附件里排第几(同一条分成几段时,各段只带自己那几个)。 */
/** 图:取到了 ⇒ 直接画;wanted ⇒ 先占着位置,快滚到时桌面去取;missing ⇒ 取不到,照旧给名字和「打开」。 */
export type ThreadPicture = { src: string; width: number; height: number } | 'wanted' | 'missing'
export type ThreadAttachment = { index: number; picture?: ThreadPicture } & (
  | { kind: 'voice'; text: string }
  | { kind: 'sticker'; label: string; image?: string; canOpen: boolean }
  | { kind: 'file'; name: string; canOpen: boolean; ref?: string })
export type ThreadPart = {
  bubble: Bubble; caption: string; attachments: ThreadAttachment[]
  /** 这一段能朗读;part:第几段(整条 ⇒ 没有)。 */
  speak: boolean; part?: number
  place?: { key: string; name: string }
}
export type ThreadRow = { id: number; day?: string } & (
  | { kind: 'message'; parts: ThreadPart[]; providers: { id: string; name: string }[]; images: string[]; files: { name: string; canOpen: boolean }[] }
  | { kind: 'line'; tone: 'pending' | 'error' | 'system'; text: string }
  /** 交办的事、终端会话:桌面自己画,会跟着状态变,从 slot 里露出来。 */
  | { kind: 'slot' })
export type ThreadActions = {
  openPlace(key: string): void
  openImage(id: number, index: number): void
  openLocalFile(id: number, index: number): void
  openAttachment(id: number, index: number): void
  playVoice(id: number, index: number): void
  reveal(ref: string): void
  speak(id: number, part?: number): void
  /** 复制原文(Markdown 照旧);没复制成 ⇒ false。 */
  copy(id: number, part?: number): Promise<boolean>
}

/** mountThread 要桌面给的全部。 */
export type DesktopThreadSource = ThreadActions & {
  /** 正文里的外部链接:桌面的窗口开不了新窗口,交给它转系统浏览器。 */
  openLink(url: string): void
  failed(error: unknown): void
}
