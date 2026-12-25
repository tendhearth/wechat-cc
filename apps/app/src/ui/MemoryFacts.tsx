import { Fragment, useState, type ReactNode } from 'react'
import { Pressable, View } from 'react-native'
import type { MemoryViewT } from '../backend/types'
import { t, type Lang } from '../i18n'
import { useLang } from '../i18n/useLang'
import { secondaryText as st } from '../i18n/minimal-secondary'
import type { MemoryFactsState } from '../state/useMemoryFacts'
import { filterMemory, memoryImportLine, memoryLine } from '../view/memory'
import { Button } from './Button'
import { Icon } from './Icon'
import { TextField } from './TextField'
import { componentAppearance, radius, space } from './tokens'
import { Txt } from './Txt'
import { useTheme } from './useTheme'

type Item = MemoryViewT['sections'][number]['items'][number]
/** phone:手机的触区和留白。desktop:鼠标用的紧凑尺寸。都取自 componentAppearance。 */
export type Surface = 'phone' | 'desktop'
/** 一句记忆最多这么长(protocol 的 MemoryCorrectRequest)。 */
const MAX_LINE = 500

/** 刚才那一下的结果;能反悔的带「撤销」。 */
export function MemoryNote({ m }: { m: MemoryFactsState }) {
  const lang = useLang()
  const b = componentAppearance.button
  if (!m.note) return null
  const off = m.busy || !m.online
  return (
    <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', columnGap: space.m }}>
      <Txt testID="memory-note" role="meta" tone="inkSoft" accessibilityLiveRegion="polite">{m.note}</Txt>
      {m.undoKey ? (
        <Pressable testID="memory-undo" accessibilityRole="button" disabled={off} onPress={() => void m.undo()}
          style={({ pressed }) => ({ minHeight: b.minHeight.phone, justifyContent: 'center', opacity: off ? b.disabledOpacity : pressed ? b.pressedOpacity : 1 })}>
          <Txt role="meta" style={{ textDecorationLine: 'underline' }}>{t(lang, 'memory.undo')}</Txt>
        </Pressable>
      ) : null}
    </View>
  )
}

/** 点开一条之后能做的两件事:改成对的,或者让 CC 忘掉。quote:不改的时候把整句写出来(右边那一栏)。 */
function Fix({ m, item, surface, quote = false }: { m: MemoryFactsState; item: Item & { id: string }; surface: Surface; quote?: boolean }) {
  const lang = useLang()
  const [draft, setDraft] = useState<string | null>(null)
  const off = m.busy || !m.online
  const words = draft?.trim() ?? ''
  const ready = !off && words !== '' && words !== item.text.trim()
  const save = () => { if (ready) void m.rewrite(item.id, words) }
  const buttons = { flexDirection: 'row', flexWrap: 'wrap', gap: space.s } as const
  if (draft === null) return <>
    {quote ? <Txt testID="memory-detail-text" role="body" content="user" selectable>{item.text}</Txt> : null}
    <View style={buttons}>
      <Button testID="memory-edit" kind="secondary" surface={surface} label={t(lang, 'memory.edit')} disabled={off} onPress={() => setDraft(item.text)} />
      <Button testID="memory-forget" kind="secondary" surface={surface} label={t(lang, 'memory.forget')} disabled={off} busy={m.busy} onPress={() => void m.forget(item.id)} />
    </View>
  </>
  return <>
    <TextField testID="memory-draft" variant="chat" role="body" multiline numberOfLines={3} maxLength={MAX_LINE} autoFocus value={draft} onChangeText={setDraft} editable={!m.busy}
      submitBehavior="submit" blurOnSubmit onSubmitEditing={save} onKeyPress={e => { if (e.nativeEvent.key === 'Escape') setDraft(null) }}
      accessibilityLabel={t(lang, 'memory.edit.label')} style={{ textAlignVertical: 'top' }} />
    <View style={buttons}>
      <Button testID="memory-save" kind="primary" surface={surface} label={t(lang, 'memory.save')} disabled={!ready} busy={m.busy} onPress={save} />
      <Button testID="memory-edit-cancel" kind="secondary" surface={surface} label={t(lang, 'memory.cancel')} disabled={m.busy} onPress={() => setDraft(null)} />
    </View>
  </>
}

/** 出处:主人自己说的,或者从别的助手导入的。 */
const sourceLine = (it: Item, lang: Lang) => it.owner ? t(lang, 'memory.ownerSaid') : memoryImportLine(it.sources, lang)

/** 宽窗口右边那一栏:点开的那一条,整句原文、出处、改和忘。 */
export function MemoryDetail({ m, item, section }: { m: MemoryFactsState; item: Item & { id: string }; section: string }) {
  const lang = useLang()
  const from = sourceLine(item, lang)
  return (
    <View testID="memory-detail" style={{ gap: space.l }}>
      <Txt role="meta" tone="inkSoft" accessibilityRole="header">{[section, item.due_label].filter(Boolean).join(' · ')}</Txt>
      <View testID="memory-fix" style={{ gap: space.l }}><Fix key={item.id} m={m} item={item} surface="desktop" quote /></View>
      {from ? <Txt testID="memory-source" role="caption" tone="inkSoft">{from}</Txt> : null}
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
  // 结果那句(带撤销)写在刚才那一条的位置上,列表再长也在眼前;那一栏已经空了就写在最上面。分两栏时画在右边那栏
  const at = split || m.open !== null || !m.note ? null : m.noteAt
  const atSection = at && sections.some(s => s.name === at.section) ? at.section : null
  return (
    <View testID="memory-facts" style={{ gap: space.l }}>
      {!v ? <Txt testID="memory-state" role="meta" tone="inkSoft">{m.memory.error ? unavailable ?? t(lang, 'memory.unavailable') : t(lang, 'progress.loading')}</Txt> : null}
      {v?.when_label ? <Txt role="meta" tone="inkSoft">{t(lang, 'memory.updated', { when: v.when_label })}</Txt> : null}
      {v?.mood === 'first' ? <Txt role="bubble" tone="inkSoft">{t(lang, 'memory.first')}</Txt> : null}
      {v && query.trim() && !sections.length ? <Txt testID="memory-no-match" role="body" tone="inkSoft">{t(lang, 'memory.noMatch')}</Txt> : null}
      {m.note && !split && m.open === null && atSection === null ? <MemoryNote m={m} /> : null}
      {sections.map(s => (
        <View key={s.name} style={{ gap: phone ? space.s : 0 }}>
          <Txt role="meta" tone="inkSoft" accessibilityRole="header">{s.name}</Txt>
          {s.items.map((it, i) => {
            const open = it.id !== null && m.open === it.id
            const from = open && !split ? sourceLine(it, lang) : null
            return <Fragment key={it.id ?? it.text}>
              {s.name === atSection && at!.index === i ? <MemoryNote m={m} /> : null}
              <View style={phone ? { paddingVertical: space.s, gap: space.s } : { gap: space.s, paddingBottom: open && !split ? space.m : 0, borderBottomWidth: 1, borderBottomColor: c.hair }}>
                <Pressable testID={`memory-item-${it.id ?? 'x'}`} accessibilityRole="button" accessibilityState={{ expanded: open }} disabled={!it.id}
                  onPress={() => m.toggle(it.id, s.name, i)} style={({ pressed }) => ({ minHeight: phone ? row.minHeight.phone : componentAppearance.identity.headerTarget, paddingVertical: phone ? row.paddingY : space.s, gap: row.gap, flexDirection: 'row', alignItems: 'center', opacity: pressed ? componentAppearance.iconButton.pressedOpacity : 1, ...(open && split ? { backgroundColor: c.rail, borderRadius: radius.nav, marginHorizontal: -space.s, paddingHorizontal: space.s } : {}) })}>
                  <Txt role="body" content="user" style={{ flex: 1 }}>{memoryLine(it)}</Txt>
                  {it.id ? <Icon name={open && !split ? 'chevronDown' : 'chevronRight'} size={16} color={c.inkSoft} /> : null}
                </Pressable>
                {/* 从别的助手导入的(PR 440):点开才显示出处 */}
                {from ? <Txt testID="memory-source" role="caption" tone="inkSoft">{from}</Txt> : null}
                {it.id && open && !split ? (
                  <View testID="memory-fix" style={{ padding: space.l, gap: space.m, borderWidth: 1, borderColor: c.hair, borderRadius: radius.sheet }}>
                    <Fix m={m} item={{ ...it, id: it.id }} surface={surface} />
                    <MemoryNote m={m} />
                  </View>
                ) : null}
              </View>
            </Fragment>
          })}
          {s.name === atSection && at!.index >= s.items.length ? <MemoryNote m={m} /> : null}
        </View>
      ))}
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
