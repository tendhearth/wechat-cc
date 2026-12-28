import { useRouter } from 'expo-router'
import { ScrollView } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import { useLang } from '../i18n/useLang'
import { TopBar } from '../ui/TopBar'
import { TopicList } from '../ui/TopicList'
import { space } from '../ui/tokens'
import { useTheme } from '../ui/useTheme'
import { WelcomeGate } from '../ui/WelcomeGate'

export default function Topics() { return <WelcomeGate><TopicsList /></WelcomeGate> }

export function TopicsList() {
  const zh = useLang() === 'zh-Hans', router = useRouter(), { c } = useTheme()
  return <SafeAreaView edges={['top', 'bottom']} style={{ flex: 1, backgroundColor: c.paper }}>
    <TopBar title={zh ? '更多话题' : 'More topics'} onBack={() => router.canGoBack() ? router.back() : router.replace('/')} />
    <ScrollView contentContainerStyle={{ padding: space.xl, gap: space.m }}>
      <TopicList onOpen={id => router.push(`/topic?id=${encodeURIComponent(id)}&open=1`)} />
    </ScrollView>
  </SafeAreaView>
}
