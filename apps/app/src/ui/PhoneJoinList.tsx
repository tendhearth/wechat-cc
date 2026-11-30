import { useEffect, useRef, useState } from 'react'
import { View } from 'react-native'
import type { PendingPhoneJoin } from '@wechat-cc/protocol'
import type { JoinDecision, JoinDecisionResult } from '../account/join-approval'
import { t } from '../i18n'
import { useLang } from '../i18n/useLang'
import { Button } from './Button'
import { space } from './tokens'
import { Txt } from './Txt'

export function JoinList({ items, offline = false, current, resolve }: {
  items: readonly PendingPhoneJoin[] | undefined
  offline?: boolean
  current: () => boolean
  resolve: (input: JoinDecision) => Promise<JoinDecisionResult>
}) {
  const lang = useLang()
  const [now, setNow] = useState(Date.now)
  const inflight = useRef(new Set<string>())
  const alive = useRef(false)
  const [submitting, setSubmitting] = useState<Record<string, JoinDecision['decision']>>({})
  const [handled, setHandled] = useState<ReadonlySet<string>>(new Set())
  const [notice, setNotice] = useState<JoinDecisionResult>()
  useEffect(() => {
    alive.current = true
    return () => { alive.current = false }
  }, [])
  useEffect(() => {
    if (!items?.length) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [items?.length])

  const decide = async (item: PendingPhoneJoin, decision: JoinDecision['decision']) => {
    const { requestId } = item
    if (item.expiresAt * 1000 <= Date.now() || !current() || inflight.current.has(requestId)) return
    inflight.current.add(requestId)
    setSubmitting(previous => ({ ...previous, [requestId]: decision }))
    const result = await resolve({ requestId, decision }).catch(() => 'unavailable' as const)
    inflight.current.delete(requestId)
    if (!alive.current || !current()) return
    setSubmitting(previous => {
      const next = { ...previous }
      delete next[requestId]
      return next
    })
    if (result !== 'unavailable') setHandled(previous => new Set([...previous, requestId]))
    setNotice(result)
  }

  const visible = items?.filter(p => !handled.has(p.requestId)) ?? []
  return <View style={{ gap: space.l }}>
    {notice ? <Txt testID={`phone-join-result-${notice}`} role="meta" accessibilityLiveRegion="polite">{t(lang, `join.result.${notice}`)}</Txt> : null}
    {!visible.length && !notice ? <Txt role="body" tone="inkSoft">{t(lang, offline ? 'join.offline' : items ? 'join.noRequests' : 'join.loadingRequests')}</Txt> : null}
    {visible.map(item => {
      const time = new Date(item.expiresAt * 1000).toLocaleTimeString(lang, { hour: '2-digit', minute: '2-digit' })
      const expired = item.expiresAt * 1000 <= now
      const decision = submitting[item.requestId]
      const locked = expired || !!decision
      return <View key={item.requestId} testID="phone-join-card" style={{ gap: space.s }}>
        <Txt role="item" content="user">{item.phoneName}</Txt>
        <Txt role="code" selectable>{item.code}</Txt>
        <Txt role="meta" tone="inkSoft">{t(lang, expired ? 'join.expired' : 'join.expiresAt', { time })}</Txt>
        <View style={{ flexDirection: 'row', gap: space.m }}>
          <View style={{ flex: 1 }}><Button kind="secondary" testID="phone-join-deny" label={t(lang, 'approval.deny')}
            onPress={() => void decide(item, 'deny')} disabled={locked} busy={decision === 'deny'} /></View>
          <View style={{ flex: 1 }}><Button kind="primary" testID="phone-join-allow" label={t(lang, 'approval.allow')}
            onPress={() => void decide(item, 'allow')} disabled={locked} busy={decision === 'allow'} /></View>
        </View>
        <Txt role="small" tone="inkSoft" style={{ textAlign: 'center' }}>{t(lang, 'join.compare')}</Txt>
      </View>
    })}
  </View>
}
