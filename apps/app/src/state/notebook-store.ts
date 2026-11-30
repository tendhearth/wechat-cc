// 本子的纯存储逻辑(读页、排队、回执、缓存),不碰 React 和 BackendProvider:
// 测试直接拿一个假后端来建,不用 mock 内部模块(mock-internal 守卫)。钩子在 notebook.tsx。
import { NotebookBody, notebookDeletionEffects, type NotebookDeletionT, type NotebookEntryT, type NotebookPageResponseT, type NotebookPaperT } from '@wechat-cc/protocol'
import type { Backend } from '../backend/types'
import { notebookStorage } from '../net/notebook-storage'
import { uuid } from '../net/uuid'
import { acknowledgeNotebookLine, flushNotebookQueue, notebookLineKey, notebookPenAfterDelete, readNotebookPage, type PendingLine } from '../view/notebook'

let notebookId = 0

export type NotebookDrafts = { draft: string; pending: Map<string, PendingLine> }
export const makeNotebookDrafts = (): NotebookDrafts => ({ draft: '', pending: new Map() })

export function makeNotebook(backend: Backend, scope: string | null, current: () => boolean, multi = false, drafts?: NotebookDrafts) {
  const disk = backend.mode === 'live' && scope ? notebookStorage(scope, current, multi) : undefined
  let pending: PendingLine[] = [...(drafts?.pending.values() ?? [])]
  let pages = new Map<string, NotebookPageResponseT>()
  let metadata: NotebookPageResponseT | undefined
  let selected: string | undefined
  let draft = drafts?.draft ?? ''
  let revision = 0
  let reading: Promise<void> | undefined
  let readingSelection: string | undefined
  let flushing = false
  let changing = false
  let locallyChanged = false
  const deleting = new Set<string>()
  let deletionCursor = 0
  let penReasonRevision = 0
  let deletionSync: Promise<void> | undefined
  const removedIds = new Set<string>()
  const removedClients = new Set<string>()
  const keep = (row: NotebookEntryT) => !removedIds.has(row.id) && (row.clientId === null || !removedClients.has(row.clientId))
  const receipts = new Map<string, NotebookEntryT>()
  const listeners = new Set<() => void>()

  function snapshot() {
    const today = metadata?.today
    const day = selected ?? today
    const entries = pages.get(day ?? '')?.entries ?? []
    const visibleReceipts = [...receipts.values()].filter(row => day === undefined || row.day === day)
    const seen = new Set(entries.map(notebookLineKey))
    return { today, day, draft, pending, entries: [...entries, ...visibleReceipts.filter(row => !seen.has(notebookLineKey(row)))],
      timeZone: metadata?.timeZone, paper: metadata?.paper ?? 'ruled', pen: metadata?.pen, penPending: metadata?.penPending ?? false, days: [...new Set([
        ...(metadata?.days ?? []), ...[...receipts.values()].map(row => row.day), ...pending.flatMap(row => row.day ? [row.day] : []),
      ])] }
  }
  let value = snapshot()
  function publish() { value = snapshot(); for (const listener of listeners) listener() }

  const cacheReady = Promise.all([
    disk?.loadPage().catch(() => undefined),
    disk?.loadReceipts().catch(() => []),
  ]).then(([page, savedReceipts]) => {
    if (!current()) return
    for (const entry of savedReceipts ?? []) receipts.set(notebookLineKey(entry), entry)
    if (page) {
      metadata = page
      pages.set(page.day, page)
      if (!locallyChanged && page.day !== page.today) selected = page.day
    }
    publish()
  })
  let queueReady: Promise<void> | undefined
  function loadQueue() {
    if (!disk) return
    return queueReady ??= disk.loadQueue().then(async rows => {
      await cacheReady
      if (!rows || !current()) return
      const cached = metadata && pages.get(metadata.day)
      const saved = new Set(cached?.entries.map(notebookLineKey))
      const confirmed = (row: PendingLine) => removedClients.has(row.clientId) || receipts.has(row.clientId) || saved.has(row.clientId)
      const local = pending.filter(row => !confirmed(row))
      const ids = new Set(local.map(row => row.clientId))
      const remaining = rows.filter(row => !confirmed(row) && !ids.has(row.clientId))
      if (remaining.length !== rows.length) await disk.saveQueue([...remaining, ...local])
      if (!current()) return
      for (const row of pending) if (confirmed(row)) drafts?.pending.delete(row.clientId)
      pending = [...remaining, ...local].filter(row => !removedClients.has(row.clientId))
      publish()
    }).catch(error => { queueReady = undefined; throw error })
  }
  void loadQueue()?.catch(() => {})
  function discard(clientId: string) {
    pending = pending.filter(row => row.clientId !== clientId)
    drafts?.pending.delete(clientId)
  }
  async function applyDeletions(deleted: readonly NotebookDeletionT[]) {
    if (!deleted.length) return
    const { clients, clearsPenReason } = notebookDeletionEffects(deleted)
    for (const row of deleted) if (row.id) removedIds.add(row.id)
    for (const client of clients) {
      removedClients.add(client)
      discard(client)
    }
    if (clearsPenReason) {
      penReasonRevision++
      if (metadata) metadata = { ...metadata, pen: { ...metadata.pen, reason: '' } }
    }
    for (const [day, page] of pages) pages.set(day, { ...page, entries: page.entries.filter(keep) })
    for (const [key, row] of receipts) if (!keep(row)) receipts.delete(key)
    publish()
    await disk?.forgetEntries(deleted)
  }

  function syncDeletions() {
    return deletionSync ??= (async () => {
      while (current()) {
        const result = await backend.notebookDeletions?.(deletionCursor)
        if (!result) return
        await applyDeletions(result.deleted)
        if (!result.more || result.nextAfter <= deletionCursor) {
          deletionCursor = result.nextAfter
          return
        }
        deletionCursor = result.nextAfter
      }
    })().finally(() => { deletionSync = undefined })
  }

  const saveQueue = async () => { await loadQueue(); await disk?.saveQueue(pending) }
  const savePage = () => {
    const page = pages.get(value.day ?? '')
    return page && metadata ? disk?.savePage({ ...metadata, day: page.day, entries: page.entries }) : undefined
  }

  async function refresh() {
    await cacheReady
    if (!current()) return
    if (reading && readingSelection === selected) return reading
    const selection = selected
    const stamp = revision
    const penStamp = penReasonRevision
    const valid = () => current() && selected === selection && stamp === revision
    const read = (day?: string) => readNotebookPage(query => backend.notebookPage(query), day)
      .finally(() => syncDeletions().catch(() => {}))
    const scrubPage = (page: NotebookPageResponseT) => ({
      ...page, entries: page.entries.filter(keep),
      pen: penStamp === penReasonRevision ? page.pen : { ...page.pen, reason: '' },
    })
    readingSelection = selection
    const task = (async () => {
      await disk?.forgetEntries([]).catch(() => {})
      let page = await read(selection ?? metadata?.today)
      if (!valid()) return
      if (selection === undefined && page.day !== page.today) {
        const today = page.today
        // Keep the last occupied day and calendar even if today's explicit read fails.
        metadata = scrubPage(page)
        pages.set(page.day, metadata)
        publish()
        page = await read(today)
      }
      await loadQueue()?.catch(() => {})
      if (!valid()) return
      page = scrubPage(page)
      pages.set(page.day, page)
      metadata = page
      const confirmed = new Set(page.entries.filter(entry => entry.author === 'owner').map(notebookLineKey))
      for (const [key, entry] of receipts) if (entry.day === page.day) receipts.delete(key)
      const dated = pending.some(row => !row.day)
      if (dated) pending = pending.map(row => row.day ? row : { ...row, day: page.today })
      publish()
      const saving = value.day === page.day ? disk?.savePage(page, true) : undefined
      await saving
      // A read can also confirm a queued write. Retire it only after its page is durable.
      if (!valid()) return
      const remaining = pending.filter(row => !confirmed.has(row.clientId))
      if (value.day === page.day && (!disk || saving) && remaining.length !== pending.length) {
        for (const row of pending) if (confirmed.has(row.clientId)) drafts?.pending.delete(row.clientId)
        pending = remaining
        publish()
        await saveQueue()
      } else if (dated) {
        await saveQueue()
      }
    })().catch(() => {})
    reading = task
    await task
    if (reading === task) {
      reading = undefined
      if (current() && selected === selection && stamp !== revision) void refresh()
    }
  }

  async function flush(active: () => boolean) {
    if (flushing || !current()) return
    flushing = true
    try {
      await cacheReady
      await loadQueue()
      const attempted = new Set<string>()
      while (current() && active()) {
        const rows = pending.filter(row => !attempted.has(row.clientId))
        if (!rows.length) break
        await disk?.saveQueue(pending)
        if (backend.connection().state !== 'online') break
        for (const row of rows) attempted.add(row.clientId)
        await flushNotebookQueue(rows, input => removedClients.has(input.clientId) ? Promise.resolve(null) : backend.notebookWrite(input), async entry => {
          if (!current() || !pending.some(row => row.clientId === entry.clientId)) return
          await disk?.saveReceipt(entry)
          if (!current() || !pending.some(row => row.clientId === entry.clientId)) return
          revision++
          receipts.set(notebookLineKey(entry), entry)
          if (entry.clientId) drafts?.pending.delete(entry.clientId)
          const acknowledged = acknowledgeNotebookLine(pending, pages, entry)
          pending = acknowledged.pending
          pages = acknowledged.pages
          publish()
          void savePage()?.catch(() => {})
          if (entry.day !== metadata?.today) void refresh()
        }, () => current() && active() && backend.connection().state === 'online', clientId => {
          if (!current()) return
          discard(clientId)
          publish()
          void refresh()
        })
        await saveQueue()
      }
    } catch { /* Local storage or transport will be retried while the page is open. */ }
    finally { flushing = false }
  }

  function chooseDay(day?: string) {
    locallyChanged = true
    selected = day
    revision++
    publish()
    void savePage()?.catch(() => {})
  }

  return {
    id: ++notebookId,
    getSnapshot: () => value,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener) } },
    refresh, flush,
    open: chooseDay,
    select(day?: string) {
      chooseDay(day === metadata?.today ? undefined : day)
      void refresh()
    },
    setDraft(text: string) {
      if (drafts && !current()) return
      locallyChanged = true
      draft = text
      if (drafts) drafts.draft = text
      publish()
    },
    write(active: () => boolean) {
      const body = draft
      if (drafts && !current()) return
      if (value.day !== value.today || !NotebookBody.safeParse(body).success) return
      locallyChanged = true
      const row = { clientId: uuid(), body, day: metadata?.today, createdAt: Date.now() }
      pending = [...pending, row]
      drafts?.pending.set(row.clientId, row)
      draft = ''
      if (drafts) drafts.draft = ''
      publish()
      void saveQueue().catch(() => {})
      void flush(active)
    },
    async paper(paper: NotebookPaperT) {
      if (changing) return
      changing = true
      try {
        const result = await backend.notebookPaper(paper)
        if (current() && metadata) { revision++; metadata = { ...metadata, paper: result }; publish(); void savePage()?.catch(() => {}) }
        else void refresh()
      } catch { /* Keep the last known paper. */ }
      finally { changing = false }
    },
    async remove(entry: NotebookEntryT) {
      if (!current() || deleting.has(entry.id)) return false
      deleting.add(entry.id)
      try {
        const deleted = await backend.notebookDelete(entry.id)
        revision++
        const legacy = () => {
          const replies = entry.author === 'owner'
            ? [...pages.values()].flatMap(page => page.entries.filter(row => row.refId === entry.id)) : []
          return [entry, ...replies].map(row => ({ id: row.id, clientId: row.clientId,
            clearsPenReason: !!metadata && notebookPenAfterDelete(metadata.pen, row) !== metadata.pen }))
        }
        await applyDeletions(deleted?.length ? deleted : legacy()).catch(() => {})
        if (current()) void refresh()
        return true
      } catch { return false }
      finally { deleting.delete(entry.id) }
    },
    async strike(entry: NotebookEntryT) {
      const struck = entry.struckAt === null
      try {
        await backend.notebookStrike(entry.id, struck)
        if (!current()) return
        revision++
        const page = pages.get(entry.day)
        if (page) pages.set(entry.day, { ...page, entries: page.entries.map(row => row.id === entry.id ? { ...row, struckAt: struck ? Date.now() : null } : row) })
        const key = notebookLineKey(entry)
        if (receipts.has(key)) {
          const updated = { ...entry, struckAt: struck ? Date.now() : null }
          receipts.set(key, updated)
          void disk?.saveReceipt(updated).catch(() => {})
        }
        publish()
        void savePage()?.catch(() => {})
        void refresh()
      } catch { /* Keep the last known entry. */ }
    },
  }
}
