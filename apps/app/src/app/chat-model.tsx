import { useRouter } from 'expo-router'
import { useState } from 'react'
import { KeyboardAvoidingView, Platform, Pressable, ScrollView, View } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import { BackendError } from '../backend/types'
import { t } from '../i18n'
import { useLang } from '../i18n/useLang'
import { useBackendCtx } from '../state/BackendProvider'
import { useConnection, useQuery } from '../state/hooks'
import { canSubmit } from '../view/connection'
import { TextField } from '../ui/TextField'
import { Button } from '../ui/Button'
import { Icon } from '../ui/Icon'
import { ConnectionNotice } from '../ui/ConnectionNotice'
import { TopBar } from '../ui/TopBar'
import { space } from '../ui/tokens'
import { Txt } from '../ui/Txt'
import { useTheme } from '../ui/useTheme'

// 跟 CC 说用哪个后端 / 模型(2026-10-06,对标 Paseo / Orca 手机上换模型;与微信 `/api <模型>` 同一处):
// 只影响主人这条对话,下一句生效。模型列表借交办的模型目录(Claude / Codex 有),没有就手写;「跟随全局」= 不钉。
const MODEL_ID = /^[A-Za-z0-9._/:[\]-]{1,120}$/

export default function ChatModel() {
  const { c } = useTheme()
  const lang = useLang()
  const router = useRouter()
  const { backend } = useBackendCtx()
  const online = canSubmit(useConnection())
  const current = useQuery('chatModel', () => backend.chatModel(), { refreshOnMount: true })
  const v = current.data
  const [draft, setDraft] = useState<{ provider: string; model: string | null; custom: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState<string | null>(null)
  const { provider, model, custom } = draft ?? { provider: v?.provider ?? null, model: v?.model ?? null, custom: '' }
  const catalog = useQuery(`chatModelCatalog:${provider ?? ''}`, () => backend.entryModels(provider!), { enabled: !!provider })
  const models = catalog.data?.models ?? []
  const chosen = custom.trim() ? custom.trim() : model
  const modelOutsideCatalog = model && !models.some(item => item.id === model) ? model : null
  const invalid = !!custom.trim() && !MODEL_ID.test(custom.trim())
  const changed = !!v && !!provider && (provider !== v.provider || chosen !== v.model)
  const canSave = online && changed && current.fresh && !current.loading && !current.error && !invalid

  function edit(next: NonNullable<typeof draft>) {
    setDraft(!next.custom && next.provider === v?.provider && next.model === v?.model ? null : next)
    setNote(null)
  }

  const save = async () => {
    if (!provider || !canSave || busy) return
    setBusy(true); setNote(null)
    try {
      const saved = await backend.setChatModel(provider, chosen)
      await current.refresh(async () => saved)
      setDraft(null)
      setNote(t(lang, 'chatModel.saved'))
    }
    catch (e) { setNote(t(lang, e instanceof BackendError && e.code === 'unknown_provider' ? 'chatModel.unknown' : 'chatModel.failed')) }
    finally { setBusy(false) }
  }
  const option = (testID: string, label: string, selected: boolean, onPress: () => void, hint?: string) => (
    <Pressable key={testID} testID={testID} accessibilityRole="radio" accessibilityState={{ selected, disabled: busy }} disabled={busy}
      onPress={() => { setNote(null); onPress() }}
      style={({ pressed }) => ({ flexDirection: 'row', alignItems: 'center', gap: space.m, minHeight: 44, paddingVertical: space.m, opacity: pressed ? 0.7 : 1 })}>
      <View style={{ width: 18 }}>{selected ? <Icon name="check" color={c.inkSoft} /> : null}</View>
      <View style={{ flex: 1 }}>
        <Txt role="bubble" content="user">{label}</Txt>
        {hint ? <Txt role="caption" tone="inkSoft">{hint}</Txt> : null}
      </View>
    </Pressable>
  )

  return (
    <SafeAreaView edges={['top', 'bottom']} style={{ flex: 1, backgroundColor: c.paper }}>
      <TopBar title={t(lang, 'chatModel.title')} onBack={() => (router.canGoBack() ? router.back() : router.replace('/'))} />
      <View style={{ paddingHorizontal: space.xl }}><ConnectionNotice /></View>
      <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
        <ScrollView keyboardDismissMode="on-drag" keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingHorizontal: space.xl, paddingBottom: space.xl, gap: space.l }}>
          {!v || current.error ? (
            <View style={{ gap: space.m }}>
              <Txt testID="chat-model-state" role="meta" tone="inkSoft" accessibilityLiveRegion="polite">
                {t(lang, current.error && !current.loading ? 'chatModel.unavailable' : 'progress.loading')}
              </Txt>
              {current.error ? <Button kind="secondary" testID="chat-model-retry" label={t(lang, 'common.retry')}
                disabled={!online} busy={current.loading} onPress={() => void current.refresh()} /> : null}
            </View>
          ) : null}
          {v && v.mode !== 'solo' ? <Txt role="meta" tone="inkSoft">{t(lang, 'chatModel.multi', { mode: v.mode })}</Txt> : null}
          {v ? (
            <View style={{ gap: space.xs }}>
              <Txt role="caption" tone="inkSoft" accessibilityRole="header">{t(lang, 'chatModel.provider')}</Txt>
              {v.providers.map(p => option(`chat-model-provider-${p.id}`, p.name, provider === p.id, () => { if (provider !== p.id) edit({ provider: p.id, model: null, custom: '' }) }))}
            </View>
          ) : null}
          {v && provider ? (
            <View style={{ gap: space.xs }}>
              <Txt role="caption" tone="inkSoft" accessibilityRole="header">{t(lang, 'chatModel.model')}</Txt>
              {option('chat-model-default', t(lang, 'chatModel.followGlobal'), !custom.trim() && model === null, () => edit({ provider, model: null, custom: '' }),
                provider === v.provider && v.globalModel ? v.globalModel : undefined)}
              {models.map(m => option(`chat-model-${m.id}`, m.displayName || m.id, !custom.trim() && model === m.id, () => edit({ provider, model: m.id, custom: '' }), m.displayName && m.displayName !== m.id ? m.id : undefined))}
              {modelOutsideCatalog ? option(`chat-model-${modelOutsideCatalog}`, modelOutsideCatalog, !custom.trim(), () => edit({ provider, model, custom: '' })) : null}
              <TextField testID="chat-model-custom" value={custom} onChangeText={text => edit({ provider, model, custom: text })} editable={!busy}
                placeholder={t(lang, 'chatModel.customPlaceholder')} autoCapitalize="none" autoCorrect={false} returnKeyType="done"
                style={{ marginTop: space.s, paddingVertical: space.s, borderBottomWidth: 1, borderBottomColor: invalid ? c.bad : c.hair }} />
              {invalid ? <Txt role="caption" tone="bad">{t(lang, 'chatModel.invalid')}</Txt> : null}
            </View>
          ) : null}
          {v ? (
            <Button kind="primary" testID="chat-model-save" label={t(lang, 'chatModel.save')} busy={busy || current.loading} disabled={!canSave} onPress={() => void save()} />
          ) : null}
          {note ? <Txt testID="chat-model-note" role="meta" tone="inkSoft" accessibilityLiveRegion="polite">{note}</Txt> : null}
          <Txt role="caption" tone="inkSoft">{t(lang, 'chatModel.scope')}</Txt>
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  )
}
