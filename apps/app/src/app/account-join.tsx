import { useIsFocused, useLocalSearchParams, useRouter } from 'expo-router'
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { AppState, Platform } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import type { PhoneJoinClient } from '../account/join-client'
import { ACCOUNT_ENABLED, useAccountSurface } from '../account/native'
import type { AccountSession } from '../account/session'
import { t } from '../i18n'
import { useLang } from '../i18n/useLang'
import { sameCredential } from '../net/computer-pairings'
import { useSession } from '../state/session'
import { Button } from '../ui/Button'
import { space } from '../ui/tokens'
import { Txt } from '../ui/Txt'
import { useTheme } from '../ui/useTheme'

export default function AccountJoin() {
  const { session, join } = useAccountSurface()
  return ACCOUNT_ENABLED && session && join ? <Waiting session={session} join={join} /> : null
}

function Waiting({ session, join }: { session: AccountSession; join: PhoneJoinClient }) {
  const { computerId } = useLocalSearchParams<{ computerId?: string }>()
  const accountState = useSyncExternalStore(session.subscribe, session.getSnapshot)
  const state = useSyncExternalStore(join.subscribe, join.getSnapshot)
  const lang = useLang()
  const router = useRouter()
  const { c } = useTheme()
  const focused = useIsFocused()
  const pairing = useSession()
  const latest = useRef(pairing)
  latest.current = pairing
  const [now, setNow] = useState(Date.now)
  const computer = accountState.computers?.find(p => p.computerId === computerId)
  const requested = computer && pairing.canPair(computer.computerId) && !pairing.computers.some(p => p.daemonId === computerId)
    ? { ...computer, phoneName: Platform.OS === 'ios' ? 'Tendhearth · iPhone' : 'Tendhearth · Android' }
    : undefined
  const request = useRef(requested)
  request.current = requested
  const handled = useRef(state)

  useEffect(() => {
    if (!focused || !latest.current.multiComputer) return
    const account = session.joinScope()
    if (!account) return
    // 客户端跨页面共享，刚进来时的 connected 可能属于上一次连接。
    handled.current = join.getSnapshot()
    join.bind(account, async (record, current) => {
      if (latest.current.computers.some(p => sameCredential(p, record))) {
        if (!await latest.current.selectComputer(record.daemonId)) throw new Error('pairing_changed')
        return
      }
      await latest.current.setPaired(record, undefined, current)
    })
    const update = (status: string | null) => {
      setNow(Date.now())
      void join.setForeground(status === 'active')
    }
    const listener = AppState.addEventListener('change', update)
    setNow(Date.now())
    void join.enter(request.current, AppState.currentState === 'active')
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => {
      listener.remove()
      clearInterval(timer)
      join.setForeground(false)
    }
  }, [focused, accountState.phase, join, session, computerId])

  useEffect(() => {
    if (!focused || accountState.phase !== 'signedIn' || state.phase !== 'connected' || handled.current === state ||
        pairing.pairingTransition || pairing.pairing?.daemonId !== state.computerId ||
        (computerId && computerId !== state.computerId)) return
    handled.current = state
    // 首次连接时栈底是欢迎页，返回键不应再回到登录流程。
    router.dismissAll()
    router.replace('/')
  }, [focused, accountState.phase, state, pairing.pairingTransition, pairing.pairing, computerId, router])

  const remaining = state.phase === 'pending' ? Math.max(0, state.expiresAt - Math.floor(now / 1000)) : 0
  const resumable = state.phase === 'error' && ['offline', 'storage', 'limited', 'identity'].includes(state.problem)

  return <SafeAreaView style={{ flex: 1, justifyContent: 'center', backgroundColor: c.paper, padding: space.xl, gap: space.m }}>
    <Txt role="item" content="user">{state.phase === 'idle' ? computer?.name : state.label}</Txt>
    <Txt role="body" testID={`account-join-${state.phase}`} accessibilityLiveRegion="polite">
      {t(lang, accountState.phase !== 'signedIn' ? 'join.relogin' : state.phase === 'error' ? `join.${state.problem}` : `join.${state.phase}`)}
    </Txt>
    {state.phase === 'pending' && remaining > 0 ? <>
      <Txt role="code" selectable testID="account-join-code">{state.code}</Txt>
      <Txt role="meta" tone="inkSoft">{t(lang, 'join.remaining', { time: `${Math.floor(remaining / 60)}:${String(remaining % 60).padStart(2, '0')}` })}</Txt>
      <Txt role="meta" tone="inkSoft" testID="account-join-wechat">{t(lang, 'join.wechat', { code: state.code })}</Txt>
    </> : null}
    {resumable ? <Button kind="primary" label={t(lang, 'common.retry')} onPress={() => void join.enter(request.current)} /> : null}
    {state.phase === 'opening' || state.phase === 'pending' || state.phase === 'saving' || resumable
      ? <Button kind="secondary" label={t(lang, 'common.cancel')} onPress={() => void join.cancel()} />
      : null}
    <Button kind="secondary"
      label={t(lang, state.phase === 'error' && state.problem === 'relogin' ? 'join.signInAgain' : 'account.backToComputers')}
      onPress={() => {
        if (state.phase === 'error' && state.problem === 'relogin') void session.joinScope()?.requireLogin()
        router.back()
      }} />
  </SafeAreaView>
}
