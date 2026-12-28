import { useEffect, useState } from 'react'
import type { TopicsListT } from '../backend/types'
import { useLang } from '../i18n/useLang'
import { useBackendCtx } from '../state/backend-context'
import { useTopics } from '../state/useTopics'
import { topicActivityLabel } from '../view/topic-bubble'
import { Button } from './Button'
import { BusyIndicator } from './motion'
import { LinkRow } from './Rows'
import { TextField } from './TextField'
import { componentAppearance, radius, space } from './tokens'
import { Txt } from './Txt'
import { useTheme } from './useTheme'

/** 全部话题,能按名字找。手机和桌面是同一份;点开去哪由各端接。 */
export function TopicList({ onOpen, surface = 'phone', selected }: { onOpen(id: string): void; surface?: 'phone' | 'desktop'; selected?: string | null }) {
  const lang = useLang(), zh = lang === 'zh-Hans', { c } = useTheme(), desktop = surface === 'desktop'
  const [cursor, setCursor] = useState<string>(), [q, setQ] = useState('')
  const page = useTopics({ view: 'all', cursor })
  const { backend } = useBackendCtx()
  const [loaded, setLoaded] = useState<{ backend: typeof backend; revision: string; rows: TopicsListT['topics'] }>({ backend, revision: '', rows: [] })
  const rows = loaded.backend === backend ? loaded.rows : []
  useEffect(() => {
    const next = page.data
    if (!next) return
    setLoaded(old => {
      if (cursor && (old.backend !== backend || old.revision !== next.revision)) { setCursor(undefined); return { backend, revision: next.revision, rows: [] } }
      return { backend, revision: next.revision, rows: cursor ? [...new Map([...old.rows, ...next.topics].map(t => [t.id, t])).values()] : next.topics }
    })
  }, [backend, page.data, cursor])
  const query = q.trim().toLocaleLowerCase(), next = page.data?.nextCursor
  // 找的时候把后面几页也读进来:不然找不到会让人以为没有
  useEffect(() => { if (query && next && !page.loading && !page.error) setCursor(next) }, [query, next, page.loading, page.error])
  const shown = rows.filter(t => t.title.toLocaleLowerCase().includes(query))
  if (!page.supported) return <Txt>{zh ? '这台电脑暂不支持话题' : 'Topics are not available on this computer'}</Txt>
  return <>
    <TextField variant="search" testID="topics-search" value={q} onChangeText={setQ} placeholder={zh ? '搜索话题' : 'Search topics'} accessibilityLabel={zh ? '搜索话题' : 'Search topics'}
      {...(desktop ? { role: 'small' as const, style: { minHeight: componentAppearance.textField.search.minHeight.desktop, backgroundColor: 'transparent' } } : {})} />
    {!rows.length && page.loading ? <BusyIndicator testID="topics-loading" label={zh ? '正在读取' : 'Loading'} /> : null}
    {page.error || !page.online ? <Button testID="topics-retry" kind="secondary" surface={surface} label={zh ? '暂时读不到，重试' : 'Cannot read right now. Retry'} onPress={() => void page.refresh()} /> : null}
    {shown.map(t => {
      // 读不到最新的 ⇒ 名字照样列,几个在等、几个在跑就不说了
      const activity = page.error || !page.online ? '' : topicActivityLabel({ ...t, title: '' }, zh)
      return <LinkRow key={t.id} testID={`topic-${t.id}`} label={t.title} accessibilityLabel={activity ? topicActivityLabel(t, zh) : t.title} detail={t.summary || undefined} trailing={activity || undefined} onPress={() => onOpen(t.id)}
        style={[desktop ? { minHeight: componentAppearance.identity.headerTarget, marginHorizontal: -space.m, paddingHorizontal: space.m, borderRadius: radius.nav } : null, selected === t.id ? { backgroundColor: c.rail } : null]} />
    })}
    {page.data && !page.error && !page.loading && !next && !shown.length ? <Txt testID="topics-none" tone="inkSoft">{query ? (zh ? '没有找到相关话题' : 'No matching topics') : (zh ? '还没有话题' : 'No topics yet')}</Txt> : null}
    {next && !query ? <Button testID="topics-next" kind="secondary" surface={surface} label={zh ? '更多话题' : 'More topics'} onPress={() => setCursor(next)} /> : null}
  </>
}
