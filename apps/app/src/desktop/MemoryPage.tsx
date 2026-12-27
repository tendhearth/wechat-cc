import { useCallback, useEffect, useRef, useState } from 'react'
import { Pressable, ScrollView, View } from 'react-native'
import type { MemoryPortraitViewT } from '@wechat-cc/protocol/desktop-api'
import { useLang } from '../i18n/useLang'
import { secondaryText as st } from '../i18n/minimal-secondary'
import { useQuery } from '../state/hooks'
import { useMemoryFacts } from '../state/useMemoryFacts'
import { MemoryDetail, MemoryFacts, MemoryNote } from '../ui/MemoryFacts'
import { TextField } from '../ui/TextField'
import { TopicDetail, type TopicNav } from '../ui/TopicDetail'
import { TopicList } from '../ui/TopicList'
import { componentAppearance, space } from '../ui/tokens'
import { Txt } from '../ui/Txt'
import { useTheme } from '../ui/useTheme'
import { Portrait } from './Portrait'

/** 列表和右边那一栏都放得下的宽度;再窄就和手机一样在原地展开。 */
export const SPLIT_AT = 820
const LIST_MAX = 640
const DETAIL_WIDTH = 340

/** 读不到时那一句。手机上说「看看电脑开着没」,桌面自己就是那台电脑。 */
function unavailableLine(code: string | undefined, zh: boolean): string {
  if (code === 'home_disconnected') return zh ? '家里的电脑没连上，暂时读不到。' : 'Your home computer isn’t connected, so this can’t be read right now.'
  if (code === 'not_found' || code === 'route_not_allowed') return zh ? '这个版本的桌面还读不到，更新后再来。先用原来的页面。' : 'This desktop version can’t read it yet. Use the earlier page until you update.'
  return zh ? '暂时读不到记忆。' : 'Memory can’t be read right now.'
}

/** 从别处点开一个话题;seq 每次不同,同一个话题再点一次也算。 */
export type OpenTopic = { id: string; seq: number }

export function MemoryPage({ portrait, updatePortrait, onOldPage, openMatter, locateMessage, openTopic }: {
  portrait(): Promise<MemoryPortraitViewT>; updatePortrait(): Promise<unknown>; onOldPage(): void; openMatter(id: string): void; locateMessage(id: string): void; openTopic: OpenTopic | null
}) {
  const { c } = useTheme()
  const lang = useLang()
  const zh = lang === 'zh-Hans'
  const m = useMemoryFacts()
  const seen = useQuery('desktop-portrait', portrait, { refreshOnMount: true })
  const { refresh } = seen
  const reload = useCallback(() => refresh(), [refresh])
  const [width, setWidth] = useState(0)
  const [query, setQuery] = useState('')
  const [tab, setTab] = useState<'facts' | 'topics'>(openTopic ? 'topics' : 'facts')
  const [topic, setTopic] = useState<string | null>(openTopic?.id ?? null)
  useEffect(() => { if (openTopic) { setTab('topics'); setTopic(openTopic.id) } }, [openTopic])
  const onTopic = tab === 'topics' && topic !== null
  const pageRef = useRef<View>(null)
  useEffect(() => {
    if (!onTopic) return
    const escape = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return
      // 这一页没在前面(主人在别的页面按的)不算;正在打字时按 Esc 是停下这一格,也不是收起话题
      const page = pageRef.current as unknown as HTMLElement | null
      if (!page?.getClientRects().length || (e.composedPath()[0] as Element | undefined)?.matches?.('input,textarea')) return
      setTopic(null)
    }
    document.addEventListener('keydown', escape)
    return () => document.removeEventListener('keydown', escape)
  }, [onTopic])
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
  const nav: TopicNav = { back: () => setTopic(null), merged: setTopic, openMatter, respond: openMatter, openSource: openMatter, locate: locateMessage }
  const detail = onTopic ? <TopicDetail key={topic} id={topic} opened nav={nav} surface="desktop" header={title => (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: space.m, paddingHorizontal: space.xl }}>
      <Txt testID="topic-title" role="title" content="user" accessibilityRole="header" style={{ flex: 1 }}>{title}</Txt>
      {link('topic-close', zh ? '收起' : 'Close', () => setTopic(null))}
    </View>
  )} /> : null
  return (
    <View ref={pageRef} testID="memory-page" onLayout={e => setWidth(e.nativeEvent.layout.width)} style={{ flex: 1, flexDirection: 'row' }}>
      {detail && !split ? detail : <ScrollView style={split ? { flexGrow: 0, flexShrink: 1, flexBasis: LIST_MAX + space.xl * 2 } : { flex: 1 }} contentContainerStyle={{ width: '100%', maxWidth: LIST_MAX + space.xl * 2, paddingHorizontal: space.xl, paddingBottom: space.xxl, gap: space.l }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: space.m }}>
          <Txt role="title" accessibilityRole="header" style={{ flex: 1 }}>{st(lang, 'memory')}</Txt>
          {link('memory-old-page', zh ? '用原来的页面' : 'Use the earlier page', onOldPage)}
        </View>
        <View accessibilityRole="tablist" style={{ flexDirection: 'row', gap: space.xl }}>
          {(['facts', 'topics'] as const).map(value => <Pressable key={value} testID={`memory-tab-${value}`} accessibilityRole="tab" accessibilityState={{ selected: tab === value }} onPress={() => setTab(value)}
            style={{ minHeight: componentAppearance.button.minHeight.desktop, justifyContent: 'center', borderBottomWidth: 1, borderBottomColor: tab === value ? c.ink : 'transparent' }}>
            <Txt role="body" tone={tab === value ? 'ink' : 'inkSoft'}>{value === 'facts' ? st(lang, 'facts') : zh ? '话题' : 'Topics'}</Txt>
          </Pressable>)}
        </View>
        {tab === 'topics' ? <TopicList surface="desktop" onOpen={setTopic} selected={topic} /> : <>
        {v && v.sections.length ? <TextField testID="memory-search" variant="search" role="small" value={query} onChangeText={setQuery} accessibilityLabel={zh ? '查找记忆' : 'Search memory'} placeholder={zh ? '查找记忆' : 'Search memory'}
          style={{ minHeight: componentAppearance.textField.search.minHeight.desktop, backgroundColor: 'transparent' }} /> : null}
        <MemoryFacts m={m} surface="desktop" split={split} query={query} unavailable={unavailableLine(m.memory.error, zh)}
          portrait={seen.data ? <Portrait view={seen.data} reload={reload} onUpdate={updatePortrait} /> : null} />
        {m.memory.error ? link('memory-retry', zh ? '再读一次' : 'Try again', () => void m.revalidate()) : null}
        {link('memory-more-tools', zh ? '原始文件在原来的页面 ›' : 'Raw files are on the earlier page ›', onOldPage)}
        </>}
      </ScrollView>}
      {split && detail ? <View testID="topic-side" style={{ flexGrow: 1, flexShrink: 0, flexBasis: DETAIL_WIDTH, borderLeftWidth: 1, borderLeftColor: c.hair }}>{detail}</View> : null}
      {split && tab === 'facts' && (selected || m.note) ? (
        <ScrollView testID="memory-side" style={{ flexGrow: 1, flexShrink: 0, flexBasis: DETAIL_WIDTH, borderLeftWidth: 1, borderLeftColor: c.hair }} contentContainerStyle={{ maxWidth: LIST_MAX, paddingHorizontal: space.xl, paddingVertical: space.s, gap: space.l }}>
          {selected ? <MemoryDetail m={m} item={selected} section={section!.name} /> : null}
          <MemoryNote m={m} />
        </ScrollView>
      ) : null}
    </View>
  )
}
