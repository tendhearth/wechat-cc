import { useCallback, useEffect, useRef, useState } from 'react'
import { useFocusEffect } from 'expo-router'
import type { GoalWrite, StandingGoal } from '@wechat-cc/protocol'
import { BackendError, type Backend } from '../backend/types'
import { goalRefused, sendGoalWrite } from '../backend/standing-goals'
import { useBackendCtx } from './BackendProvider'
import { useConnection, useQuery } from './hooks'

export function useGoalAvailability() {
  const { backend } = useBackendCtx()
  const online = useConnection().state === 'online'
  const available = useQuery('places', () => backend.places!(), { enabled: !!backend.goals && !!backend.places && online, refreshOnMount: true })
  return { enabled: available.data?.standingGoals === true, online, refresh: available.refresh }
}

export function useGoalList(waiting = false) {
  const { backend } = useBackendCtx()
  const capability = useGoalAvailability()
  const enabled = !!backend.goals && capability.enabled
  const list = useQuery(waiting ? 'goals:waiting' : 'goals:list',
    () => backend.goals!.list(waiting ? {state:'decision'} : {}),
    {enabled:enabled && capability.online, refreshOnMount:true})
  useFocusEffect(useCallback(() => {
    if (!capability.online || !backend.goals) return
    void capability.refresh()
    if (enabled) void list.refresh()
    const tick = setInterval(() => {
      void capability.refresh()
      if (enabled) void list.refresh()
    }, 15_000)
    return () => clearInterval(tick)
  }, [capability.online, capability.refresh, backend, enabled, list.refresh]))
  return { ...list, enabled, online:capability.online }
}

const attempts = new WeakMap<Backend, Map<string, GoalWrite>>()
export function useGoalWrite(key: string, onSaved: (goal: StandingGoal) => void | Promise<void>) {
  const { backend, boundEpoch, isCurrent } = useBackendCtx()
  const pending = attempts.get(backend) ?? new Map<string, GoalWrite>()
  if (!attempts.has(backend)) attempts.set(backend, pending)
  const inflight = useRef(false)
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const run = async (next?: GoalWrite) => {
    const old = pending.get(key)
    const attempt = old ?? next
    if (!attempt || !backend.goals || inflight.current || (isCurrent && !isCurrent(boundEpoch))) return
    inflight.current = true
    pending.set(key, attempt)
    setBusy(true)
    setError(null)
    try {
      const goal = await sendGoalWrite(backend.goals, attempt, !!old)
      pending.delete(key)
      if (mounted.current && (!isCurrent || isCurrent(boundEpoch))) await onSaved(goal)
    } catch (e) {
      if (goalRefused(e)) pending.delete(key)
      setError(e instanceof BackendError ? e.code : 'unknown')
    } finally {
      inflight.current = false
      setBusy(false)
    }
  }
  return { busy, error, pending: pending.get(key), run, clear: () => setError(null) }
}
