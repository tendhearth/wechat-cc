import { useCallback, useEffect, useRef, useState } from 'react'
import { Pressable, TextInput, View } from 'react-native'
import type { AssignmentBaseT, AssignmentRowT } from '@wechat-cc/protocol/desktop-api'
import { t } from '../i18n'
import { useLang } from '../i18n/useLang'
import { assignmentWords, baseWords, choices, pickedId, whoLine, whyLines } from '../view/assignments'
import { Icon } from './Icon'
import type { Surface } from './MemoryFacts'
import { componentAppearance, space } from './tokens'
import { Txt } from './Txt'
import { useTheme } from './useTheme'

/** base:老后台不带 ⇒ 下面两行不画。 */
export interface AssignmentsView { rows: AssignmentRowT[]; base?: AssignmentBaseT | undefined }

export interface AssignmentsSource {
  load(): Promise<AssignmentsView>
  /** provider null = 自动;`default` 换默认的那家,`model` 定某一家平时用的模型(null = 不定)。回改完的整份。 */
  set(job: AssignmentRowT['id'] | 'default' | 'model', provider: string | null, model: string | null): Promise<AssignmentsView>
  /** 那一家有哪些模型;列不出来 ⇒ 空。 */
  models(provider: string): Promise<Array<{ id: string; displayName?: string }>>
  /** 失败时后台给的那个码。 */
  codeOf(error: unknown): string
}

/** 「谁来做」:一件活一行,点开就地换。手机和桌面是同一份。seq 变了就重读。 */
export type AssignmentsFocus = AssignmentRowT['id'] | 'default' | 'models'

export function Assignments({ source, surface = 'phone', seq = 0, here = false, focus }: { source: AssignmentsSource; surface?: Surface; seq?: number
  /** 当手的电脑看它自己:只有「没点名时交给谁」和各家用的模型。 */
  here?: boolean
  /** 从别处带过来:先展开这一行。 */
  focus?: AssignmentsFocus | undefined }) {
  const { c } = useTheme()
  const lang = useLang(), zh = lang === 'zh-Hans'
  const [view, setView] = useState<AssignmentsView | null>(null)
  const [failed, setFailed] = useState<string | null>(null)
  const [open, setOpen] = useState<AssignmentsFocus | null>(null)
  /** 「各家用的模型」里点开的那家,和手写的模型名。 */
  const [service, setService] = useState<string | null>(null)
  const [typed, setTyped] = useState('')
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState<string | null>(null)
  const [models, setModels] = useState<{ provider: string; list: Array<{ id: string; displayName?: string }> } | null>(null)
  // 晚回来的旧读数不许盖住刚改完的
  const turn = useRef(0)

  const load = useCallback(async () => {
    const mine = ++turn.current
    try { const next = await source.load(); if (mine === turn.current) { setView(next); setFailed(null) } }
    catch (e) { if (mine === turn.current) setFailed(source.codeOf(e)) }
  }, [source])
  useEffect(() => { void load() }, [load, seq])
  useEffect(() => { if (focus) setOpen(focus) }, [focus, seq])

  const rows = here && view ? [] : view?.rows, base = view?.base
  const answering = rows?.find(r => r.id === 'chat')?.now?.id
  const asking = open === 'chat' ? answering : open === 'models' ? service : null
  useEffect(() => {
    if (!asking) return
    let on = true
    source.models(asking).then(list => { if (on) setModels({ provider: asking, list }) }, () => { if (on) setModels({ provider: asking, list: [] }) })
    return () => { on = false }
  }, [asking, source])

  async function pick(job: AssignmentRowT['id'] | 'default' | 'model', provider: string | null, model: string | null = null) {
    if (busy) return
    const mine = ++turn.current
    setBusy(true); setNote(null)
    try { const next = await source.set(job, provider, model); if (mine === turn.current) setView(next) }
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

  const words = baseWords(lang, here)
  /** 一行:标题、现在是什么、一两句说明;点开在原地。 */
  const head = (id: NonNullable<typeof open>, title: string, value: string | null, lines: readonly string[], shown: boolean) => (
    <Pressable testID={`assignment-${id}-open`} accessibilityRole="button" accessibilityState={{ expanded: shown }} aria-expanded={shown} onPress={() => { setNote(null); setService(null); setOpen(shown ? null : id) }}
      style={({ pressed }) => ({ flexDirection: 'row', alignItems: 'center', gap: row.gap, paddingVertical: space.m, opacity: pressed ? 0.7 : 1 })}>
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <Txt role="caption" tone="inkSoft">{title}</Txt>
        {value ? <Txt role="body">{value}</Txt> : null}
        {lines.map(line => <Txt key={line} role="caption" tone="inkSoft">{line}</Txt>)}
      </View>
      <Icon name={shown ? 'chevronDown' : 'chevronRight'} />
    </Pressable>
  )
  const trouble = note ? <Txt testID="assignments-note" role="caption" tone="bad" accessibilityLiveRegion="polite">{note}</Txt> : null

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
        const base = r.options.find(o => o.id === r.now?.id)?.model ?? null, own = r.ownModel ?? null
        return (
          <View key={r.id} testID={`assignment-${r.id}`} style={{ borderTopWidth: i ? 1 : 0, borderTopColor: c.hair }}>
            {head(r.id, words.title, r.now ? whoLine(r.now) : zh ? '现在没人做' : 'Nobody right now', whyLines(r, lang), shown)}
            {shown ? (
              <View accessibilityRole="radiogroup" accessibilityLabel={words.title} style={{ paddingBottom: space.m }}>
                <Txt role="caption" tone="inkSoft" style={{ paddingBottom: space.s }}>{words.hint}</Txt>
                {option(`assignment-${r.id}-auto`, zh ? '自动' : 'Automatic', r.automatic && (zh ? `现在会选 ${whoLine(r.automatic)}` : `Right now: ${whoLine(r.automatic)}`), picked === null, () => void pick(r.id, null))}
                {choices(r).map(o => option(`assignment-${r.id}-${o.id}`, o.name, o.model, picked === o.id, () => void pick(r.id, o.id)))}
                {trouble}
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
      {base ? <>
        <View testID="assignment-default" style={{ borderTopWidth: here ? 0 : 1, borderTopColor: c.hair }}>
          {head('default', words.defaultTitle, whoLine(base.next ?? base.now), base.next ? [words.waiting(base.now.name)] : [], open === 'default')}
          {open === 'default' ? (
            <View accessibilityRole="radiogroup" accessibilityLabel={words.defaultTitle} style={{ paddingBottom: space.m }}>
              <Txt role="caption" tone="inkSoft" style={{ paddingBottom: space.s }}>{words.defaultHint}</Txt>
              {base.options.map(o => option(`assignment-default-${o.id}`, o.name, o.model, o.id === (base.next ?? base.now).id, () => void pick('default', o.id)))}
              {trouble}
            </View>
          ) : null}
        </View>
        <View testID="assignment-models-row" style={{ borderTopWidth: 1, borderTopColor: c.hair }}>
          {head('models', words.modelsTitle, null, [words.modelsHint], open === 'models')}
          {open === 'models' ? base.models.map(s => {
            const shown = service === s.id, list = models?.provider === s.id ? models.list.filter(m => m.id && m.id !== 'default') : null
            const extra = s.own && list && !list.some(m => m.id === s.own) ? [{ id: s.own }] : []
            return (
              <View key={s.id} testID={`assignment-service-${s.id}`} style={{ paddingLeft: space.m }}>
                <Pressable testID={`assignment-service-${s.id}-open`} accessibilityRole="button" accessibilityState={{ expanded: shown }} aria-expanded={shown} onPress={() => { setNote(null); setTyped(''); setService(shown ? null : s.id) }}
                  style={({ pressed }) => ({ flexDirection: 'row', alignItems: 'center', gap: row.gap, minHeight, paddingVertical: space.xs, opacity: pressed ? 0.7 : 1 })}>
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <Txt role="small">{s.name}</Txt>
                    <Txt role="caption" tone="inkSoft">{s.model ?? words.own}</Txt>
                  </View>
                  <Icon name={shown ? 'chevronDown' : 'chevronRight'} />
                </Pressable>
                {shown ? (
                  <View accessibilityRole="radiogroup" accessibilityLabel={s.name} style={{ paddingBottom: space.m }}>
                    {list === null ? <Txt role="caption" tone="inkSoft">{t(lang, 'progress.loading')}</Txt> : <>
                      {s.canClear ? option(`assignment-service-${s.id}-default`, words.own, null, s.own === null, () => void pick('model', s.id)) : null}
                      {[...extra, ...list].map((m: { id: string; displayName?: string }) => option(`assignment-service-${s.id}-${m.id}`, m.displayName || m.id, null, s.own === m.id, () => void pick('model', s.id, m.id)))}
                      {list.length ? null : <TextInput testID={`assignment-service-${s.id}-typed`} accessibilityLabel={words.typed} placeholder={words.typed} placeholderTextColor={c.inkSoft} value={typed} onChangeText={setTyped}
                        autoCapitalize="none" autoCorrect={false} spellCheck={false} maxLength={120} editable={!busy} onSubmitEditing={() => { const id = typed.trim(); if (id) void pick('model', s.id, id) }}
                        style={{ minHeight, color: c.ink, borderBottomWidth: 1, borderBottomColor: c.hair }} />}
                    </>}
                    {trouble}
                  </View>
                ) : null}
              </View>
            )
          }) : null}
        </View>
      </> : null}
    </View>
  )
}
