import { useLayoutEffect, useMemo, useSyncExternalStore } from 'react'
import type { Backend } from '../backend/types'
import { clearNotebookStorage } from '../net/notebook-storage'
import { useBackendCtx } from './BackendProvider'
import { useOptionalSession } from './session'
import { makeNotebook, makeNotebookDrafts, type NotebookDrafts } from './notebook-store'

let activeBackend: Backend | undefined
const notebooks = new WeakMap<Backend, ReturnType<typeof makeNotebook>>()
const draftsByScope = new Map<string, NotebookDrafts>()
export const forgetNotebookDrafts = (scope: string) => { draftsByScope.delete(scope) }

function notebookDrafts(scope: string | null, multi: boolean) {
  if (!multi || !scope) return undefined
  let drafts = draftsByScope.get(scope)
  if (!drafts) { drafts = makeNotebookDrafts(); draftsByScope.set(scope, drafts) }
  return drafts
}

export function NotebookCache() {
  const { backend, inputScope, boundEpoch } = useBackendCtx()
  const session = useOptionalSession()
  const multi = session?.multiComputer ?? false
  const fixture = session?.offlineFixture ?? false
  const isCurrent = session?.isCurrent
  useLayoutEffect(() => {
    activeBackend = backend
    if (backend.mode === 'demo' && !multi) void clearNotebookStorage(() => activeBackend === backend).catch(() => {})
    if (!notebooks.has(backend)) notebooks.set(backend, makeNotebook(backend, fixture ? null : inputScope, () => backend === activeBackend && (!multi || !!isCurrent?.(boundEpoch)), multi, notebookDrafts(inputScope, multi)))
    return () => { if (activeBackend === backend) activeBackend = undefined }
  }, [backend, inputScope, boundEpoch, multi, fixture, isCurrent])
  return null
}

export function useNotebook() {
  const { backend, inputScope, boundEpoch } = useBackendCtx()
  const session = useOptionalSession()
  const multi = session?.multiComputer ?? false
  const fixture = session?.offlineFixture ?? false
  const isCurrent = session?.isCurrent
  const notebook = useMemo(() => {
    const known = notebooks.get(backend)
    if (known) return known
    const created = makeNotebook(backend, fixture ? null : inputScope, () => backend === activeBackend && (!multi || !!isCurrent?.(boundEpoch)), multi, notebookDrafts(inputScope, multi))
    notebooks.set(backend, created)
    return created
  }, [backend, inputScope, boundEpoch, multi, fixture, isCurrent])
  return { notebook, value: useSyncExternalStore(notebook.subscribe, notebook.getSnapshot, notebook.getSnapshot) }
}
