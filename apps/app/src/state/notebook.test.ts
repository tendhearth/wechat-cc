import { beforeEach, expect, it, vi } from 'vitest'
import type { NotebookEntryT, NotebookPageQueryT, NotebookPageResponseT } from '@wechat-cc/protocol'
import type { Backend } from '../backend/types'
import { notebookStorage } from '../net/notebook-storage'
import { makeNotebook, makeNotebookDrafts } from './notebook-store'

const disk = vi.hoisted(() => new Map<string, string>())
const setItem = vi.hoisted(() => vi.fn(async (key: string, value: string) => { disk.set(key, value) }))
vi.mock('expo-secure-store', () => ({
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 'device-only',
  getItemAsync: async (key: string) => disk.get(key) ?? null,
  setItemAsync: setItem,
  deleteItemAsync: async (key: string) => { disk.delete(key) },
}))

const yesterday = '2026-11-03'
const today = '2026-11-04'
const active = () => true
const receipt: NotebookEntryT = {
  id: 'e0b63c71-a49d-49ea-a3b5-479ac63c49eb', author: 'owner', body: 'offline note',
  day: today, createdAt: 2, clientId: 'queued', struckAt: null, refId: null, origin: 'app',
}
function page(day: string, current = today): NotebookPageResponseT {
  return { day, today: current, days: [yesterday], entries: day === yesterday ? [{ ...receipt, day, clientId: null }] : [],
    paper: 'ruled', penPending: false, pen: { font: 'kai', ink: 'blueBlack', reason: '' } }
}
function backend(notebookPage: (query: NotebookPageQueryT) => Promise<NotebookPageResponseT>, online = true) {
  return { mode: 'live', connection: () => ({ state: online ? 'online' : 'offline' }),
    notebookPage, notebookWrite: vi.fn().mockResolvedValue(receipt) } as unknown as Backend
}

beforeEach(() => { disk.clear(); setItem.mockClear() })

it('requests an empty today explicitly and stops after two reads', async () => {
  const read = vi.fn(async ({ day }: NotebookPageQueryT) => {
    if (read.mock.calls.length > 2) throw new Error('unexpected repeated read')
    return page(day ?? yesterday)
  })
  const notebook = makeNotebook(backend(read), null, active)
  await notebook.refresh()
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(read.mock.calls.map(([query]) => query.day)).toEqual([undefined, today])
  expect(notebook.getSnapshot().day).toBe(today)
  expect(notebook.getSnapshot().entries).toEqual([])
  notebook.open(yesterday)
  expect(notebook.getSnapshot().entries).toEqual(page(yesterday).entries)
})

it('restores an acknowledged line on its daemon day after an offline restart', async () => {
  const storage = notebookStorage('pair', active)
  await storage.savePage(page(yesterday, yesterday))
  await storage.saveQueue([{ clientId: receipt.clientId, body: receipt.body, createdAt: 1, day: yesterday }])
  const offline = vi.fn().mockRejectedValue(new Error('offline'))
  const notebook = makeNotebook(backend(offline), 'pair', active)
  await notebook.refresh()
  await notebook.flush(active)
  expect(await storage.loadQueue()).toEqual([])

  const restarted = makeNotebook(backend(offline, false), 'pair', active)
  await restarted.refresh()
  restarted.select(today)
  expect(restarted.getSnapshot().entries).toEqual([receipt])
  expect(restarted.getSnapshot().pending).toEqual([])
})

it('follows midnight with an explicit day and reads the explicit day when returning to today', async () => {
  const tomorrow = '2026-11-05'
  let current = today
  const read = vi.fn(async ({ day }: NotebookPageQueryT) => page(day ?? current, current))
  const notebook = makeNotebook(backend(read), null, active)
  await notebook.refresh()
  current = tomorrow
  await notebook.refresh()
  expect(read.mock.calls.map(([query]) => query.day)).toEqual([undefined, today, tomorrow])
  expect(notebook.getSnapshot().day).toBe(tomorrow)
  notebook.select(yesterday)
  await notebook.refresh()
  notebook.select(tomorrow)
  await notebook.refresh()
  expect(read.mock.calls.slice(3).map(([query]) => query.day)).toEqual([yesterday, tomorrow])
})

it('honors the reply day even when the cached calendar still calls it today', async () => {
  await notebookStorage('pair', active).savePage(page(yesterday, yesterday))
  const read = vi.fn(async ({ day }: NotebookPageQueryT) => page(day ?? today))
  const notebook = makeNotebook(backend(read), 'pair', active)
  await notebook.refresh()
  read.mockClear()
  notebook.open(today)
  await Promise.resolve()
  expect(read).not.toHaveBeenCalled()

  const tomorrow = '2026-11-05'
  read.mockImplementation(async ({ day }) => page(day ?? tomorrow, tomorrow))
  await notebook.refresh()
  expect(read.mock.calls.map(([query]) => query.day)).toEqual([today])
  expect(notebook.getSnapshot().day).toBe(today)
  expect(notebook.getSnapshot().today).toBe(tomorrow)
})

it('keeps the original queue until the receipt is durable and prunes the receipt after caching its day', async () => {
  const storage = notebookStorage('pair', active)
  const queued = { clientId: receipt.clientId, body: receipt.body, createdAt: 1, day: yesterday }
  await storage.savePage(page(yesterday, yesterday))
  await storage.saveQueue([queued])
  const read = vi.fn().mockRejectedValue(new Error('offline'))
  const client = backend(read)
  const notebook = makeNotebook(client, 'pair', active)
  await notebook.refresh()
  setItem.mockImplementation(async (key, value) => {
    if (key === 'tendhearth.notebook.receipts.v1') {
      setItem.mockImplementation(async (nextKey, nextValue) => { disk.set(nextKey, nextValue) })
      throw new Error('interrupted receipt write')
    }
    disk.set(key, value)
  })
  await notebook.flush(active)
  expect(await storage.loadQueue()).toEqual([queued])
  await notebook.flush(active)
  expect(await storage.loadQueue()).toEqual([])
  expect(await storage.loadReceipts()).toEqual([receipt])
  expect(vi.mocked(client.notebookWrite).mock.calls.map(([input]) => input.clientId)).toEqual(['queued', 'queued'])
  await storage.savePage({ ...page(today), entries: [receipt] })
  expect(await storage.loadReceipts()).toEqual([])
  expect((await storage.loadPage())?.entries).toEqual([receipt])
})

it('retains notebook drafts and a pending write only for their credential during a switch', async () => {
  const aDrafts = makeNotebookDrafts(), bDrafts = makeNotebookDrafts()
  let ownsScreen = true
  const a = makeNotebook(backend(async () => page(today), false), 'a', () => ownsScreen, true, aDrafts)
  await a.refresh()
  a.setDraft('pending A')
  a.write(() => false)
  a.setDraft('draft A')
  ownsScreen = false
  a.setDraft('late callback')
  const b = makeNotebook(backend(async () => page(today), false), 'b', active, true, bDrafts)
  expect(b.getSnapshot()).toMatchObject({ draft: '', pending: [] })
  b.setDraft('draft B')
  const reopened = makeNotebook(backend(async () => page(today), false), 'a', active, true, aDrafts)
  expect(reopened.getSnapshot().draft).toBe('draft A')
  expect(reopened.getSnapshot().pending.map(row => row.body)).toEqual(['pending A'])
  expect(b.getSnapshot().draft).toBe('draft B')
})

it('forgets a cached receipt when the daemon no longer has that line', async () => {
  const storage = notebookStorage('pair', active)
  await storage.saveReceipt(receipt)
  const notebook = makeNotebook(backend(async () => page(today)), 'pair', active)
  await notebook.refresh()
  expect(notebook.getSnapshot().entries).toEqual([])
  expect(await storage.loadReceipts()).toEqual([])
})

it('retires a queued write when the daemon says it was already deleted', async () => {
  const storage = notebookStorage('pair', active)
  await storage.saveQueue([{ clientId: receipt.clientId, body: receipt.body, day: today, createdAt: 1 }])
  const client = backend(async () => page(today))
  vi.mocked(client.notebookWrite).mockResolvedValue(null)
  const notebook = makeNotebook(client, 'pair', active)
  await notebook.refresh()
  await notebook.flush(active)
  await notebook.flush(active)
  expect(client.notebookWrite).toHaveBeenCalledTimes(1)
  expect(notebook.getSnapshot()).toMatchObject({ entries: [], pending: [] })
  expect(await storage.loadQueue()).toEqual([])
})

it('applies deletion sync to other cached days, receipts and offline writes', async () => {
  const reply = { ...receipt, id: '61693868-c955-40a8-a7a2-3fd7f69d9ac6', refId: receipt.id, clientId: null,
    day: yesterday, author: 'cc' as const }
  const storage = notebookStorage('pair', active)
  const client = backend(async ({ day }) => ({ ...page(day ?? today), entries: day === yesterday ? [reply] : [] }))
  const notebookDeletions = vi.fn(async (_after: number) => ({ deleted: [] as Array<{ id: string; clientId: string | null; clearsPenReason: boolean }>, nextAfter: 0, more: false }))
  client.notebookDeletions = notebookDeletions
  await storage.saveReceipt(receipt)
  const pending = { clientId: 'queued-elsewhere', body: 'deleted queued write', day: today, createdAt: 1 }
  await storage.saveQueue([pending])
  const notebook = makeNotebook(client, 'pair', active)
  notebook.open(yesterday)
  await notebook.refresh()
  expect(notebook.getSnapshot().entries).toEqual([reply])
  expect(notebook.getSnapshot().pending).toEqual([pending])
  notebookDeletions.mockResolvedValueOnce({ deleted: [
    ...[reply, receipt].map(({ id, clientId }) => ({ id, clientId, clearsPenReason: false })),
    { id: 'fe9a59c6-b770-4d40-9b69-28994c5ec730', clientId: pending.clientId, clearsPenReason: false },
  ], nextAfter: 3, more: false })
  notebook.open(today)
  await notebook.refresh()
  notebook.open(yesterday)
  expect(notebook.getSnapshot()).toMatchObject({ entries: [], pending: [] })
  await notebook.refresh()
  expect(notebook.getSnapshot().entries).toEqual([])
  expect(await storage.loadReceipts()).toEqual([])
  expect(await storage.loadQueue()).toEqual([])
  expect(notebookDeletions).toHaveBeenLastCalledWith(3)
})

it('cleans the original computer after a successful delete returns during a switch', async () => {
  let current = true
  let complete!: (rows: { id: string; clientId: string | null; clearsPenReason: boolean }[]) => void
  const client = backend(async () => ({ ...page(today), entries: [receipt] }))
  client.notebookDelete = () => new Promise(resolve => { complete = resolve })
  const a = notebookStorage('a', active, true)
  const b = notebookStorage('b', active, true)
  await a.savePage({ ...page(today), entries: [receipt] })
  await b.savePage({ ...page(today), entries: [receipt] })
  const notebook = makeNotebook(client, 'a', () => current, true)
  await notebook.refresh()
  const removing = notebook.remove(receipt)
  current = false
  complete([{ id: receipt.id, clientId: receipt.clientId, clearsPenReason: false }])
  expect(await removing).toBe(true)
  expect((await a.loadPage())?.entries).toEqual([])
  expect((await b.loadPage())?.entries).toEqual([receipt])
})
