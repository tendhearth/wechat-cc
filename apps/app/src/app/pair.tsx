import { CameraView, useCameraPermissions } from 'expo-camera'
import { clearInitialURL, getLinkingURL } from 'expo-linking'
import { Stack, useIsFocused, useLocalSearchParams, useRouter } from 'expo-router'
import { useEffect, useRef, useState } from 'react'
import { BackHandler, Linking, Platform, ScrollView, View } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import { E2E_BUILD } from '../e2e-build'
import { t, type MessageKey } from '../i18n'
import { useLang } from '../i18n/useLang'
import { parsePairLink, type ParsedLink } from '../net/link'
import { pairWithLink, PairError, retirePrevious, revokePairing } from '../net/pairing'
import { rnConnect } from '../net/rn-connect'
import { takePendingLink } from '../net/system-link'
import { useSession } from '../state/session'
import { pairAndSave } from '../state/wiring'
import { Button } from '../ui/Button'
import { TextField } from '../ui/TextField'
import { radius, space } from '../ui/tokens'
import { TopBar } from '../ui/TopBar'
import { Txt } from '../ui/Txt'
import { useTheme } from '../ui/useTheme'
import { confirmCard, intakeIncomingLink, linkErrorKey, makeGate, pairBackTarget, pairErrorKey } from '../view/pair'

type Phase =
  | { k: 'intro' }
  | { k: 'scan' }
  | { k: 'confirm'; link: ParsedLink }
  | { k: 'working'; link: ParsedLink }
  | { k: 'error'; key: MessageKey; camera?: boolean }

// 配对(spec §6):扫码或粘贴 → 显示中继主机让人确认 → 链接令牌配对、设备令牌确认 → 存钥匙串 → 回此刻。
// 失败的配对什么都不存(pairAndSave);确认这一步挡住「扫到别人的码」。令牌从不进日志或界面。
export default function Pair() {
  const { c } = useTheme()
  const lang = useLang()
  const router = useRouter()
  const { setPaired, pairing, computers, multiComputer, canPair, pairingEpoch, hasStoredCredential } = useSession()
  const focused = useRef(false)
  focused.current = useIsFocused()
  const [phase, setPhase] = useState<Phase>({ k: 'intro' })
  const [pasted, setPasted] = useState('')
  const [perm, requestPerm] = useCameraPermissions()
  const scanned = useRef(false)
  const alive = useRef(true)
  useEffect(() => () => { alive.current = false }, [])
  const gate = useRef(makeGate()).current
  // 配对进行中吞掉安卓返回键;TopBar 返回在 back() 里同样忽略
  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => gate.busy())
    return () => sub.remove()
  }, [gate])

  // 系统相机扫码 / 通用链接进来(spec §6.3):只到确认卡(显示中继主机与核对码),永不自动配对;正在配对时不打断。
  // 暂存格与原生缓存无论接不接都清掉(见 intakeIncomingLink),令牌只在确认卡的内存状态里,不进路由参数、不进日志。
  const { from, n } = useLocalSearchParams<{ from?: string; n?: string }>()
  const phaseRef = useRef(phase.k)
  phaseRef.current = phase.k
  useEffect(() => {
    if (from !== 'link') return
    const r = intakeIncomingLink(phaseRef.current, gate.busy(), { take: takePendingLink, readNative: getLinkingURL, clearNative: clearInitialURL, dev: __DEV__ || E2E_BUILD })
    if (r.k === 'confirm') setPhase({ k: 'confirm', link: r.link })
    else if (r.k === 'error') setPhase({ k: 'error', key: r.key })
  }, [from, n, gate])

  const accept = (raw: string) => {
    const r = parsePairLink(raw)
    setPhase(r.ok ? { k: 'confirm', link: r.link } : { k: 'error', key: linkErrorKey(r.error) })
  }
  const startScan = async () => {
    const p = perm?.granted ? perm : await requestPerm()
    if (!alive.current) return
    if (p.granted) { scanned.current = false; setPhase({ k: 'scan' }) }
    else setPhase({ k: 'error', key: 'pair.cameraDenied', camera: true })
  }
  const connect = async (link: ParsedLink) => {
    if (!gate.enter()) return
    if (!canPair(link.daemonId)) { gate.leave(); setPhase({ k: 'error', key: 'pair.computerLimit' }); return }
    setPhase({ k: 'working', link })
    try {
      const prev = pairing
      const replaced = multiComputer ? computers.find(p => p.daemonId === link.daemonId) ?? null : prev
      const rec = await pairAndSave(
        () => pairWithLink(link, { connect: rnConnect, label: Platform.OS === 'ios' ? 'Tendhearth · iPhone' : 'Tendhearth · Android' }),
        candidate => setPaired(candidate, pairingEpoch),
        { committed: hasStoredCredential, revoke: candidate => revokePairing(candidate, { connect: rnConnect }) },
      )
      // 新配对已存好之后才退旧位(D5);不等它,结果不影响这次配对。只试一次,日志只记结果。
      void retirePrevious(replaced, rec, { connect: rnConnect }).then(r => { if (__DEV__) console.log(`[pair] retire previous: ${r}`) })
      if (!alive.current || (multiComputer && !focused.current)) return
      if (multiComputer) router.dismissTo('/')
      else router.replace('/')
    } catch (e) {
      if (alive.current) setPhase({ k: 'error', key: e instanceof Error && e.message === 'computer_limit' ? 'pair.computerLimit' : pairErrorKey(e instanceof PairError ? e.code : 'unknown') })
    } finally {
      gate.leave()
    }
  }
  const back = () => {
    if (gate.busy()) return
    if (phase.k === 'confirm' || phase.k === 'error') { setPhase({ k: 'intro' }); return }
    if (router.canGoBack()) router.back()
    else router.replace(pairBackTarget(pairing !== null))
  }

  if (phase.k === 'scan') {
    return (
      <View testID="pair-camera" style={{ flex: 1, backgroundColor: c.ink }}>
        <Stack.Screen options={{ gestureEnabled: true }} />
        <CameraView
          style={{ flex: 1 }}
          facing="back"
          barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
          onBarcodeScanned={({ data }) => { if (scanned.current) return; scanned.current = true; accept(data) }}
        />
        <SafeAreaView edges={['bottom']} style={{ position: 'absolute', left: 0, right: 0, bottom: 0, padding: space.xl }}>
          <Button kind="secondary" testID="pair-cancel-scan" label={t(lang, 'pair.cancelScan')} onPress={() => setPhase({ k: 'intro' })} />
        </SafeAreaView>
      </View>
    )
  }

  const steps = ['pair.step1', 'pair.step2', 'pair.step3'] as const
  const card = phase.k === 'confirm' || phase.k === 'working' ? confirmCard(phase.link, multiComputer ? computers.find(p => p.daemonId === phase.link.daemonId) ?? null : pairing, multiComputer) : null
  return (
    <SafeAreaView edges={['top', 'bottom']} style={{ flex: 1, backgroundColor: c.paper }}>
      {/* 配对进行中关掉 iOS 侧滑返回(安卓返回键由 BackHandler 吞掉) */}
      <Stack.Screen options={{ gestureEnabled: phase.k !== 'working' }} />
      <TopBar title={t(lang, 'pair.title')} onBack={back} />
      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ padding: space.xl, gap: space.l }}>
        {card && (phase.k === 'confirm' || phase.k === 'working') ? (
          <View testID="pair-confirm" style={{ gap: space.l }}>
            <Txt role="item" accessibilityRole="header">{t(lang, 'pair.confirmTitle')}</Txt>
            <Txt role="bubble" tone="inkSoft">{t(lang, 'pair.confirmBody', { host: phase.link.relayHost })}</Txt>
            {/* 核对码:和电脑上「连接手机」那里显示的对一下(共用中继上分清是不是自己的电脑);链接谁都能铸,正文不断定是「你的电脑」 */}
            <Txt role="item" testID="pair-check-code">{t(lang, 'pair.checkCode', { code: card.checkCode })}</Txt>
            <Txt role="bubble" tone="inkSoft" testID="pair-check-first">{t(lang, 'pair.checkFirst')}</Txt>
            {/* 已连着另一台电脑:明说会换掉(I2);只是一句话,不上色 */}
            {card.replaces ? <Txt role="bubble" testID="pair-replaces">{t(lang, multiComputer ? 'pair.replacesSame' : 'pair.replaces')}</Txt> : null}
            <Button
              kind="primary"
              testID="pair-connect"
              label={phase.k === 'working' ? t(lang, 'pair.working') : t(lang, 'pair.connect')}
              busy={phase.k === 'working'}
              onPress={() => void connect(phase.link)}
            />
          </View>
        ) : (
          <>
            {phase.k === 'error' ? (
              <View testID="pair-error" style={{ gap: space.s }}>
                <Txt role="bubble" tone="bad" accessibilityLiveRegion="polite">{t(lang, phase.key)}</Txt>
                {phase.camera ? <Button kind="secondary" testID="pair-open-settings" label={t(lang, 'pair.openSettings')} onPress={() => void Linking.openSettings()} /> : null}
              </View>
            ) : null}
            {/* 设置路径只保留三步,靠留白呈现次序。 */}
            <View testID="pair-steps" style={{ gap: space.s }}>
              {steps.map((k, i) => (
                <View key={k} style={{ flexDirection: 'row', alignItems: 'baseline', gap: space.m, paddingVertical: space.m }}>
                  <Txt role="meta" tone="inkSoft" style={{ width: 16 }}>{i + 1}</Txt>
                  <Txt role="body" style={{ flex: 1 }}>{t(lang, k)}</Txt>
                </View>
              ))}
            </View>
            <Button kind="primary" testID="pair-scan" label={t(lang, 'pair.scan')} onPress={() => void startScan()} />
            <Txt role="meta" tone="inkSoft" style={{ marginTop: space.s }}>{t(lang, 'pair.pasteHint')}</Txt>
            <TextField
              testID="pair-paste-input"
              value={pasted}
              onChangeText={setPasted}
              placeholder={t(lang, 'pair.pastePlaceholder')}
              content="ui"
              role="meta"
              autoCapitalize="none"
              autoCorrect={false}
              style={{ minHeight: 48, borderWidth: 1, borderColor: c.hair, borderRadius: radius.control, paddingHorizontal: space.l, backgroundColor: c.paper }}
            />
            <Button kind="secondary" testID="pair-use-pasted" label={t(lang, 'pair.usePasted')} disabled={!pasted.trim()} onPress={() => accept(pasted)} />
          </>
        )}
      </ScrollView>
    </SafeAreaView>
  )
}
