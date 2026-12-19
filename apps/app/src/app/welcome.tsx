import { useFocusEffect, useRouter } from 'expo-router'
import { useCallback, useState } from 'react'
import { BackHandler, Platform, Pressable, ScrollView, View } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import { ACCOUNT_ENABLED } from '../account/native'
import { t } from '../i18n'
import { useLang } from '../i18n/useLang'
import { secondaryText as st } from '../i18n/minimal-secondary'
import { useBackendCtx } from '../state/BackendProvider'
import { useConnection } from '../state/hooks'
import { useSession } from '../state/session'
import { AccountPanel, useAccountRefreshControl } from '../ui/AccountPanel'
import { Button } from '../ui/Button'
import { CCFigure } from '../ui/CCFigure'
import { TopBar } from '../ui/TopBar'
import { space } from '../ui/tokens'
import { Txt } from '../ui/Txt'
import { useTheme } from '../ui/useTheme'
import { ccPresence } from '../view/presence'

// 登录和选电脑都留在欢迎页。只有选择示例或完成配对才算看过欢迎页。
export default function Welcome() {
  const { c } = useTheme()
  const lang = useLang()
  const router = useRouter()
  const conn = useConnection()
  const demo = useBackendCtx().backend.mode === 'demo'
  const { markWelcomeSeen, staleNotice } = useSession()
  const [account, setAccount] = useState(false)
  const refreshControl = useAccountRefreshControl(account)
  useFocusEffect(useCallback(() => {
    if (!account || Platform.OS !== 'android') return
    const sub = BackHandler.addEventListener('hardwareBackPress', () => { setAccount(false); return true })
    return () => sub.remove()
  }, [account]))
  if (account) return (
    <SafeAreaView style={{ flex: 1, backgroundColor: c.paper }}>
      <TopBar title={t(lang, 'account.title')} onBack={() => setAccount(false)} />
      <ScrollView refreshControl={refreshControl} contentContainerStyle={{ paddingHorizontal: space.xl, paddingBottom: space.xxl }}>
        <AccountPanel welcome />
      </ScrollView>
    </SafeAreaView>
  )
  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: c.paper }}>
      <ScrollView testID="welcome-scroll" contentContainerStyle={{ flexGrow: 1 }}>
      <View style={{ flexGrow: 1, paddingVertical: space.xl, justifyContent: 'center', alignItems: 'center', paddingHorizontal: space.xl, gap: space.l }}>
        <CCFigure size={144} presence={ccPresence(conn, { demo })} />
        <Txt role="display" voice="brand" accessibilityRole="header" style={{ textAlign: 'center' }}>{st(lang, 'welcome')}</Txt>
        <Txt role="body" tone="inkSoft" style={{ textAlign: 'center' }}>{st(lang, 'welcomeBody')}</Txt>
        {staleNotice ? <Txt testID="welcome-stale" role="body" tone="inkSoft" style={{ textAlign: 'center' }}>{t(lang, 'welcome.stale')}</Txt> : null}
      </View>
      <View style={{ paddingHorizontal: space.xl, paddingBottom: space.xl, gap: space.m }}>
        <Txt testID="welcome-how-to" role="meta" tone="inkSoft" style={{ textAlign: 'center' }}>{t(lang, 'welcome.howTo')}</Txt>
        <Button kind="primary" testID="welcome-pair" label={t(lang, 'welcome.pair')} onPress={() => router.push('/pair')} />
        {ACCOUNT_ENABLED ? <Button kind="primary" testID="welcome-account" label={t(lang, 'welcome.account')} onPress={() => setAccount(true)} /> : null}
        <Pressable testID="welcome-look-first" accessibilityRole="button" accessibilityLabel={t(lang, 'welcome.lookFirst')} style={{ minHeight: 44, alignItems: 'center', justifyContent: 'center' }}
          onPress={() => { markWelcomeSeen(); router.replace('/') }}>
          <Txt role="body" tone="inkSoft">{t(lang, 'welcome.lookFirst')}</Txt>
        </Pressable>
      </View>
      </ScrollView>
    </SafeAreaView>
  )
}
