import { useEffect, useState } from 'react'
import { Image, View } from 'react-native'
import type { MemoryPortraitViewT } from '@wechat-cc/protocol/desktop-api'
import { t } from '../i18n'
import { useLang } from '../i18n/useLang'
import { Button } from '../ui/Button'
import { space } from '../ui/tokens'
import { Txt } from '../ui/Txt'
import { relAgo } from '../view/ago'

const SIZE = 240
const POLL_MS = 4_000

const GROUP = {
  traits: { zh: '你是怎样的人', en: 'What you’re like' },
  preferences: { zh: '怎么和你相处', en: 'How to work with you' },
  rememberedEvents: { zh: '记住的事', en: 'What it remembers' },
} as const

/** CC 眼中的主人:小像、写下来的几段、更新。更新在家里那台后台跑,开着这一块就隔几秒看一眼好了没有。 */
export function Portrait({ view, reload, onUpdate }: { view: MemoryPortraitViewT; reload(): Promise<unknown>; onUpdate(): Promise<unknown> }) {
  const lang = useLang(), zh = lang === 'zh-Hans'
  const [asking, setAsking] = useState(false), [unsent, setUnsent] = useState(false)
  const { words } = view, busy = asking || view.updating
  useEffect(() => {
    if (!view.updating) return
    const timer = setInterval(() => { void reload() }, POLL_MS)
    return () => clearInterval(timer)
  }, [view.updating, reload])
  const update = async () => {
    setAsking(true); setUnsent(false)
    try { await onUpdate(); await reload() } catch { setUnsent(true) } finally { setAsking(false) }
  }
  const state = view.updating ? (zh ? '正在更新。关掉这一页也会继续。' : 'Updating. It keeps going if you leave this page.')
    : unsent ? (zh ? '没有送到，稍后再试。' : 'That didn’t go through. Try again later.')
    : view.failed === 'not_enough' ? (zh ? 'CC 记得的还不够多，先聊一阵再来。' : 'CC doesn’t remember enough yet. Come back after a few more chats.')
    : view.failed ? (zh ? '这次没有更新成，还是原来那份。' : 'The update didn’t work. This is still the earlier one.')
    : words?.stale ? (zh ? '你改正过一些记忆，这份还是改之前写的。' : 'You corrected some memories after this was written.')
    : !words ? (zh ? '还没有写过。' : 'Nothing written yet.') : null
  const at = words?.at ? Date.parse(words.at) : NaN
  return (
    <View testID="memory-portrait" style={{ gap: space.l }}>
      {view.svg ? <Image accessibilityLabel={t(lang, 'portrait.caption')} source={{ uri: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(view.svg)}` }} style={{ width: SIZE, height: SIZE }} resizeMode="contain" /> : null}
      {words ? <View testID="memory-portrait-words" style={{ gap: space.l }}>
        {words.insight ? <Txt role="bubble" content="user">{words.insight}</Txt> : null}
        {words.summary ? <Txt role="body" content="user">{words.summary}</Txt> : null}
        {words.groups.map(group => <View key={group.kind} style={{ gap: space.m }}>
          <Txt role="small" tone="inkSoft" accessibilityRole="header">{GROUP[group.kind][zh ? 'zh' : 'en']}</Txt>
          {group.cards.map((card, i) => <View key={i} style={{ gap: space.xs }}>
            <Txt role="body" content="user">{card.title}</Txt>
            <Txt role="small" content="user">{card.body}</Txt>
            {card.sources.length ? <Txt role="meta" tone="inkSoft" content="user">{(zh ? '依据：' : 'Based on: ') + card.sources.join(zh ? '、' : ', ')}</Txt> : null}
          </View>)}
        </View>)}
      </View> : null}
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: space.m }}>
        <Button testID="memory-portrait-update" kind="secondary" surface="desktop" label={words ? (zh ? '更新画像' : 'Update') : (zh ? '写一份' : 'Write one')} busy={busy} onPress={() => void update()} />
        {!Number.isNaN(at) ? <Txt testID="memory-portrait-at" role="meta" tone="inkSoft">{(zh ? '写于 ' : 'Written ') + relAgo(at, Date.now(), lang)}</Txt> : null}
      </View>
      {state ? <Txt testID="memory-portrait-state" role="meta" tone="inkSoft" accessibilityLiveRegion="polite">{state}</Txt> : null}
    </View>
  )
}
