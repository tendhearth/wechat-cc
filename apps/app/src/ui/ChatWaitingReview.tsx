import { useMemo } from 'react'
import { DEMO_CHAT_REPLY_MS, makeDemoBackend } from '../backend/demo'
import { useLang } from '../i18n/useLang'
import { OfflineReviewProvider } from '../state/BackendProvider'
import Chat from './ConversationScreen'

/** CC 正在答一句、答得很慢:真的对话页上接着说、拿回来改。不配对、不联网、不调模型。 */
export function ChatWaitingReview() {
  const lang = useLang()
  const backend = useMemo(() => {
    // 测试机忙的时候点一下要五六秒:走到第二次发出去用了 30 多秒,所以留足一分钟
    const slow = ((fn: () => void, ms: number) => setTimeout(fn, ms === DEMO_CHAT_REPLY_MS ? 60_000 : ms)) as typeof setTimeout
    const demo = makeDemoBackend({ lang, setTimeout: slow })
    void demo.chatSay('Weekend plans?', 'demo-first')
    return demo
  }, [lang])
  return <OfflineReviewProvider backend={backend} lang={lang}><Chat /></OfflineReviewProvider>
}
