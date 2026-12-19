import { useIsFocused, useRouter } from 'expo-router'
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { Alert, AppState, Linking, Platform, RefreshControl, View } from 'react-native'
import { alignComputers } from '../account/client'
import { ACCOUNT_ENABLED, useAccountSurface } from '../account/native'
import type { PhoneJoinClient } from '../account/join-client'
import { formatCodeRemaining, type AccountSession } from '../account/session'
import { t, type Lang } from '../i18n'
import { useLang } from '../i18n/useLang'
import { useSession } from '../state/session'
import { Button } from './Button'
import { LinkRow } from './Rows'
import { space } from './tokens'
import { Txt } from './Txt'

type Apple = typeof import('expo-apple-authentication')

const noSubscription = () => () => {}
const noAccount = () => undefined

// 下拉手势属于外层 ScrollView。iOS 留出首个子节点，Android 保留外层控件，
// 否则切换登录状态会重挂内容，触发面板卸载时的 cancelLogin。
export function useAccountRefreshControl(open: boolean) {
  const { session } = useAccountSurface(ACCOUNT_ENABLED && open)
  const state = useSyncExternalStore(session?.subscribe ?? noSubscription, session?.getSnapshot ?? noAccount)
  const [refreshing, setRefreshing] = useState(false)
  const enabled = state?.phase === 'signedIn' && !state.deletionUnconfirmed
  if (!ACCOUNT_ENABLED) return undefined
  if (!enabled && Platform.OS !== 'android') return <></>
  return <RefreshControl enabled={enabled} refreshing={enabled && refreshing} onRefresh={() => {
    if (!enabled || !session) return
    setRefreshing(true)
    void session.reload().finally(() => setRefreshing(false))
  }} />
}

export function AccountPanel({ welcome = false }: { welcome?: boolean }) {
  const lang = useLang()
  const { session, openBrowser, join, deleteEnabled, approveDeletionInFixture } = useAccountSurface()
  if (!session) return <Txt role="meta" tone="inkSoft">{t(lang, 'account.unavailable')}</Txt>
  return <AccountContents session={session} openBrowser={openBrowser} join={join} deleteEnabled={!welcome && deleteEnabled}
    welcome={welcome}
    approveDeletionInFixture={approveDeletionInFixture} />
}

/** 设备短码的倒计时。每秒走一格:用户看得到码还剩多久;也让 App 在这一页上不会空闲到停住登录的后续步骤
 *  (mini 的 Maestro:点「打开浏览器」后什么都不动,登录就一直停在短码页;页面上有任何每秒的更新就不会)。 */
function CodeCountdown({ expiresAt, lang }: { expiresAt: number; lang: Lang }) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => { const id = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(id) }, [])
  return <Txt testID="account-code-expires" role="meta" tone="inkSoft">{t(lang, 'account.codeExpires', { time: formatCodeRemaining(expiresAt - now) })}</Txt>
}

function AccountContents({ session, openBrowser, join, deleteEnabled, approveDeletionInFixture, welcome }: {
  welcome: boolean
  session: AccountSession; openBrowser?: (url: string) => Promise<unknown>; join?: PhoneJoinClient; deleteEnabled?: boolean
  approveDeletionInFixture?: () => void
}) {
  const lang = useLang()
  const { pairing, computers, multiComputer, selectComputer, canPair } = useSession()
  const router = useRouter()
  const state = useSyncExternalStore(session.subscribe, session.getSnapshot)
  const [apple, setApple] = useState<Apple | null>(null)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [computerId, setComputerId] = useState<string>()
  const [hasRecovery, setHasRecovery] = useState(false)
  const focused = useIsFocused() || !ACCOUNT_ENABLED
  const [active, setActive] = useState(AppState.currentState === 'active')
  const empty = state.phase === 'signedIn' && state.computers?.length === 0 && !confirmDelete && !state.deletionUnconfirmed
  useEffect(() => {
    if (!ACCOUNT_ENABLED || !empty || !focused || !active) return
    const timer = setInterval(() => void session.reload(), 15_000)
    return () => clearInterval(timer)
  }, [session, empty, focused, active])
  // 只看这次登录后第一份非空目录。欢迎页也可以沿用登录，但要等本次刷新，不能拿旧目录申请。
  const initialDirectory = useRef(state.computers)
  const autoConnect = useRef(welcome)
  useEffect(() => {
    if (state.phase === 'signedOut') autoConnect.current = true
    if (!ACCOUNT_ENABLED || !join || !multiComputer || !focused || !active || !autoConnect.current ||
        state.phase !== 'signedIn' || !state.computers?.length || state.computers === initialDirectory.current) return
    autoConnect.current = false
    const only = state.computers.length === 1 ? state.computers[0] : undefined
    if (!only || !session.joinScope() || !canPair(only.computerId) || computers.some(p => p.daemonId === only.computerId)) return
    router.push({ pathname: '/account-join', params: { computerId: only.computerId } })
  }, [state.phase, state.computers, focused, active, join, multiComputer, session, canPair, computers, router])
  useEffect(() => {
    if (!join || !multiComputer || state.phase !== 'signedIn') { setHasRecovery(false); return }
    const account = session.joinScope()
    if (!account) return
    let mounted = true
    const check = () => void join.hasRecovery(account).then(available => {
      if (mounted && !account.signal.aborted) setHasRecovery(available)
    })
    const off = join.subscribe(check)
    check()
    return () => { mounted = false; off() }
  }, [join, multiComputer, session, state.phase])
  useEffect(() => {
    const update = (status: string | null) => {
      setActive(status === 'active')
      session.setForeground(status === 'active' && focused)
    }
    const changes = AppState.addEventListener('change', update)
    update(AppState.currentState)
    void session.initialize()
    return () => {
      changes.remove()
      session.setForeground(false)
    }
  }, [session, focused])
  useEffect(() => () => session.cancelLogin(), [session])
  useEffect(() => {
    if (Platform.OS !== 'ios' || openBrowser) return
    let alive = true
    void import('expo-apple-authentication').then(async api => {
      if (await api.isAvailableAsync() && alive) setApple(api)
    }).catch(() => {})
    return () => { alive = false }
  }, [openBrowser])
  useEffect(() => { setComputerId(undefined); setConfirmDelete(false) }, [session, state.phase])

  const selected = state.computers?.find(computer => computer.computerId === computerId)
  const systemBrowser = (url: string) => Linking.openURL(url)
  const date = selected ? new Date(selected.added_at * 1000).toLocaleDateString(lang) : null
  const notice = state.deleteNotice ?? state.notice
  const device = state.phase === 'device' || state.phase === 'deleteDevice'
  const authenticating = ['starting', 'apple', 'deleteStarting', 'deleteApple'].includes(state.phase)

  return <View testID="settings-account" style={{ gap: space.m, paddingVertical: space.s }}>
    {notice ? <Txt testID={`account-notice-${notice}`} role="meta" tone="inkSoft" accessibilityLiveRegion="polite">
      {t(lang, `account.${notice}`)}
    </Txt> : null}
    {state.appleManual ? <Txt role="meta" tone="inkSoft">{t(lang, 'account.deletedAppleManual')}</Txt> : null}
    {state.deletionUnconfirmed ? <Button kind="secondary" label={t(lang, 'common.retry')}
      onPress={() => void session.startDeletion()} /> : null}
    {state.logoutUnconfirmed ? <Txt role="meta" tone="inkSoft" accessibilityLiveRegion="polite">
      {t(lang, 'account.logoutServiceUnconfirmed')}
    </Txt> : null}

    {state.phase === 'loading' && state.notice ? <Button kind="secondary" label={t(lang, 'common.retry')} onPress={() => session.retryStorage()} /> : null}
    {state.phase === 'logoutFailed' ? <Button kind="secondary" label={t(lang, 'common.retry')} onPress={() => void session.logout()} /> : null}
    {state.phase === 'deleteCleanupFailed' ? <Button kind="secondary" label={t(lang, 'common.retry')}
      onPress={() => void session.retryDeletedSessionCleanup()} /> : null}
    {(state.phase === 'loading' && !state.notice) || state.phase === 'signingOut' ? <Txt role="meta" tone="inkSoft">
      {t(lang, state.phase === 'loading' ? 'account.loading' : 'account.signingOut')}
    </Txt> : null}

    {state.phase === 'signedOut' ? <>
      {apple && !openBrowser ? <apple.AppleAuthenticationButton
        testID="account-apple"
        buttonType={apple.AppleAuthenticationButtonType.SIGN_IN}
        buttonStyle={apple.AppleAuthenticationButtonStyle.BLACK}
        cornerRadius={8}
        style={{ height: 48, width: '100%' }}
        onPress={() => void session.signInWithApple(nonce => apple.signInAsync({
          nonce, requestedScopes: [apple.AppleAuthenticationScope.EMAIL],
        }))}
      /> : null}
      <Button kind={apple && !openBrowser ? 'secondary' : 'primary'} testID="account-browser-login"
        label={t(lang, 'account.browserSignIn')} onPress={() => void session.startDeviceLogin()} />
    </> : null}

    {device ? <>
      <Txt role="meta" tone="inkSoft">{t(lang, state.phase === 'deleteDevice' ? 'account.deleteBrowserInstructions' : 'account.browserInstructions')}</Txt>
      <Txt testID="account-device-code" role="code" selectable>{state.userCode}</Txt>
      {state.codeExpiresAt ? <CodeCountdown expiresAt={state.codeExpiresAt} lang={lang} /> : null}
      {state.browserOpened ? <Txt testID="account-device-waiting" role="meta" tone="inkSoft">{t(lang, 'account.waiting')}</Txt> : null}
      {state.phase === 'deleteDevice' && state.browserAwaitingApproval && approveDeletionInFixture ? <Button
        kind="secondary" testID="account-fixture-approve-deletion" label="Approve in browser" onPress={approveDeletionInFixture} /> : null}
      <Button kind="primary" testID="account-open-browser" label={t(lang, 'account.openBrowser')}
        onPress={() => void session.openBrowser(openBrowser ?? systemBrowser)} />
    </> : null}
    {authenticating ? <Txt role="meta" tone="inkSoft">{t(lang, 'account.starting')}</Txt> : null}
    {state.phase === 'deleting' ? <Txt role="meta" tone="inkSoft" accessibilityLiveRegion="polite">{t(lang, 'account.deleting')}</Txt> : null}
    {authenticating || device ? <Button kind="secondary"
      testID="account-cancel" label={t(lang, 'common.cancel')} onPress={() => session.cancelLogin()} /> : null}

    {deleteEnabled && !state.deletionUnconfirmed && state.phase === 'signedIn' && confirmDelete ? <View testID="account-delete-confirmation" style={{ gap: space.s }}>
      <Txt role="body" accessibilityRole="header">{t(lang, 'account.deleteConfirm')}</Txt>
      <Txt role="meta" tone="inkSoft">{t(lang, 'account.deleteDetails')}</Txt>
      <Txt role="meta" tone="inkSoft">{t(lang, 'account.deletePairings')}</Txt>
      <Button kind="primary" testID="account-delete-browser" label={t(lang, 'account.deleteBrowser')}
        onPress={() => void session.startDeletion()} />
      {apple ? <Button kind="secondary" testID="account-delete-apple" label={t(lang, 'account.deleteApple')}
        onPress={() => void session.startDeletion(nonce => apple.signInAsync({
          nonce, requestedScopes: [apple.AppleAuthenticationScope.EMAIL],
        }))} /> : null}
      <Button kind="secondary" label={t(lang, 'common.cancel')} onPress={() => setConfirmDelete(false)} />
    </View> : null}

    {state.phase === 'signedIn' && !confirmDelete ? <>
      {state.email ? <Txt testID="account-email" role="meta" tone="inkSoft" selectable>{state.email}</Txt> : null}
      <Txt role={welcome ? 'item' : 'meta'} tone={welcome ? 'ink' : 'inkSoft'} accessibilityRole="header">{t(lang, welcome ? 'account.yourComputers' : 'account.computers')}</Txt>
      {!selected && hasRecovery ? <Button kind="secondary" testID="account-resume-join"
        label={t(lang, 'join.resume')} onPress={() => router.push('/account-join')} /> : null}
      {state.loadingDirectory && !state.computers ? <Txt role="meta" tone="inkSoft">{t(lang, 'account.loading')}</Txt> : null}
      {state.computers?.length === 0 ? <>
        <Txt testID="account-computers-empty" role="body">{t(lang, welcome ? 'account.emptySteps' : 'account.empty')}</Txt>
        {ACCOUNT_ENABLED && !welcome ? <Txt role="meta" tone="inkSoft">{t(lang, 'account.emptySteps')}</Txt> : null}
      </> : null}
      {selected ? <View testID="account-computer-detail" style={{ gap: space.s }}>
        <Txt role="body" content="user">{selected.name}</Txt>
        <Txt role="meta" tone="inkSoft">{t(lang, computers.some(p => p.daemonId === selected.computerId) || selected.computerId === pairing?.daemonId ? 'account.paired' : 'account.unpaired')}</Txt>
        {date ? <Txt role="meta" tone="inkSoft">{t(lang, 'account.added', { date })}</Txt> : null}
        {join && multiComputer && !computers.some(p => p.daemonId === selected.computerId) ? <Button kind="primary" testID="account-connect-computer"
          label={t(lang, canPair(selected.computerId) ? 'join.connect' : 'join.localLimit')} disabled={!canPair(selected.computerId)}
          onPress={() => router.push({ pathname: '/account-join', params: { computerId: selected.computerId } })} /> : null}
        <Button kind="secondary" testID="account-computer-back" label={t(lang, 'account.backToComputers')} onPress={() => setComputerId(undefined)} />
      </View> : alignComputers(state.computers ?? [], multiComputer ? computers.map(p => p.daemonId) : pairing?.daemonId).map(computer => <LinkRow
        key={computer.computerId} icon="monitor" testID={`account-computer-${computer.computerId}`}
        label={computer.name} content="user" trailing={computer.paired ? t(lang, 'account.paired') : undefined}
        accessibilityLabel={computer.paired ? `${computer.name} · ${t(lang, 'account.paired')}` : computer.name}
        onPress={() => {
          if (!multiComputer || !computer.paired) { setComputerId(computer.computerId); return }
          void selectComputer(computer.computerId).then(ok => { if (ok) router.dismissTo('/') })
            .catch(() => Alert.alert(t(lang, 'pair.sessionReadFailed')))
        }}
      />)}
      {state.notice ? <Button kind="secondary" testID="account-computers-retry" label={t(lang, 'common.retry')} onPress={() => void session.reload()} /> : null}
      <Button kind="secondary" testID="account-logout" label={t(lang, 'account.signOut')} onPress={() => void session.logout()} />
      {deleteEnabled && !state.deletionUnconfirmed ? <Button kind="secondary" testID="account-delete" label={t(lang, 'account.delete')}
        onPress={() => setConfirmDelete(true)} /> : null}
    </> : null}
  </View>
}
