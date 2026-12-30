import { useComputerFixture } from '../state/computer-fixture'
import { removeComputerNotebook } from '../net/notebook-storage'
import { forgetNotebookDrafts, NotebookCache } from '../state/notebook'
import { useFonts } from 'expo-font'
import { DefaultTheme, Redirect, Stack, ThemeProvider, useIsFocused } from 'expo-router'
import { useEffect, useState, type ReactNode } from 'react'
import { StatusBar } from 'expo-status-bar'
import { View } from 'react-native'
import { Button } from '../ui/Button'
import { Txt } from '../ui/Txt'
import { space } from '../ui/tokens'
import { t } from '../i18n'
import { SafeAreaProvider } from 'react-native-safe-area-context'
import { computerPairings, credentials } from '../net/secure-store'
import { inputJournal } from '../net/input-journal-native'
import { keepDraftsOnThisPhone } from '../net/draft-file-native'
import { pushForget, retryRetiredPush } from '../push/native'
import { PushProvider } from '../push/PushProvider'
import { PushRouter } from '../push/PushRouter'
import { BackendProvider } from '../state/BackendProvider'
import { SessionProvider, useSession } from '../state/session'
import { ShareGate } from '../state/ShareGate'
import { useLang } from '../i18n/useLang'
import { FONT_FILES } from '../ui/font-files'
import { palette } from '../ui/tokens'
import { fontGate } from '../ui/type'

// 根布局:语言 = 设置覆盖 ?? 系统(SessionProvider + useLang);页面永远同一张暖纸(spec 2026-10-01 §1.8),不跟系统深浅;本地衬线字体加载完(或出错退回系统字)才画页面;
// 有配对 ⇒ 真后端,否则演示后端,包住全部页面;推送登记(PushProvider)跟着后端走;点通知 / 前台横幅(PushRouter)叠在页面之上;钥匙串读完之前只画底色。首次打开跳 /welcome 的判断在主页 index.tsx 里做。
keepDraftsOnThisPhone()

const removeComputerData = async (scope: string) => {
  forgetNotebookDrafts(scope)
  await removeComputerNotebook(scope)
}

export default function RootLayout() {
  const fixture = useComputerFixture()
  useEffect(() => {
    if (!fixture) void retryRetiredPush()
  }, [fixture])
  return (
    <SafeAreaProvider>
      <SessionProvider key={fixture?.name ?? 'app'}
        store={fixture?.legacy ?? credentials} push={pushForget} inputs={fixture?.inputs ?? inputJournal}
        multi={fixture?.pairings ?? computerPairings} offlineFixture={!!fixture} onRemove={fixture ? undefined : removeComputerData} onRetired={fixture ? undefined : retryRetiredPush}>
        <Themed />
      </SessionProvider>
    </SafeAreaProvider>
  )
}

function Themed() {
  const session = useSession()
  const fixture = useComputerFixture()
  const lang = useLang()
  const [loaded, error] = useFonts(FONT_FILES)
  const c = palette
  const theme = { ...DefaultTheme, colors: { ...DefaultTheme.colors, background: c.paper, card: c.paper, text: c.ink, border: c.hair, primary: c.accent } }
  if (!session.ready || fontGate(loaded, error) === 'wait') return <View style={{ flex: 1, backgroundColor: c.paper, justifyContent: 'center', padding: space.xl, gap: space.l }}>{session.loadError && fontGate(loaded, error) !== 'wait' ? <><Txt role="bubble" tone="inkSoft">{t(lang, 'pair.sessionReadFailed')}</Txt><Button kind="secondary" testID="session-load-retry" label={t(lang, 'input.recoveryRetry')} onPress={session.retryLoad} /></> : null}</View>
  return (
    <BackendProvider lang={lang} backendFactory={fixture?.backend} pairing={session.pairing} inputScope={session.inputScope} pairingEpoch={session.pairingEpoch} pairingTransition={session.pairingTransition} onRevoked={session.dropStoredPairing} onStale={session.forgetStale} bindStop={session.multiComputer ? session.bindStop : undefined} isCurrent={session.multiComputer ? session.isCurrent : undefined}>
      <NotebookCache />
      <PushProvider>
        <ThemeProvider value={theme}>
          <StatusBar style="dark" />
          <Stack screenLayout={session.multiComputer ? ({ route, children }) => <ComputerScreen name={route.name}>{children}</ComputerScreen> : undefined} screenOptions={{ headerShown: false, contentStyle: { backgroundColor: c.paper } }}>
            <Stack.Screen name="index" />
            <Stack.Screen name="computers" />
            <Stack.Screen name="roster" options={{ presentation: 'formSheet', sheetAllowedDetents: [0.55, 1], sheetGrabberVisible: true }} />
            <Stack.Screen name="topic" options={{ presentation: 'formSheet', sheetAllowedDetents: [0.55, 1], sheetGrabberVisible: true }} />
            <Stack.Screen name="welcome" options={{ gestureEnabled: false }} />
            <Stack.Screen name="push-open" options={{ gestureEnabled: false }} />
            <Stack.Screen name="share" options={{ gestureEnabled: false }} />
          </Stack>
          <PushRouter />
          <ShareGate />
        </ThemeProvider>
      </PushProvider>
    </BackendProvider>
  )
}

function ComputerScreen({ name, children }: { name: string; children: ReactNode }) {
  const { pairingEpoch, pairingTransition } = useSession()
  const [openedAt] = useState(pairingEpoch)
  const focused = useIsFocused()
  if (name === 'account-join' || name === 'push-open' || name === 'computers' || name === 'dev-e2e' || name === 'welcome' || name === 'pair') return children
  if (pairingTransition) return null
  if (name === 'index') return children
  if (openedAt !== pairingEpoch) return focused ? <Redirect href="/computers" /> : null
  return children
}
