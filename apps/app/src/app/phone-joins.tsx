import { Redirect, useRouter } from 'expo-router'
import { ScrollView } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import { ACCOUNT_ENABLED } from '../account/native'
import { t } from '../i18n'
import { useLang } from '../i18n/useLang'
import { useSession } from '../state/session'
import { PhoneJoinCards } from '../ui/PhoneJoinCards'
import { TopBar } from '../ui/TopBar'
import { space } from '../ui/tokens'
import { useTheme } from '../ui/useTheme'

export default function PhoneJoins() {
  const { pairing } = useSession()
  const router = useRouter()
  const lang = useLang()
  const { c } = useTheme()
  if (!ACCOUNT_ENABLED || !pairing) return <Redirect href="/" />
  return <SafeAreaView style={{ flex: 1, backgroundColor: c.paper }}>
    <TopBar title={t(lang, 'join.approvalTitle')} onBack={() => router.canGoBack() ? router.back() : router.replace('/')} />
    <ScrollView contentContainerStyle={{ padding: space.xl }}><PhoneJoinCards /></ScrollView>
  </SafeAreaView>
}
