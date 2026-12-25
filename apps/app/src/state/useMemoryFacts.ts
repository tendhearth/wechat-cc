import { useState } from 'react'
import { BackendError, type MemoryVerdict } from '../backend/types'
import { t } from '../i18n'
import { useLang } from '../i18n/useLang'
import { canSubmit } from '../view/connection'
import { useBackendCtx } from './backend-context'
import { useConnection, useQuery } from './hooks'

/** 「记住的」那一页的数据和动作(手机、桌面同一份):读、逐条纠错、收回的话、恢复。画面在 ui/MemoryFacts.tsx。 */
export function useMemoryFacts() {
  const lang = useLang()
  const { backend, store } = useBackendCtx()
  const online = canSubmit(useConnection())
  const memory = useQuery('memory', () => backend.memory(), { refreshOnMount: true })
  // 收回的话(架构终态 G6,主人 10-26 第 2 / 3 条):主人收回过的那几句,每条能恢复;恢复后显示电脑回的那句(随之删掉的笔记行不会回来)
  const retractions = useQuery('memory-retractions', () => backend.memoryRetractions(), { refreshOnMount: true })
  const [open, setOpen] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState<string | null>(null)
  const [restoring, setRestoring] = useState<string | null>(null)
  const [restoreNote, setRestoreNote] = useState<string | null>(null)
  const revalidate = () => {
    // A read issued before a confirmed mutation may still be in flight; wait it out, then read the new state.
    const since = store.clock()
    return Promise.all([
      store.query('memory', () => backend.memory()).revalidate(since),
      store.query('memory-retractions', () => backend.memoryRetractions()).revalidate(since),
    ])
  }
  const restore = async (key: string) => {
    if (restoring || !online) return
    setRestoring(key); setRestoreNote(null); setNote(null)
    try {
      const r = await backend.restoreMemory(key)
      setRestoreNote(r.note)
      await revalidate()
    } catch (e) { setRestoreNote(t(lang, e instanceof BackendError && e.code === 'not_found' ? 'memory.gone' : 'memory.retractions.failed')) }
    finally { setRestoring(null) }
  }
  const correct = async (id: string, verdict: MemoryVerdict) => {
    if (busy || !online) return
    setBusy(true); setNote(null); setRestoreNote(null)
    try {
      await backend.correctMemory(id, verdict)
      setOpen(null)
      await revalidate()
      setNote(t(lang, 'memory.done'))
    }
    catch (e) { setNote(t(lang, e instanceof BackendError && e.code === 'not_found' ? 'memory.gone' : 'memory.failed')) }
    finally { setBusy(false) }
  }
  const toggle = (id: string | null) => { setOpen(open === id ? null : id); setNote(null) }
  return { memory, retractions, online, open, close: () => setOpen(null), toggle, busy, note, correct, restoring, restoreNote, restore, revalidate }
}
export type MemoryFactsState = ReturnType<typeof useMemoryFacts>
