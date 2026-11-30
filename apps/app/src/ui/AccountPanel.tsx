import { useRouter } from 'expo-router'
import { useEffect, useState, useSyncExternalStore } from 'react'
import { Alert, AppState, Linking, Platform, View } from 'react-native'
import { alignComputers } from '../account/client'
import { useAccountSurface } from '../account/native'
import { formatCodeRemaining, type AccountSession } from '../account/session'
import { t, type Lang } from '../i18n'
import { useLang } from '../i18n/useLang'
import { useSession } from '../state/session'
import { Button } from './Button'
import { LinkRow } from './Rows'
import { space } from './tokens'
import { Txt } from './Txt'

type Apple = typeof import('expo-apple-authentication')

export function AccountPanel() {
  const lang = useLang()
  const { session, openBrowser } = useAccountSurface()
  if (!session) return <Txt role="meta" tone="inkSoft">{t(lang, 'account.unavailable')}</Txt>
  return <AccountContents session={session} openBrowser={openBrowser} />
}

/** 设备短码的倒计时。每秒走一格:用户看得到码还剩多久;也让 App 在这一页上不会空闲到停住登录的后续步骤
 *  (mini 的 Maestro:点「打开浏览器」后什么都不动,登录就一直停在短码页;页面上有任何每秒的更新就不会)。 */
function CodeCountdown({ expiresAt, lang }: { expiresAt: number; lang: Lang }) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => { const id = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(id) }, [])
  return <Txt testID="account-code-expires" role="meta" tone="inkSoft">{t(lang, 'account.codeExpires', { time: formatCodeRemaining(expiresAt - now) })}</Txt>
}

function AccountContents({ session, openBrowser }: { session: AccountSession; openBrowser?: (url: string) => Promise<unknown> }) {
  const lang = useLang()
  const { pairing, computers, multiComputer, selectComputer } = useSession()
  const router = useRouter()
  const state = useSyncExternalStore(session.subscribe, session.getSnapshot)
  const [apple, setApple] = useState<Apple | null>(null)
  const [computerId, setComputerId] = useState<string>()
  useEffect(() => {
    const update = (status: string | null) => session.setForeground(status === 'active')
    const changes = AppState.addEventListener('change', update)
    update(AppState.currentState)
    void session.initialize()
    return () => {
      changes.remove()
      session.setForeground(false)
      session.cancelLogin()
    }
  }, [session])
  useEffect(() => {
    if (Platform.OS !== 'ios' || openBrowser) return
    let alive = true
    void import('expo-apple-authentication').then(async api => {
      if (await api.isAvailableAsync() && alive) setApple(api)
    }).catch(() => {})
    return () => { alive = false }
  }, [openBrowser])
  useEffect(() => { setComputerId(undefined) }, [session, state.phase])

  const selected = state.computers?.find(computer => computer.computerId === computerId)
  const systemBrowser = (url: string) => Linking.openURL(url)
  const date = selected ? new Date(selected.added_at * 1000).toLocaleDateString(lang) : null

  return <View testID="settings-account" style={{ gap: space.m, paddingVertical: space.s }}>
    {state.notice ? <Txt testID={`account-notice-${state.notice}`} role="meta" tone="inkSoft" accessibilityLiveRegion="polite">
      {t(lang, `account.${state.notice}`)}
    </Txt> : null}
    {state.logoutUnconfirmed ? <Txt role="meta" tone="inkSoft" accessibilityLiveRegion="polite">
      {t(lang, 'account.logoutServiceUnconfirmed')}
    </Txt> : null}

    {state.phase === 'loading' && state.notice ? <Button kind="secondary" label={t(lang, 'common.retry')} onPress={() => session.retryStorage()} /> : null}
    {state.phase === 'logoutFailed' ? <Button kind="secondary" label={t(lang, 'common.retry')} onPress={() => void session.logout()} /> : null}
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
        onPress={() => void session.signInWithApple(async nonce => (await apple.signInAsync({
          nonce, requestedScopes: [apple.AppleAuthenticationScope.EMAIL],
        })).identityToken)}
      /> : null}
      <Button kind={apple && !openBrowser ? 'secondary' : 'primary'} testID="account-browser-login"
        label={t(lang, 'account.browserSignIn')} onPress={() => void session.startDeviceLogin()} />
    </> : null}

    {state.phase === 'device' ? <>
      <Txt role="meta" tone="inkSoft">{t(lang, 'account.browserInstructions')}</Txt>
      <Txt testID="account-device-code" role="code" selectable>{state.userCode}</Txt>
      {state.codeExpiresAt ? <CodeCountdown expiresAt={state.codeExpiresAt} lang={lang} /> : null}
      {state.browserOpened ? <Txt testID="account-device-waiting" role="meta" tone="inkSoft">{t(lang, 'account.waiting')}</Txt> : null}
      <Button kind="primary" testID="account-open-browser" label={t(lang, 'account.openBrowser')}
        onPress={() => void session.openBrowser(openBrowser ?? systemBrowser)} />
    </> : null}
    {state.phase === 'starting' || state.phase === 'apple' ? <Txt role="meta" tone="inkSoft">{t(lang, 'account.starting')}</Txt> : null}
    {state.phase === 'starting' || state.phase === 'apple' || state.phase === 'device' ? <Button kind="secondary"
      testID="account-cancel" label={t(lang, 'common.cancel')} onPress={() => session.cancelLogin()} /> : null}

    {state.phase === 'signedIn' ? <>
      {state.email ? <Txt testID="account-email" role="meta" tone="inkSoft" selectable>{state.email}</Txt> : null}
      <Txt role="meta" tone="inkSoft" accessibilityRole="header">{t(lang, 'account.computers')}</Txt>
      {state.loadingDirectory && !state.computers ? <Txt role="meta" tone="inkSoft">{t(lang, 'account.loading')}</Txt> : null}
      {state.computers?.length === 0 ? <Txt testID="account-computers-empty" role="body">{t(lang, 'account.empty')}</Txt> : null}
      {selected ? <View testID="account-computer-detail" style={{ gap: space.s }}>
        <Txt role="body" content="user">{selected.name}</Txt>
        <Txt role="meta" tone="inkSoft">{t(lang, selected.computerId === pairing?.daemonId ? 'account.paired' : 'account.unpaired')}</Txt>
        {date ? <Txt role="meta" tone="inkSoft">{t(lang, 'account.added', { date })}</Txt> : null}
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
    </> : null}
  </View>
}
