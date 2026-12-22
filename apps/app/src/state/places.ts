import { useCallback, useEffect, useRef, useState } from 'react'
import type { PlaceT, PlacesResponseT } from '@wechat-cc/protocol'
import { useBackendCtx } from './BackendProvider'
import { useConnection, useQuery } from './hooks'
const EMPTY: PlaceT[] = []

/**
 * 「地方」:正面上半那几行(设计稿 2026-11-18-cc-two-sides-design.md §3)。
 * 和名单是同一份数据,所以跟着 roster 主题刷新(名单变了地方多半也变了);断线时保留上一份,但「在等你」要现读的才算。
 */
export function usePlaces() {
  const { backend, store } = useBackendCtx()
  const connection = useConnection()
  const online = connection.state === 'online'
  const freshness = useRef<{ state: string; epoch: number; since: number } | null>(null)
  if (!freshness.current || freshness.current.state !== connection.state || freshness.current.epoch !== connection.epoch) {
    freshness.current = { state: connection.state, epoch: connection.epoch, since: store.clock() }
  }
  const since = freshness.current.since
  const q = useQuery<PlacesResponseT>('places', () => backend.places!(), { enabled: !!backend.places && online, refreshOnMount: true })
  useEffect(() => {
    if (backend.places && online) void store.query<PlacesResponseT>('places', () => backend.places!()).revalidate(since)
  }, [backend, store, online, since])
  useEffect(() => {
    if (!backend.places || !online) return
    let active = true, reading = false, pending = false
    const refresh = async () => {
      pending = true
      if (reading) return
      reading = true
      try { do { pending = false; await q.refresh() } while (active && pending) }
      finally { reading = false }
    }
    const off = backend.subscribe('roster', () => { void refresh() })
    return () => { active = false; off() }
  }, [backend, online, q.refresh])
  // 主人看了这一行(点开 / 选着时它又动了 / 从它打开一件):记一次;同一行同一时刻不重复记。
  const marked = useRef('')
  const seen = useCallback((place: PlaceT) => {
    const mark = `${place.key}@${place.updatedAt ?? ''}`
    if (!backend.placeSeen || !online || marked.current === mark) return
    marked.current = mark
    void backend.placeSeen(place.key).then(() => q.refresh(), () => { marked.current = '' })
  }, [backend, online, q.refresh])
  // 3c:回答那一行上的问题;答完重读(那一行可能已经并进话题行、改了名)。
  // 送的时候按钮锁住;没送到不抛出去(下次刷新还是那个问题,再点就是)。
  const answering = useRef(false), [busy, setBusy] = useState(false)
  const answer = useCallback(async (place: PlaceT, choice: 'yes' | 'yes_rename' | 'no' | 'later') => {
    const id = place.question?.id
    if (!backend.placeAnswer || !online || id === undefined || answering.current) return
    answering.current = true
    setBusy(true)
    try {
      await backend.placeAnswer(id, choice)
      await q.refresh()
    } catch { /* 没送到:按钮放开,主人可以再点 */ } finally { answering.current = false; setBusy(false) }
  }, [backend, online, q.refresh])
  return { seen, answer, answering: busy, places: q.data?.places ?? EMPTY, stale: !online || !!q.error || q.data === undefined || (q.syncedAt ?? 0) < since, error: q.error, refresh: q.refresh }
}
