import { useState } from 'react'
import { BackendError } from '../backend/types'
import { t } from '../i18n'
import { useLang } from '../i18n/useLang'
import { canSubmit } from '../view/connection'
import { useBackendCtx } from './backend-context'
import { useConnection, useQuery } from './hooks'

/** 「记住的」那一页的数据和动作(手机、桌面同一份):读、把一句改成对的、忘掉、撤销、收回的话、恢复。画面在 ui/MemoryFacts.tsx。 */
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
  // 刚改 / 刚忘的那一次收回的编号(撤销用)和它在列表里的位置(那句话写在那儿)。老电脑不给编号 ⇒ 没有撤销,仍能去「收回的话」里恢复
  const [undoKey, setUndoKey] = useState<string | null>(null)
  const [noteAt, setNoteAt] = useState<{ section: string; index: number } | null>(null)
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
    setRestoring(key); setRestoreNote(null); setNote(null); setUndoKey(null)
    try {
      const r = await backend.restoreMemory(key)
      setRestoreNote(r.note)
      await revalidate()
    } catch (e) { setRestoreNote(t(lang, e instanceof BackendError && e.code === 'not_found' ? 'memory.gone' : 'memory.retractions.failed')) }
    finally { setRestoring(null) }
  }
  /** 改动都走这里:一次一件,成了才收起、重读;失败留在原处能再点。 */
  const change = async (run: () => Promise<{ note: string; undo: string | null }>, failed: (code: string | null) => string) => {
    if (busy || !online) return
    setBusy(true); setNote(null); setRestoreNote(null)
    try {
      const done = await run()
      setOpen(null)
      await revalidate()
      setUndoKey(done.undo); setNote(done.note)
    }
    catch (e) { setNote(failed(e instanceof BackendError ? e.code : null)) }
    finally { setBusy(false) }
  }
  const forget = (id: string) => change(
    async () => ({ note: t(lang, 'memory.done'), undo: (await backend.correctMemory(id, 'delete')).undo }),
    code => t(lang, code === 'not_found' ? 'memory.gone' : 'memory.failed'),
  )
  const rewrite = (id: string, text: string) => change(
    async () => ({ note: t(lang, 'memory.rewritten'), undo: (await backend.correctMemory(id, 'wrong', text)).undo }),
    // invalid:跑 CC 的那台还是老版本,不认得「改成这句」
    code => t(lang, code === 'not_found' ? 'memory.gone' : code === 'invalid' ? 'memory.rewriteUnsupported' : 'memory.failed'),
  )
  const undo = async () => {
    if (!undoKey) return
    await change(
      async () => ({ note: (await backend.restoreMemory(undoKey, { undo: true })).note, undo: null }),
      code => t(lang, code === 'not_found' ? 'memory.gone' : 'memory.retractions.failed'),
    )
  }
  const toggle = (id: string | null, section: string, index: number) => { setOpen(open === id ? null : id); setNote(null); setUndoKey(null); setNoteAt({ section, index }) }
  return { memory, retractions, online, open, toggle, busy, note, noteAt, undoKey, forget, rewrite, undo, restoring, restoreNote, restore, revalidate }
}
export type MemoryFactsState = ReturnType<typeof useMemoryFacts>
