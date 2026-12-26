import type { Bubble } from './chat'

/** 一条气泡里有没有文字要画(只有附件的回复不画空气泡)。单独一份:view/chat 带着整个协议包,桌面那个包不能引。 */
export function hasBubbleText(b: Pick<Bubble, 'text' | 'attachments'>): boolean {
  return b.text.trim() !== '' || !b.attachments?.length
}
