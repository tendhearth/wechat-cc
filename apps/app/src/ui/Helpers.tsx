import { useEffect, useRef, useState } from 'react'
import { Pressable, ScrollView, View } from 'react-native'
import type { CliHelpersResponseT } from '@wechat-cc/protocol/desktop-api'
import { t } from '../i18n'
import { useLang } from '../i18n/useLang'
import { helperJob, helpersInOrder, helpersLine, helperStatus, type HelperRow } from '../view/helpers'
import { Icon } from './Icon'
import type { Surface } from './MemoryFacts'
import { componentAppearance, space } from './tokens'
import { Txt } from './Txt'
import { useTheme } from './useTheme'

type Opened = Required<Pick<CliHelpersResponseT, 'items'>> & Pick<CliHelpersResponseT, 'cut'>
/** 点开一个:它做的每一步和说的话;cut = 更早的没有列。 */
export type HelpersOpen = (id: string) => Promise<Opened>

/** 一条会话派出去的小助手:收着只有一行;点开一行一个,再点看它做了什么。没派过就什么都不画。手机和桌面同一份。 */
export function Helpers({ rows, open, surface = 'phone' }: { rows: readonly HelperRow[]; open: HelpersOpen; surface?: Surface }) {
  const { c } = useTheme()
  const lang = useLang(), zh = lang === 'zh-Hans'
  const [shown, setShown] = useState(false)
  const [id, setId] = useState<string | null>(null)
  const [items, setItems] = useState<Opened | null>(null)
  const [failed, setFailed] = useState(false)
  const turn = useRef(0)
  const one = rows.find(r => r.id === id) ?? null
  const stamp = one ? `${one.updatedAt}:${one.state}` : ''

  // 它又写了新的 ⇒ 重读;晚回来的旧读数不盖住新的
  useEffect(() => {
    if (!id || !stamp) return
    const mine = ++turn.current
    open(id).then(next => { if (mine === turn.current) { setItems(next); setFailed(false) } }, () => { if (mine === turn.current) setFailed(true) })
  }, [id, stamp, open])

  if (!rows.length) return null
  const minHeight = componentAppearance.button.minHeight[surface]
  const pick = (next: string | null) => { turn.current++; setItems(null); setFailed(false); setId(next) }
  return (
    <View testID="helpers" style={{ borderTopWidth: 1, borderTopColor: c.hair }}>
      <Pressable testID="helpers-toggle" accessibilityRole="button" accessibilityState={{ expanded: shown }} aria-expanded={shown} onPress={() => { setShown(!shown); pick(null) }}
        style={({ pressed }) => ({ flexDirection: 'row', alignItems: 'center', gap: space.s, minHeight, opacity: pressed ? 0.7 : 1 })}>
        <Txt role="small" tone="inkSoft" style={{ flex: 1 }}>{helpersLine(rows, lang)}</Txt>
        <Icon name={shown ? 'chevronDown' : 'chevronRight'} />
      </Pressable>
      {shown ? (
        <ScrollView style={{ maxHeight: 300 }} contentContainerStyle={{ paddingBottom: space.s }}>
          {one ? (
            <View testID="helper-detail" style={{ gap: space.s }}>
              <Pressable testID="helper-back" accessibilityRole="button" onPress={() => pick(null)} style={{ minHeight, justifyContent: 'center' }}>
                <Txt role="small" style={{ textDecorationLine: 'underline' }}>{zh ? '回到全部小助手' : 'All helpers'}</Txt>
              </Pressable>
              <View>
                <Txt role="body">{helperJob(one, lang)}</Txt>
                <Txt role="caption" tone="inkSoft">{helperStatus(one, lang)}</Txt>
              </View>
              {failed ? <Txt role="small" tone="inkSoft">{zh ? '暂时读不到它做了什么。' : 'Its steps can’t be read right now.'}</Txt>
                : !items ? <Txt role="small" tone="inkSoft">{t(lang, 'progress.loading')}</Txt>
                : <>{!items.items.length ? <Txt role="small" tone="inkSoft">{zh ? '它还没有回话。' : 'It hasn’t replied yet.'}</Txt> : null}{items.cut ? <Txt role="caption" tone="inkSoft">{zh ? '只列最近的，更早的没有列出。' : 'Only the latest steps are listed.'}</Txt> : null}{items.items.map((item, i) => <Txt key={item.id ?? i} selectable role={item.kind === 'step' ? 'caption' : 'small'} tone={item.error ? 'bad' : item.kind === 'said' ? 'ink' : 'inkSoft'}>
                    {item.kind === 'you' ? `${zh ? '派给它的' : 'Asked to'}${zh ? '：' : ': '}` : ''}{item.full ?? item.text}</Txt>)}</>}
            </View>
          ) : helpersInOrder(rows).map(r => (
            <Pressable key={r.id} testID={`helper-${r.id}`} accessibilityRole="button" onPress={() => pick(r.id)}
              style={({ pressed }) => ({ flexDirection: 'row', alignItems: 'center', gap: space.s, paddingVertical: space.s, opacity: pressed ? 0.7 : 1 })}>
              <View style={{ width: 18 }}>{r.state === 'done' ? <Icon name="check" size={16} color={c.inkSoft} />
                : <View style={{ width: 7, height: 7, borderRadius: 4, marginLeft: 4, backgroundColor: r.state === 'running' ? c.ink : 'transparent', borderWidth: 1, borderColor: c.inkSoft }} />}</View>
              <View style={{ flex: 1, minWidth: 0 }}>
                <Txt role="small" numberOfLines={1}>{helperJob(r, lang)}</Txt>
                <Txt role="caption" tone="inkSoft" numberOfLines={1}>{helperStatus(r, lang)}</Txt>
              </View>
              <Icon name="chevronRight" />
            </Pressable>
          ))}
        </ScrollView>
      ) : null}
    </View>
  )
}
