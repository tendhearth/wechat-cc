import * as SecureStore from 'expo-secure-store'
import { NotebookBody, NotebookDay, NotebookDeletion, NotebookEntry, NotebookPageResponse, notebookDeletionEffects, type NotebookDeletionT, type NotebookEntryT, type NotebookPageResponseT } from '@wechat-cc/protocol'
import z from 'zod'

const options = { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY }
const keys = { page: 'tendhearth.notebook.page.v1', queue: 'tendhearth.notebook.queue.v1', receipts: 'tendhearth.notebook.receipts.v1' } as const
const pointerSchema = z.object({ scope: z.string(), bank: z.union([z.literal(0), z.literal(1)]), count: z.number().int().nonnegative() })
const pendingSchema = z.object({ clientId: z.string(), body: NotebookBody, day: NotebookDay.optional(), createdAt: z.number() }).array()
const deletionKey = (scope: string) => `tendhearth.notebook.deletions.v1.${scope}`
const pendingDeletions = new Map<string, NotebookDeletionT[]>()
let cleanupRevision = 0
let operations = Promise.resolve()

function serial<T>(run: () => Promise<T>) {
  const result = operations.then(run)
  operations = result.then(() => {}, () => {})
  return result
}

async function readPointer(key: string) {
  const raw = await SecureStore.getItemAsync(key, options)
  return raw === null ? null : pointerSchema.parse(JSON.parse(raw))
}

async function clearBank(key: string, bank: number, keep = 0) {
  const prefix = `${key}.${bank}`
  const count = Number(await SecureStore.getItemAsync(`${prefix}.count`, options))
  for (let i = keep; i < count; i++) await SecureStore.deleteItemAsync(`${prefix}.${i}`, options)
  if (keep === 0 && count) await SecureStore.deleteItemAsync(`${prefix}.count`, options)
}

async function clear(key: string) {
  await Promise.all([clearBank(key, 0), clearBank(key, 1)])
  await SecureStore.deleteItemAsync(key, options)
}

export function clearNotebookStorage(current: () => boolean) {
  return serial(async () => {
    if (!current()) return
    const pointers = await Promise.all(Object.values(keys).map(key => readPointer(key).catch(() => null)))
    await Promise.all(Object.values(keys).map(clear))
    const scopes = new Set(pointers.flatMap(pointer => pointer ? [pointer.scope] : []))
    for (const scope of scopes) await clearDeletions(scope)
  })
}

async function read<T>(key: string, scope: string, parse: (value: unknown) => T, preserveOtherScope = false): Promise<T | undefined> {
  const pointer = await readPointer(key)
  if (!pointer) return
  if (pointer.scope !== scope) {
    if (!preserveOtherScope) await clear(key)
    return
  }
  let json = ''
  for (let start = 0; start < pointer.count; start += 8) {
    const parts = await Promise.all(Array.from({ length: Math.min(8, pointer.count - start) }, (_, i) =>
      SecureStore.getItemAsync(`${key}.${pointer.bank}.${start + i}`, options)))
    if (parts.some(part => part === null)) throw new Error('notebook_storage_incomplete')
    json += parts.join('')
  }
  return parse(JSON.parse(json))
}

/** SecureStore values are kept below 1800 UTF-8 bytes. Switching the pointer last keeps the previous committed value on a partial write. */
async function write(key: string, scope: string, json: string, current: () => boolean) {
  if (!current()) return
  const previous = await readPointer(key)
  const bank = previous?.bank === 0 ? 1 : 0
  const prefix = `${key}.${bank}`
  const parts = json.match(/[^]{1,450}/gu) ?? []
  const oldCount = Number(await SecureStore.getItemAsync(`${prefix}.count`, options))
  await SecureStore.setItemAsync(`${prefix}.count`, String(Math.max(oldCount, parts.length)), options)
  for (let i = 0; i < parts.length; i++) {
    await SecureStore.setItemAsync(`${prefix}.${i}`, parts[i]!, options)
  }
  await clearBank(key, bank, parts.length)
  await SecureStore.setItemAsync(`${prefix}.count`, String(parts.length), options)
  if (!current()) return
  await SecureStore.setItemAsync(key, JSON.stringify({ scope, bank, count: parts.length }), options)
  if (previous) await clearBank(key, previous.bank).catch(() => {})
}

async function scopedNotebookKey(key: string, scope: string) {
  const legacy = await readPointer(key).catch(() => null)
  return legacy?.scope === scope ? key : `${key}.${scope}`
}

async function clearDeletions(scope: string) {
  await clear(deletionKey(scope))
  pendingDeletions.delete(scope)
}

export function removeComputerNotebook(scope: string) {
  return serial(async () => {
    for (const key of Object.values(keys)) await clear(await scopedNotebookKey(key, scope))
    await clearDeletions(scope)
  })
}

export function notebookStorage(scope: string, current: () => boolean, multi = false) {
  const diskKey = (key: string) => multi ? scopedNotebookKey(key, scope) : Promise.resolve(key)
  const committed = new Map<string, string>()
  let savedRevision = cleanupRevision
  const parsePage = (value: unknown) => NotebookPageResponse.parse(value)
  const parseQueue = (value: unknown) => pendingSchema.parse(value)
  const parseReceipts = (value: unknown) => NotebookEntry.array().parse(value)

  async function finishDeletions() {
    const key = deletionKey(scope)
    const saved = await read(key, scope, value => NotebookDeletion.array().parse(value))
    const pending = pendingDeletions.get(scope)
    if (!saved?.length && !pending?.length) return
    const records = [...(saved ?? []), ...(pending ?? [])]
    const mayWrite = () => true
    if (pending) {
      await write(key, scope, JSON.stringify(records), mayWrite)
      pendingDeletions.delete(scope)
    }
    const { keep, clients, clearsPenReason } = notebookDeletionEffects(records)
    async function scrub<T>(kind: string, parse: (value: unknown) => T, prune: (value: T) => T) {
      // The active computer may have changed. Inspect the pointer without clearing another computer's data.
      const key = await diskKey(kind)
      const value = await read(key, scope, parse, true)
      if (value === undefined) return
      const updated = JSON.stringify(prune(value))
      if (updated !== JSON.stringify(value)) await write(key, scope, updated, mayWrite)
      // A prior attempt may have moved the pointer before clearing its old bank.
      const pointer = await readPointer(key)
      if (pointer?.scope === scope) await clearBank(key, 1 - pointer.bank)
    }
    cleanupRevision++
    await scrub(keys.page, parsePage, page => ({
      ...page, pen: clearsPenReason ? { ...page.pen, reason: '' } : page.pen, entries: page.entries.filter(keep),
    }))
    await scrub(keys.receipts, parseReceipts, receipts => receipts.filter(keep))
    await scrub(keys.queue, parseQueue, queue => queue.filter(row => !clients.has(row.clientId)))
    // Remove the journal pointer first so an interruption clearing its chunks is safe.
    await SecureStore.deleteItemAsync(key, options)
    await Promise.all([clearBank(key, 0), clearBank(key, 1)]).catch(() => {})
  }

  const withCleanup = <T>(run: () => Promise<T>) => serial(async () => {
    await finishDeletions()
    return run()
  })
  const save = async (key: string, value: unknown) => {
    if (savedRevision !== cleanupRevision) {
      committed.clear()
      savedRevision = cleanupRevision
    }
    const json = JSON.stringify(value)
    if (!current() || committed.get(key) === json) return
    await write(await diskKey(key), scope, json, current)
    if (current()) committed.set(key, json)
  }
  const readReceipts = async () => (await read(await diskKey(keys.receipts), scope, parseReceipts)) ?? []
  return {
    loadPage: () => withCleanup(async () => current() ? read(await diskKey(keys.page), scope, parsePage) : undefined),
    loadQueue: () => withCleanup(async () => current() ? read(await diskKey(keys.queue), scope, parseQueue) : undefined),
    loadReceipts: () => withCleanup(async () => current() ? readReceipts() : []),
    saveReceipt: (entry: NotebookEntryT) => withCleanup(async () => {
      if (!current()) return
      const receipts = await readReceipts()
      await save(keys.receipts, [...receipts.filter(row => row.id !== entry.id), entry])
    }),
    savePage: (page: NotebookPageResponseT, authoritative = false) => withCleanup(async () => {
      await save(keys.page, page)
      if (!current()) return
      const receipts = await readReceipts()
      const ids = new Set(page.entries.map(entry => entry.id))
      const remaining = receipts.filter(row => row.day !== page.day || (!authoritative && !ids.has(row.id)))
      if (remaining.length !== receipts.length) await save(keys.receipts, remaining)
    }),
    forgetEntries: (removed: readonly NotebookDeletionT[]) => serial(async () => {
      if (removed.length) pendingDeletions.set(scope, [...(pendingDeletions.get(scope) ?? []), ...removed])
      await finishDeletions()
    }),
    saveQueue: (queue: unknown) => withCleanup(() => save(keys.queue, queue)),
  }
}
