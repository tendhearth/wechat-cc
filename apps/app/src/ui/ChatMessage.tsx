// 对话里的一条:手机的聊天页和桌面的新对话画面(desktop/ThreadPage.tsx)用同一份。
// 附件、失败时的核对 / 重试这些要打开东西的,由各端自己画好放进来;这里不引手机专有的模块,也不引协议包。
import type { ReactNode } from 'react'
import { View, type ViewProps } from 'react-native'
import { t, type Lang } from '../i18n'
import type { Bubble } from '../view/chat'
import { sessionAgentName } from '../view/agents'
import { hasBubbleText } from '../view/bubble-text'
import { replyProvider } from '../view/reply-speaker'
import { MessageText } from './Markdown'
import { MessageBubble } from './MessageBubble'
import { ReplyProcess } from './ReplyProcess'
import { ReplySpeaker } from './ReplySpeaker'
import { componentAppearance, space } from './tokens'
import { Txt } from './Txt'

// 用户消息用浅底，CC 回复为透明正文；左右与留白区分说话人,文件先于可展开的执行过程。
// 桌面(surface="desktop"):CC 的话认手写字、自己的话认右边的浅底,不再每条写一遍是谁(读屏照样听得到);
// 时间、来源、朗读放在两条之间的空当里,指针移上去或键盘走到才显出来(样式在 desktop/shared-ui.tsx),不占高度。
export function ChatMessage({ b, caption, providers, lang, text = b.text, above, action, attachments, tools, children, surface = 'phone' }: {
  b: Bubble
  surface?: 'phone' | 'desktop'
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
  const me = b.side === 'me', desktop = surface === 'desktop'
  const line = caption ? <Txt role="caption" tone="inkSoft">{caption}</Txt> : null
  const foot = tools ? <View style={{ flexDirection: 'row', alignItems: 'center', gap: space.m }}>{line}{tools}</View> : line
  const provider = replyProvider(b.side, b), notice = !me && b.speaker === 'notice'
  const who = provider ? sessionAgentName(provider, providers?.find(p => p.id === provider)?.name) : t(lang, me ? 'chat.me' : notice ? 'chat.notice' : 'cc.label')
  const group = desktop ? { role: 'group', 'aria-label': who, dataSet: { message: '' } } as unknown as ViewProps : {}
  const quiet = { dataSet: { messageFoot: '' } } as unknown as ViewProps
  // 只有附件的回复不画空文字区;过程仍可展开查看。
  return (
    <View testID={`chat-message-${b.key}`} {...group} style={{ alignItems: me ? 'flex-end' : 'flex-start', gap: desktop ? space.s : space.xs }}>
      {hasBubbleText(b) ? <MessageBubble testID={me ? 'chat-bubble-me' : 'chat-bubble-cc'} mine={me} wide={desktop && !me} failed={b.state === 'failed'}>
        <ReplySpeaker role={b.side} reply={b} providers={providers} showFallback={!desktop} />
        {desktop && notice ? <Txt role="caption" tone="inkSoft">{who}</Txt> : null}
        {above}
        <MessageText typeRole={me ? appearance.userRole : appearance.replyRole} role={me ? 'user' : 'assistant'} voice={!me && !notice && !provider ? 'cc' : undefined} text={text} />
        {action}
        {b.truncated ? <Txt role="caption" tone="inkSoft">{t(lang, 'chat.truncated')}</Txt> : null}
      </MessageBubble> : null}
      {!hasBubbleText(b) ? <ReplySpeaker role={b.side} reply={b} providers={providers} showFallback={false} /> : null}
      {attachments}
      {b.originalUnavailable ? <Txt testID="chat-original-unavailable" role="meta" tone="inkSoft" style={{ maxWidth: '88%' }}>{t(lang, 'chat.originalUnavailable')}</Txt> : null}
      {!me && b.narration?.length ? <ReplyProcess lines={b.narration} lang={lang} testID="chat-process" surface={surface} /> : null}
      {desktop && foot ? <View {...quiet} style={{ position: 'absolute', top: '100%', height: space.xl, justifyContent: 'center', ...(me ? { right: 0 } : { left: 0 }) }}>{foot}</View> : foot}
      {children}
    </View>
  )
}
