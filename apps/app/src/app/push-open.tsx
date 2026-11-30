import { authenticateStoredDelivery, deliveryId } from '../push/delivery'
import { readNativeDelivery } from '../push/native'
import { ACCOUNT_ENABLED } from '../account/native'
import { makeSeenOnce } from '../push/open'
import { credentialTag, dropPushTicket, pushTicket, type ComputerTarget } from '../push/computer-target'
import { sameCredential } from '../net/computer-pairings'
import { useEffect, useRef, useState } from 'react'
import { useIsFocused, useLocalSearchParams, useRouter } from 'expo-router'
import { View } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import { t } from '../i18n'
import { useLang } from '../i18n/useLang'
import { hrefFor, resolvePushRoute } from '../push/route'
import { targetFromParams } from '../push/target'
import { useBackendCtx } from '../state/BackendProvider'
import { useSession } from '../state/session'
import { Button } from '../ui/Button'
import { space } from '../ui/tokens'
import { Txt } from '../ui/Txt'
import { useTheme } from '../ui/useTheme'

// 点通知 / 深链进来的中转页(spec §7「点通知」、§3「旧通知」)。系统深链已被 +native-intent 洗过一遍,这里再按不可信输入清一次。
// 先按 taskId 拉一次最新详情;事情已经不在 ⇒ 留在这里说一句 + 回到此刻;没有 taskId ⇒ 直接回此刻,不发请求。
// 否则先退回栈里已有的「此刻」(dismissTo:冷启动栈里没有它时等同 replace;不能用 replace,那会每点一次就多叠一层 (tabs))
// 再推批准页 / 进展页(返回键回到此刻),那两页打开时还会再拉新(已处理的批准显示「已处理」)。
// 这一页从不提交任何东西。
export default function PushOpen() {
  const { multiComputer, computers } = useSession()
  const params = useLocalSearchParams<{ ticket?: string; deliveryId?: string }>()
  return multiComputer && (computers.length > 0 || params.ticket || params.deliveryId) ? <ComputerPushOpen /> : <LegacyPushOpen />
}

const handledDeliveries = makeSeenOnce()

function ComputerPushOpen() {
  const { computers, selectComputer, isCurrent } = useSession()
  const { backend, boundPairing, boundEpoch } = useBackendCtx()
  const params = useLocalSearchParams<Record<string, string>>()
  const router = useRouter()
  const focused = useIsFocused()
  const lang = useLang()
  const [selected, setSelected] = useState<{ key: string; target: ComputerTarget; record: NonNullable<typeof boundPairing>; delivery?: string; ticket?: string } | null>(null)
  const [gone, setGone] = useState(false)
  const fetching = useRef<{ key: string; epoch: number } | undefined>(undefined)
  const key = JSON.stringify(params)
  const current = useRef({ computers, selectComputer, isCurrent, backend, boundPairing, boundEpoch, focused, key })
  current.current = { computers, selectComputer, isCurrent, backend, boundPairing, boundEpoch, focused, key }
  useEffect(() => {
    if (!focused) return
    let alive = true
    setGone(false)
    const values = JSON.parse(key) as Record<string, string>
    const ticket = values.ticket
    const id = deliveryId(values.deliveryId)
    const open = async () => {
      const proof = id ? await readNativeDelivery(id) : null
      if (!alive) return
      const L = current.current
      const authenticated = proof && authenticateStoredDelivery(L.computers, proof, Date.now())
      const target = ticket ? pushTicket(ticket) : authenticated?.target
      if (target?.kind === 'phone_join' && !ACCOUNT_ENABLED) {
        if (ticket) dropPushTicket(ticket)
        router.dismissTo('/')
        return
      }
      const record = target && L.computers.find(p => p.daemonId === target.computerId && p.deviceId === target.deviceId && credentialTag(p) === target.credentialTag)
      if (!target || !record) {
        if (ticket) dropPushTicket(ticket)
        router.dismissTo(id || ticket ? '/computers' : '/')
        return
      }
      if (authenticated && handledDeliveries.has(authenticated.delivery)) {
        if (router.canGoBack()) router.back()
        else router.dismissTo('/')
        return
      }
      const ok = await L.selectComputer(target.computerId)
      if (!alive) return
      if (ok) setSelected({ key, target, record, delivery: authenticated?.delivery, ticket })
      else router.dismissTo('/computers')
    }
    void open().catch(() => { if (alive) router.dismissTo('/computers') })
    return () => { alive = false }
  }, [key, focused, router])

  useEffect(() => {
    if (!focused || selected?.key !== key) return
    if (fetching.current?.key === key && fetching.current.epoch !== boundEpoch) { router.dismissTo('/'); return }
    const record = selected.record
    if (!computers.some(p => sameCredential(p, record))) { router.dismissTo('/computers'); return }
    if (!boundPairing || !sameCredential(boundPairing, record) || !isCurrent(boundEpoch)) return
    fetching.current = { key, epoch: boundEpoch }
    let alive = true
    const navigate = (r: Awaited<ReturnType<typeof resolvePushRoute>>) => {
      if (!alive || !current.current.isCurrent(boundEpoch)) return
      alive = false
      if (selected.ticket) dropPushTicket(selected.ticket)
      if (selected.delivery && !handledDeliveries.first(selected.delivery)) { router.dismissTo('/'); return }
      if (r.kind === 'gone') { setGone(true); return }
      router.dismissTo('/')
      const href = hrefFor(r)
      if (href !== '/') router.push(href)
    }
    if (selected.target.kind === 'phone_join') {
      const off = backend.subscribe('phone-joins', () => {
        // LiveBackend clears its validated snapshot on disconnect. The plaintext ready
        // handshake alone cannot prove that this stream holds the target device token.
        const conn = backend.connection()
        if (conn.state !== 'online') return
        queueMicrotask(() => {
          const latest = current.current
          const live = backend.connection()
          if (!latest.focused || latest.key !== key || latest.backend !== backend || latest.boundEpoch !== boundEpoch ||
              !latest.boundPairing || !sameCredential(latest.boundPairing, record) ||
              !latest.computers.some(p => sameCredential(p, record)) || live.epoch !== conn.epoch ||
              !backend.hasCurrentPhoneJoinSnapshot?.()) return
          navigate({ kind: 'phoneJoins' })
        })
      })
      return () => { alive = false; off() }
    }
    void resolvePushRoute(selected.target, id => backend.matter(id, lang), undefined, ACCOUNT_ENABLED).then(navigate)
    return () => { alive = false }
  }, [key, focused, selected, computers, boundPairing, boundEpoch, backend, lang, router, isCurrent])
  return <PushOpening gone={gone} />
}

function LegacyPushOpen() {
  const lang = useLang()
  const router = useRouter()
  const params = useLocalSearchParams<Record<string, string | string[]>>()
  const { backend } = useBackendCtx()
  const { seenWelcome } = useSession()
  const [gone, setGone] = useState(false)
  const key = JSON.stringify(params)

  useEffect(() => {
    if (!seenWelcome) { router.replace('/welcome'); return }
    let alive = true
    setGone(false)
    const target = targetFromParams(JSON.parse(key) as Record<string, string | string[]>)
    void resolvePushRoute(target, id => backend.matter(id, lang)).then(r => {
      if (!alive) return
      if (r.kind === 'gone') { setGone(true); return }
      router.dismissTo('/')
      const href = hrefFor(r)
      if (href !== '/') router.push(href)
    })
    return () => { alive = false }
    // 语言变了不重新路由
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, backend, seenWelcome, router])

  return <PushOpening gone={gone} />
}

function PushOpening({ gone }: { gone: boolean }) {
  const { c } = useTheme()
  const lang = useLang()
  const router = useRouter()
  return (
    <SafeAreaView edges={['top', 'bottom']} style={{ flex: 1, backgroundColor: c.paper }}>
      <View style={{ flex: 1, padding: space.xl, gap: space.l, justifyContent: 'center' }}>
        {gone ? (
          <>
            <Txt testID="push-gone" role="item" accessibilityLiveRegion="polite">{t(lang, 'push.gone')}</Txt>
            <Button kind="primary" testID="push-go-now" label={t(lang, 'push.goNow')} onPress={() => router.dismissTo('/')} />
          </>
        ) : (
          <Txt testID="push-opening" role="body" tone="inkSoft">{t(lang, 'push.opening')}</Txt>
        )}
      </View>
    </SafeAreaView>
  )
}
