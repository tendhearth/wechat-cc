import { useState } from 'react'
import { Image, Pressable, ScrollView, View } from 'react-native'
import { t } from '../i18n'
import { useLang } from '../i18n/useLang'
import { secondaryText as st } from '../i18n/minimal-secondary'
import { useQuery } from '../state/hooks'
import { useMemoryFacts } from '../state/useMemoryFacts'
import { MemoryDetail, MemoryFacts } from '../ui/MemoryFacts'
import { TextField } from '../ui/TextField'
import { componentAppearance, space } from '../ui/tokens'
import { Txt } from '../ui/Txt'
import { useTheme } from '../ui/useTheme'

/** 列表和右边那一栏都放得下的宽度;再窄就和手机一样在原地展开。 */
export const SPLIT_AT = 820
const LIST_MAX = 640
const DETAIL_WIDTH = 340
const PORTRAIT_SIZE = 240

/** 读不到时那一句。手机上说「看看电脑开着没」,桌面自己就是那台电脑。 */
function unavailableLine(code: string | undefined, zh: boolean): string {
  if (code === 'home_disconnected') return zh ? '家里的电脑没连上，暂时读不到。' : 'Your home computer isn’t connected, so this can’t be read right now.'
  if (code === 'not_found' || code === 'route_not_allowed') return zh ? '这个版本的桌面还读不到，更新后再来。先用原来的页面。' : 'This desktop version can’t read it yet. Use the earlier page until you update.'
  return zh ? '暂时读不到记忆。' : 'Memory can’t be read right now.'
}

export function MemoryPage({ portrait, onOldPage }: { portrait(): Promise<string | null>; onOldPage(): void }) {
  const { c } = useTheme()
  const lang = useLang()
  const zh = lang === 'zh-Hans'
  const m = useMemoryFacts()
  const svg = useQuery('desktop-portrait', portrait, { refreshOnMount: true })
  const [width, setWidth] = useState(0)
  const [query, setQuery] = useState('')
  const split = width >= SPLIT_AT
  const v = m.memory.data
  const section = v?.sections.find(s => s.items.some(it => it.id !== null && it.id === m.open))
  const item = section?.items.find(it => it.id === m.open)
  const selected = section && item?.id ? { ...item, id: item.id } : null
  const link = (id: string, label: string, onPress: () => void) => (
    <Pressable testID={id} accessibilityRole="button" onPress={onPress} style={({ pressed }) => ({ minHeight: componentAppearance.button.minHeight.desktop, justifyContent: 'center', opacity: pressed ? componentAppearance.button.pressedOpacity : 1 })}>
      <Txt role="small" tone="inkSoft">{label}</Txt>
    </Pressable>
  )
  return (
    <View testID="memory-page" onLayout={e => setWidth(e.nativeEvent.layout.width)} style={{ flex: 1, flexDirection: 'row' }}>
      <ScrollView style={split ? { flexGrow: 0, flexShrink: 1, flexBasis: LIST_MAX + space.xl * 2 } : { flex: 1 }} contentContainerStyle={{ width: '100%', maxWidth: LIST_MAX + space.xl * 2, paddingHorizontal: space.xl, paddingBottom: space.xxl, gap: space.l }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: space.m }}>
          <Txt role="title" accessibilityRole="header" style={{ flex: 1 }}>{st(lang, 'memory')}</Txt>
          {link('memory-old-page', zh ? '用原来的页面' : 'Use the earlier page', onOldPage)}
        </View>
        {v && v.sections.length ? <TextField testID="memory-search" variant="search" role="small" value={query} onChangeText={setQuery} accessibilityLabel={zh ? '查找记忆' : 'Search memory'} placeholder={zh ? '查找记忆' : 'Search memory'}
          style={{ minHeight: componentAppearance.textField.search.minHeight.desktop, backgroundColor: 'transparent' }} /> : null}
        <MemoryFacts m={m} surface="desktop" split={split} query={query} unavailable={unavailableLine(m.memory.error, zh)}
          portrait={svg.data ? <Image accessibilityLabel={t(lang, 'portrait.caption')} source={{ uri: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg.data)}` }} style={{ width: PORTRAIT_SIZE, height: PORTRAIT_SIZE }} resizeMode="contain" /> : null} />
        {m.memory.error ? link('memory-retry', zh ? '再读一次' : 'Try again', () => void m.revalidate()) : null}
        {link('memory-more-tools', zh ? '话题、原始文件和更新画像在原来的页面 ›' : 'Topics, raw files and profile updates are on the earlier page ›', onOldPage)}
      </ScrollView>
      {split && (selected || m.note) ? (
        <ScrollView testID="memory-side" style={{ flexGrow: 1, flexShrink: 0, flexBasis: DETAIL_WIDTH, borderLeftWidth: 1, borderLeftColor: c.hair }} contentContainerStyle={{ maxWidth: LIST_MAX, paddingHorizontal: space.xl, paddingVertical: space.s, gap: space.l }}>
          {selected ? <MemoryDetail m={m} item={selected} section={section!.name} /> : null}
          {m.note ? <Txt testID="memory-note" role="meta" tone="inkSoft" accessibilityLiveRegion="polite">{m.note}</Txt> : null}
        </ScrollView>
      ) : null}
    </View>
  )
}
