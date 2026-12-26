// 对话里的一条:手机的聊天页和桌面的新对话画面(desktop/ThreadPage.tsx)用同一份。
// 附件、失败时的核对 / 重试这些要打开东西的,由各端自己画好放进来;这里不引手机专有的模块,也不引协议包。
import type { ReactNode } from 'react'
import { View } from 'react-native'
import { t, type Lang } from '../i18n'
import type { Bubble } from '../view/chat'
import { hasBubbleText } from '../view/bubble-text'
import { replyProvider } from '../view/reply-speaker'
import { MessageText } from './Markdown'
import { MessageBubble } from './MessageBubble'
import { ReplyProcess } from './ReplyProcess'
import { ReplySpeaker } from './ReplySpeaker'
import { componentAppearance, space } from './tokens'
import { Txt } from './Txt'

// 用户消息用浅底，CC 回复为透明正文；左右与留白区分说话人,文件先于可展开的执行过程。
export function ChatMessage({ b, caption, providers, lang, text = b.text, above, action, attachments, tools, children }: {
  b: Bubble
  /** 来自哪、几点;空 ⇒ 不画。 */
  caption: string
  providers?: readonly { id: string; name: string }[]
  lang: Lang
  /** 画出来的字和存的不一样时(审批查询的回条)。 */
  text?: string
  /** 正文上面 / 正文下面(气泡里)/ 时间旁边。 */
  above?: ReactNode
  action?: ReactNode
  tools?: ReactNode
  attachments?: ReactNode
  /** 没送到时那几句。 */
  children?: ReactNode
}) {
  const appearance = componentAppearance.message
  const me = b.side === 'me'
  const line = caption ? <Txt role="caption" tone="inkSoft">{caption}</Txt> : null
  // 只有附件的回复不画空文字区;过程仍可展开查看。
  return (
    <View testID={`chat-message-${b.key}`} style={{ alignItems: me ? 'flex-end' : 'flex-start', gap: space.xs }}>
      {hasBubbleText(b) ? <MessageBubble testID={me ? 'chat-bubble-me' : 'chat-bubble-cc'} mine={me} failed={b.state === 'failed'}>
        <ReplySpeaker role={b.side} reply={b} providers={providers} />
        {above}
        <MessageText typeRole={me ? appearance.userRole : appearance.replyRole} role={me ? 'user' : 'assistant'} voice={!me && b.speaker !== 'notice' && !replyProvider(b.side, b) ? 'cc' : undefined} text={text} />
        {action}
        {b.truncated ? <Txt role="caption" tone="inkSoft">{t(lang, 'chat.truncated')}</Txt> : null}
      </MessageBubble> : null}
      {!hasBubbleText(b) ? <ReplySpeaker role={b.side} reply={b} providers={providers} showFallback={false} /> : null}
      {attachments}
      {b.originalUnavailable ? <Txt testID="chat-original-unavailable" role="meta" tone="inkSoft" style={{ maxWidth: '88%' }}>{t(lang, 'chat.originalUnavailable')}</Txt> : null}
      {!me && b.narration?.length ? <ReplyProcess lines={b.narration} lang={lang} testID="chat-process" /> : null}
      {tools ? <View style={{ flexDirection: 'row', alignItems: 'center', gap: space.m }}>{line}{tools}</View> : line}
      {children}
    </View>
  )
}
