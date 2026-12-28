import { useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router'
import { useCallback, useEffect, useRef, useState } from 'react'
import { SafeAreaView } from 'react-native-safe-area-context'
import { uuid } from '../net/uuid'
import { TopBar } from '../ui/TopBar'
import { TopicDetail, type TopicNav } from '../ui/TopicDetail'
import { useTheme } from '../ui/useTheme'
import { WelcomeGate } from '../ui/WelcomeGate'

export default function Topic() { return <WelcomeGate><TopicBubble /></WelcomeGate> }

export function TopicBubble() {
  const { id = '', open } = useLocalSearchParams<{ id?: string; open?: string }>()
  const router = useRouter(), { c } = useTheme()
  const folded = useRef(false), [slept, setSlept] = useState(false)
  useEffect(() => { folded.current = false }, [id, open])
  const back = () => { folded.current = true; if (router.canGoBack()) router.back(); else router.replace('/') }
  const leave = useRef(back)
  leave.current = back
  // A background revision must not pop the matter the owner is reading above
  // this sheet. Fold only when this selection itself is focused again.
  useFocusEffect(useCallback(() => { if (slept && !folded.current) leave.current() }, [slept]))
  const matter = (matterId: string) => router.push(`/matter/${encodeURIComponent(matterId)}`)
  const nav: TopicNav = {
    back,
    merged: into => router.replace({ pathname: '/topic', params: { id: into, open: '1' } }),
    openMatter: matter,
    respond: (matterId, s) => s.kind === 'task' && s.requestId ? router.push(`/matter/${encodeURIComponent(matterId)}/decide?request=${encodeURIComponent(s.requestId)}`) : matter(matterId),
    locate: message => router.dismissTo({ pathname: '/', params: { message, reference: '', locate: uuid() } }),
    memory: () => router.push('/memory'),
  }
  return <SafeAreaView edges={['top', 'bottom']} style={{ flex: 1, backgroundColor: c.paper }}>
    <TopicDetail id={id} opened={open === '1'} nav={nav} onSlept={setSlept} header={title => <TopBar title={title} onBack={back} />} />
  </SafeAreaView>
}
