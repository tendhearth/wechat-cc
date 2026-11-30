import { Redirect, useRouter } from 'expo-router'
import { useRef, useState } from 'react'
import { ScrollView } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import { t } from '../i18n'
import { useLang } from '../i18n/useLang'
import { useSession } from '../state/session'
import { Button } from '../ui/Button'
import { LinkRow } from '../ui/Rows'
import { TopBar } from '../ui/TopBar'
import { Txt } from '../ui/Txt'
import { space } from '../ui/tokens'

export default function Computers() {
  const { computers, pairing, multiComputer, pairingTransition, selectComputer } = useSession()
  const router = useRouter()
  const lang = useLang()
  const selecting = useRef(false)
  const [error, setError] = useState(false)
  if (!multiComputer) return <Redirect href="/" />
  const pick = async (id: string) => {
    if (selecting.current || pairingTransition) return
    selecting.current = true
    setError(false)
    try {
      if (await selectComputer(id)) router.dismissTo('/')
    } catch { setError(true) }
    finally { selecting.current = false }
  }
  return <SafeAreaView edges={['top', 'bottom']} style={{ flex: 1 }}>
    <TopBar title={t(lang, 'computers.title')} onBack={() => router.dismissTo('/')} />
    <ScrollView testID="paired-computers" contentContainerStyle={{ paddingHorizontal: space.xl, gap: space.m }}>
      {computers.map((p, i) => <LinkRow key={p.daemonId} icon="monitor" testID={`paired-computer-${i}`}
        label={p.label ?? t(lang, 'computers.name', { id: p.daemonId.slice(-6) })} content="user"
        trailing={p.daemonId === pairing?.daemonId ? t(lang, 'computers.current') : undefined}
        onPress={() => void pick(p.daemonId)} />)}
      {error ? <Txt role="bubble" accessibilityLiveRegion="polite">{t(lang, 'pair.sessionReadFailed')}</Txt> : null}
      <Button kind={computers.length ? 'secondary' : 'primary'} testID="computers-pair" label={t(lang, 'computers.add')} onPress={() => router.push('/pair')} />
    </ScrollView>
  </SafeAreaView>
}
