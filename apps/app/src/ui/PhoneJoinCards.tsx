import { useRouter } from 'expo-router'
import { useEffect, useState } from 'react'
import type { PendingPhoneJoin } from '@wechat-cc/protocol'
import { t } from '../i18n'
import { useLang } from '../i18n/useLang'
import { useBackendCtx } from '../state/BackendProvider'
import { useConnection } from '../state/hooks'
import { JoinList } from './PhoneJoinList'
import { LinkRow } from './Rows'

function useJoinCards() {
  const { backend, boundPairing, boundEpoch, isCurrent } = useBackendCtx()
  const connection = useConnection()
  const computerId = boundPairing?.daemonId
  const enabled = !!computerId && !!backend.resolvePhoneJoin
  const [snapshot, setSnapshot] = useState<{ backend: typeof backend; epoch: number; items: PendingPhoneJoin[] }>()
  useEffect(() => {
    if (!enabled) return
    let alive = true
    const off = backend.subscribe<{ items: PendingPhoneJoin[] }>('phone-joins', ({ items }) => {
      if (!alive || (isCurrent && !isCurrent(boundEpoch))) return
      setSnapshot({ backend, epoch: backend.connection().epoch, items: items.filter(item => item.computerId === computerId) })
    })
    return () => { alive = false; off() }
  }, [enabled, backend, computerId, isCurrent, boundEpoch])
  const current = () => !isCurrent || isCurrent(boundEpoch)
  const items = enabled && connection.state === 'online' && snapshot?.backend === backend &&
    snapshot.epoch === connection.epoch && current() ? snapshot.items : undefined
  return { enabled, current, items, connection, backend, boundEpoch }
}

export function PhoneJoinEntry() {
  const lang = useLang()
  const router = useRouter()
  const { items } = useJoinCards()
  if (!items?.length) return null
  return <LinkRow icon="monitor" label={t(lang, 'join.approvalTitle')} testID="phone-join-entry"
    trailing={String(items.length)} onPress={() => router.push('/phone-joins')} />
}

export function PhoneJoinCards() {
  const { backend, boundEpoch, current, enabled, items, connection } = useJoinCards()
  if (!enabled) return null
  return <JoinList key={boundEpoch} items={items} offline={connection.state !== 'online'} current={current}
    resolve={input => backend.resolvePhoneJoin!(input)} />
}
