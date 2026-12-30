import { useRouter } from 'expo-router'
import { useMemo } from 'react'
import { KeyboardAvoidingView, Platform, ScrollView, View } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import { BackendError } from '../backend/types'
import { t } from '../i18n'
import { useLang } from '../i18n/useLang'
import { useBackendCtx } from '../state/BackendProvider'
import { useConnection, useQuery } from '../state/hooks'
import { Assignments, type AssignmentsSource } from '../ui/Assignments'
import { ConnectionNotice } from '../ui/ConnectionNotice'
import { space } from '../ui/tokens'
import { TopBar } from '../ui/TopBar'
import { useTheme } from '../ui/useTheme'
import { canSubmit } from '../view/connection'

// 「谁来做」:和桌面设置里的是同一份画面(ui/Assignments)。改的都是家里那台的设置。
export default function AssignmentsScreen() {
  const { c } = useTheme()
  const lang = useLang()
  const router = useRouter()
  const { backend } = useBackendCtx()
  const online = canSubmit(useConnection())
  // 对话底下那个模型名、交办时先选中谁,读的是另外两份:这里换了,它们也要跟着变
  const { refresh: chat } = useQuery('chatModel', () => backend.chatModel(), { enabled: false })
  const { refresh: entry } = useQuery('entryOptions', l => backend.entryOptions(l), { enabled: false })
  const source = useMemo<AssignmentsSource>(() => ({
    load: () => backend.assignments(),
    set: async (job, provider, model) => {
      const next = await backend.setAssignment(job, provider, model)
      void chat(); void entry()
      return next
    },
    models: async provider => (await backend.entryModels(provider)).models,
    codeOf: e => e instanceof BackendError ? e.code : 'unknown',
  }), [backend, chat, entry])
  return (
    <SafeAreaView edges={['top', 'bottom']} style={{ flex: 1, backgroundColor: c.paper }}>
      <TopBar title={t(lang, 'settings.assignments')} onBack={() => (router.canGoBack() ? router.back() : router.replace('/'))} />
      <View style={{ paddingHorizontal: space.xl }}><ConnectionNotice /></View>
      <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
        <ScrollView keyboardDismissMode="on-drag" keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingHorizontal: space.xl, paddingBottom: space.xxl }}>
          <Assignments source={source} seq={online ? 1 : 0} />
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  )
}
