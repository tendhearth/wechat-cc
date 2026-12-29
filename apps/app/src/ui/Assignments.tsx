import { useCallback, useEffect, useRef, useState } from 'react'
import { Pressable, View } from 'react-native'
import type { AssignmentRowT } from '@wechat-cc/protocol/desktop-api'
import { t } from '../i18n'
import { useLang } from '../i18n/useLang'
import { assignmentWords, pickedId, whoLine, whyLines } from '../view/assignments'
import { Icon } from './Icon'
import type { Surface } from './MemoryFacts'
import { componentAppearance, space } from './tokens'
import { Txt } from './Txt'
import { useTheme } from './useTheme'

export interface AssignmentsSource {
  load(): Promise<AssignmentRowT[]>
  /** provider null = 自动;回改完的整份。 */
  set(job: AssignmentRowT['id'], provider: string | null, model: string | null): Promise<AssignmentRowT[]>
  /** 那一家有哪些模型(只有聊天能单独挑)。 */
  models(provider: string): Promise<Array<{ id: string; displayName?: string }>>
  /** 失败时后台给的那个码。 */
  codeOf(error: unknown): string
}

/** 「谁来做」:一件活一行,点开就地换。手机和桌面是同一份。seq 变了就重读。 */
export function Assignments({ source, surface = 'phone', seq = 0 }: { source: AssignmentsSource; surface?: Surface; seq?: number }) {
  const { c } = useTheme()
  const lang = useLang(), zh = lang === 'zh-Hans'
  const [rows, setRows] = useState<AssignmentRowT[] | null>(null)
  const [failed, setFailed] = useState<string | null>(null)
  const [open, setOpen] = useState<AssignmentRowT['id'] | null>(null)
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState<string | null>(null)
  const [models, setModels] = useState<{ provider: string; list: Array<{ id: string; displayName?: string }> } | null>(null)
  // 晚回来的旧读数不许盖住刚改完的
  const turn = useRef(0)

  const load = useCallback(async () => {
    const mine = ++turn.current
    try { const next = await source.load(); if (mine === turn.current) { setRows(next); setFailed(null) } }
    catch (e) { if (mine === turn.current) setFailed(source.codeOf(e)) }
  }, [source])
  useEffect(() => { void load() }, [load, seq])

  const answering = rows?.find(r => r.id === 'chat')?.now?.id
  useEffect(() => {
    if (open !== 'chat' || !answering) return
    let on = true
    source.models(answering).then(list => { if (on) setModels({ provider: answering, list }) }, () => { if (on) setModels({ provider: answering, list: [] }) })
    return () => { on = false }
  }, [open, answering, source])

  async function pick(job: AssignmentRowT['id'], provider: string | null, model: string | null = null) {
    if (busy) return
    const mine = ++turn.current
    setBusy(true); setNote(null)
    try { const next = await source.set(job, provider, model); if (mine === turn.current) setRows(next) }
    catch { setNote(zh ? '没换成，再试一次。' : 'That didn’t save. Try again.') }
    finally { setBusy(false) }
  }

  const row = componentAppearance.matterRow, minHeight = componentAppearance.button.minHeight[surface]
  const option = (id: string, label: string, hint: string | null, selected: boolean, onPress: () => void) => (
    <Pressable key={id} testID={id} accessibilityRole="radio" accessibilityState={{ checked: selected, disabled: busy }} aria-checked={selected} disabled={busy} onPress={() => { if (!selected) onPress() }}
      style={({ pressed }) => ({ flexDirection: 'row', alignItems: 'center', gap: space.s, minHeight, paddingVertical: space.xs, opacity: busy || pressed ? 0.6 : 1 })}>
      <View style={{ width: 18 }}>{selected ? <Icon name="check" size={16} color={c.ink} /> : null}</View>
      <View style={{ flex: 1, minWidth: 0 }}>
        <Txt role="small">{label}</Txt>
        {hint ? <Txt role="caption" tone="inkSoft">{hint}</Txt> : null}
      </View>
    </Pressable>
  )

  if (!rows) return (
    <View testID="assignments" style={{ gap: space.s, alignItems: 'flex-start' }}>
      <Txt testID="assignments-state" role="small" tone="inkSoft" accessibilityLiveRegion="polite">{
        failed === null ? t(lang, 'progress.loading')
        : failed === 'home_disconnected' ? (zh ? '家里的电脑没连上，暂时读不到。' : 'Your home computer isn’t connected, so this can’t be read right now.')
        : failed === 'not_found' || failed === 'route_not_allowed' ? (zh ? '家里的 CC 还不支持，更新后再来。' : 'CC at home doesn’t support this yet. Update it and come back.')
        : zh ? '暂时读不到。' : 'This can’t be read right now.'}</Txt>
      {failed === null ? null : <Pressable testID="assignments-retry" accessibilityRole="button" onPress={() => { setFailed(null); void load() }} style={{ minHeight, justifyContent: 'center' }}>
        <Txt role="small" style={{ textDecorationLine: 'underline' }}>{t(lang, 'common.retry')}</Txt></Pressable>}
    </View>
  )

  return (
    <View testID="assignments">
      {rows.map((r, i) => {
        const words = assignmentWords(r.id, lang), shown = open === r.id, picked = pickedId(r)
        const list = r.id === 'chat' && models?.provider === r.now?.id ? models!.list : []
        // 这条对话单独选的模型;没单独选 ⇒ 跟这家默认的
        const base = r.options.find(o => o.id === r.now?.id)?.model ?? null, own = r.now && r.now.model !== base ? r.now.model : null
        return (
          <View key={r.id} testID={`assignment-${r.id}`} style={{ borderTopWidth: i ? 1 : 0, borderTopColor: c.hair }}>
            <Pressable testID={`assignment-${r.id}-open`} accessibilityRole="button" accessibilityState={{ expanded: shown }} aria-expanded={shown} onPress={() => { setNote(null); setOpen(shown ? null : r.id) }}
              style={({ pressed }) => ({ flexDirection: 'row', alignItems: 'center', gap: row.gap, paddingVertical: space.m, opacity: pressed ? 0.7 : 1 })}>
              <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                <Txt role="caption" tone="inkSoft">{words.title}</Txt>
                <Txt role="body">{r.now ? whoLine(r.now) : zh ? '现在没人做' : 'Nobody right now'}</Txt>
                {whyLines(r, lang).map(line => <Txt key={line} role="caption" tone="inkSoft">{line}</Txt>)}
              </View>
              <Icon name={shown ? 'chevronDown' : 'chevronRight'} />
            </Pressable>
            {shown ? (
              <View accessibilityRole="radiogroup" accessibilityLabel={words.title} style={{ paddingBottom: space.m }}>
                <Txt role="caption" tone="inkSoft" style={{ paddingBottom: space.s }}>{words.hint}</Txt>
                {option(`assignment-${r.id}-auto`, zh ? '自动' : 'Automatic', r.automatic && (zh ? `现在会选 ${whoLine(r.automatic)}` : `Right now: ${whoLine(r.automatic)}`), picked === null, () => void pick(r.id, null))}
                {r.options.map(o => option(`assignment-${r.id}-${o.id}`, o.name, o.model, picked === o.id, () => void pick(r.id, o.id)))}
                {note ? <Txt testID="assignments-note" role="caption" tone="bad" accessibilityLiveRegion="polite">{note}</Txt> : null}
              </View>
            ) : null}
            {shown && r.now && r.why !== 'multi' && list.length > 0 ? (
              <View testID="assignment-models" accessibilityRole="radiogroup" accessibilityLabel={zh ? '模型' : 'Model'} style={{ paddingBottom: space.m }}>
                <Txt role="caption" tone="inkSoft" style={{ paddingBottom: space.s }}>{zh ? `${r.now.name} 用哪个模型` : `Which ${r.now.name} model`}</Txt>
                {option('assignment-model-default', zh ? '跟随默认' : 'Follow the default', base, own === null, () => void pick('chat', r.now!.id))}
                {list.map(m => option(`assignment-model-${m.id}`, m.displayName || m.id, null, own === m.id, () => void pick('chat', r.now!.id, m.id)))}
              </View>
            ) : null}
          </View>
        )
      })}
    </View>
  )
}
