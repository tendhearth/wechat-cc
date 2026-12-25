import { useState, type ReactNode } from 'react'
import { Pressable, View } from 'react-native'
import type { MemoryVerdict, MemoryViewT } from '../backend/types'
import { t } from '../i18n'
import { useLang } from '../i18n/useLang'
import { secondaryText as st } from '../i18n/minimal-secondary'
import type { MemoryFactsState } from '../state/useMemoryFacts'
import { filterMemory, memoryImportLine, memoryLine } from '../view/memory'
import { Icon } from './Icon'
import { componentAppearance, radius, space } from './tokens'
import { Txt } from './Txt'
import { useTheme } from './useTheme'

const VERDICTS: MemoryVerdict[] = ['wrong', 'outdated', 'delete']
type Item = MemoryViewT['sections'][number]['items'][number]
/** phone:手机的触区和留白。desktop:鼠标用的紧凑尺寸。都取自 componentAppearance。 */
export type Surface = 'phone' | 'desktop'

function Correction({ m, id, surface }: { m: MemoryFactsState; id: string; surface: Surface }) {
  const { c } = useTheme()
  const lang = useLang()
  const b = componentAppearance.button
  const off = m.busy || !m.online
  const text = b.role[surface]
  return <>
    <Txt role="small" tone="inkSoft">{st(lang, 'correctionNote')}</Txt>
    <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: space.s }}>
      <Pressable testID="memory-fix-cancel" accessibilityRole="button" onPress={m.close} style={{ minHeight: b.minHeight[surface], justifyContent: 'center', paddingHorizontal: space.m }}>
        <Txt role={text} tone="inkSoft">{t(lang, 'memory.cancel')}</Txt>
      </Pressable>
      {VERDICTS.map(vd => (
        <Pressable key={vd} testID={`memory-fix-${vd}`} accessibilityRole="button" disabled={off} onPress={() => void m.correct(id, vd)}
          style={({ pressed }) => ({ minHeight: b.minHeight[surface], justifyContent: 'center', paddingHorizontal: b.paddingX[surface], paddingVertical: b.paddingY[surface], borderWidth: b.borderWidth, borderColor: c.hair, borderRadius: b.radius, opacity: off ? b.disabledOpacity : pressed ? b.pressedOpacity : 1 })}>
          <Txt role={text}>{t(lang, `memory.verdict.${vd}`)}</Txt>
        </Pressable>
      ))}
    </View>
  </>
}

/** 宽窗口右边那一栏:点开的那一条,整句原文、出处、三种纠正。 */
export function MemoryDetail({ m, item, section }: { m: MemoryFactsState; item: Item & { id: string }; section: string }) {
  const lang = useLang()
  const from = memoryImportLine(item.sources, lang)
  return (
    <View testID="memory-detail" style={{ gap: space.l }}>
      <Txt role="meta" tone="inkSoft" accessibilityRole="header">{section}</Txt>
      <Txt testID="memory-detail-text" role="body" content="user" selectable>{item.text}</Txt>
      {item.due_label ? <Txt role="meta" tone="inkSoft">{item.due_label}</Txt> : null}
      {from ? <Txt testID="memory-source" role="caption" tone="inkSoft">{from}</Txt> : null}
      <View testID="memory-fix" style={{ gap: space.m }}><Correction m={m} id={item.id} surface="desktop" /></View>
    </View>
  )
}

function Fold({ id, label, open, onPress }: { id: string; label: string; open: boolean; onPress(): void }) {
  const row = componentAppearance.matterRow
  return (
    <Pressable testID={id} accessibilityRole="button" accessibilityState={{ expanded: open }} onPress={onPress}
      style={{ minHeight: row.minHeight.phone, paddingVertical: row.paddingY, flexDirection: 'row', alignItems: 'center', gap: row.gap }}>
      <Txt role="body" tone="inkSoft" style={{ flex: 1 }}>{label}</Txt>
      <Icon name={open ? 'chevronDown' : 'chevronRight'} />
    </Pressable>
  )
}

/**
 * 「记住的」这一列:分组的记忆、收回的话、CC 眼中的你。手机和桌面是同一份。
 * split:点开的那条画在旁边(MemoryDetail),不在原地展开;query:查找,只有桌面给。
 */
export function MemoryFacts({ m, portrait, surface = 'phone', split = false, query = '', unavailable }: {
  m: MemoryFactsState; portrait?: ReactNode; surface?: Surface; split?: boolean; query?: string; unavailable?: string
}) {
  const { c } = useTheme()
  const lang = useLang()
  const row = componentAppearance.matterRow
  const [showPortrait, setShowPortrait] = useState(false)
  const [showRetractions, setShowRetractions] = useState(false)
  const v = m.memory.data
  const taken = m.retractions.data ?? []
  const sections = v ? filterMemory(v.sections, query) : []
  const phone = surface === 'phone'
  return (
    <View testID="memory-facts" style={{ gap: space.l }}>
      {!v ? <Txt testID="memory-state" role="meta" tone="inkSoft">{m.memory.error ? unavailable ?? t(lang, 'memory.unavailable') : t(lang, 'progress.loading')}</Txt> : null}
      {v?.when_label ? <Txt role="meta" tone="inkSoft">{t(lang, 'memory.updated', { when: v.when_label })}</Txt> : null}
      {v?.mood === 'first' ? <Txt role="bubble" tone="inkSoft">{t(lang, 'memory.first')}</Txt> : null}
      {v && query.trim() && !sections.length ? <Txt testID="memory-no-match" role="body" tone="inkSoft">{t(lang, 'memory.noMatch')}</Txt> : null}
      {sections.map(s => (
        <View key={s.name} style={{ gap: phone ? space.s : 0 }}>
          <Txt role="meta" tone="inkSoft" accessibilityRole="header">{s.name}</Txt>
          {s.items.map(it => {
            const open = it.id !== null && m.open === it.id
            const from = open && !split ? memoryImportLine(it.sources, lang) : null
            return (
              <View key={it.id ?? it.text} style={phone ? { paddingVertical: space.s, gap: space.s } : { gap: space.s, paddingBottom: open && !split ? space.m : 0, borderBottomWidth: 1, borderBottomColor: c.hair }}>
                <Pressable testID={`memory-item-${it.id ?? 'x'}`} accessibilityRole="button" accessibilityState={{ expanded: open }} disabled={!it.id}
                  onPress={() => m.toggle(it.id)} style={({ pressed }) => ({ minHeight: phone ? row.minHeight.phone : componentAppearance.identity.headerTarget, paddingVertical: phone ? row.paddingY : space.s, gap: row.gap, flexDirection: 'row', alignItems: 'center', opacity: pressed ? componentAppearance.iconButton.pressedOpacity : 1, ...(open && split ? { backgroundColor: c.rail, borderRadius: radius.nav, marginHorizontal: -space.s, paddingHorizontal: space.s } : {}) })}>
                  <Txt role="body" content="user" style={{ flex: 1 }}>{memoryLine(it)}</Txt>
                  {it.id ? <Icon name={open && !split ? 'chevronDown' : 'chevronRight'} size={16} color={c.inkSoft} /> : null}
                </Pressable>
                {/* 从别的助手导入的(PR 440):点开才显示出处 */}
                {from ? <Txt testID="memory-source" role="caption" tone="inkSoft">{from}</Txt> : null}
                {it.id && open && !split ? (
                  <View testID="memory-fix" style={{ padding: space.l, gap: space.m, borderWidth: 1, borderColor: c.hair, borderRadius: radius.sheet }}>
                    <Correction m={m} id={it.id} surface={surface} />
                  </View>
                ) : null}
              </View>
            )
          })}
        </View>
      ))}
      {/* 分两栏时这句画在右边那栏(MemoryNote),列表长也看得见 */}
      {m.note && !split ? <Txt testID="memory-note" role="meta" tone="inkSoft" accessibilityLiveRegion="polite">{m.note}</Txt> : null}
      {m.memory.error && v ? <Txt role="meta" tone="inkSoft">{t(lang, 'feedback.stale')}</Txt> : null}
      {v && v.mood !== 'first' ? <Txt role="meta" tone="inkSoft">{t(lang, 'memory.hint')}</Txt> : null}
      {taken.length ? <Fold id="memory-retractions-toggle" label={st(lang, 'withdrawn', { n: taken.length })} open={showRetractions} onPress={() => setShowRetractions(!showRetractions)} /> : null}
      {showRetractions && taken.length ? (
        <View testID="memory-retractions" style={{ gap: space.s }}>
          <Txt role="meta" tone="inkSoft">{t(lang, 'memory.retractions.hint')}</Txt>
          {[...taken].reverse().map(r => {
            const off = !m.online || m.restoring !== null
            return (
              <View key={r.key} testID={`memory-retraction-${r.key}`} style={{ flexDirection: 'row', alignItems: 'center', gap: space.m, paddingVertical: space.s }}>
                <View style={{ flex: 1, gap: space.xs }}>
                  <Txt role="bubble" content="user" tone="inkSoft" style={{ textDecorationLine: 'line-through' }}>{r.text}</Txt>
                  <Txt role="meta" tone="inkSoft" content="user">{[r.section, r.day].filter(Boolean).join(' · ')}</Txt>
                </View>
                <Pressable testID={`memory-restore-${r.key}`} accessibilityRole="button" accessibilityState={{ disabled: off, busy: m.restoring === r.key }} disabled={off}
                  onPress={() => void m.restore(r.key)}
                  style={({ pressed }) => ({ minHeight: 44, justifyContent: 'center', paddingHorizontal: space.m, opacity: off ? 0.55 : pressed ? 0.7 : 1 })}>
                  <Txt role="meta">{t(lang, 'memory.retractions.restore')}</Txt>
                </Pressable>
              </View>
            )
          })}
        </View>
      ) : null}
      {m.restoreNote ? <Txt testID="memory-restore-note" role="meta" tone="inkSoft" accessibilityLiveRegion="polite">{m.restoreNote}</Txt> : null}
      {portrait ? <>
        <Fold id="memory-portrait-toggle" label={st(lang, 'portrait')} open={showPortrait} onPress={() => setShowPortrait(!showPortrait)} />
        {showPortrait ? <View style={{ gap: space.m }}>
          <Txt testID="memory-portrait-note" role="meta" tone="inkSoft">{st(lang, 'portraitNote')}</Txt>
          {portrait}
        </View> : null}
      </> : null}
    </View>
  )
}
