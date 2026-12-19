// @vitest-environment happy-dom
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { act, createElement, type ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { makeDemoBackend } from '../backend/demo'
import { notebookStorage } from '../net/notebook-storage'
import { NotebookCache } from './notebook'
import { withProviders } from './providers.test-support'
import { makeCredentialStore, PAIRING_KEY, type SecureStoreLike } from '../net/credentials'
import { revokePairing, type PairingRecord } from '../net/pairing'
import type { ProtocolClient } from '@wechat-cc/protocol'
import { pairAndSave } from './wiring'
import { makeComputerPairings, PAIRING_INDEX } from '../net/computer-pairings'
import { testPairing } from '../net/computer-pairings.test-support'
import { getDraft, pairingGen, putReceipt, setDraft, listReceipts } from './drafts'
import { INPUT_JOURNAL_KEY, makeComputerInputJournal, makeInputJournal } from './input-journal'
import { matterInputState } from './matter-inputs'
import { SessionProvider, useSession } from './session'
// 系统语言是设备边界;session.tsx 用的是真 LangOverrideCtx。
const notebookDisk = vi.hoisted(() => new Map<string, string>())
vi.mock('expo-secure-store', () => ({
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 'device-only',
  getItemAsync: async (key: string) => notebookDisk.get(key) ?? null,
  setItemAsync: async (key: string, value: string) => { notebookDisk.set(key, value) },
  deleteItemAsync: async (key: string) => { notebookDisk.delete(key) },
}))
vi.mock('react-native', async () => (await import('../ui/native-motion.test-support')).nativeBoundary())
vi.mock('expo-constants', () => ({ default: {} }))
vi.mock('expo-localization', () => ({ getLocales: () => [] }))
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, __DEV__: false })
const createRoot = createRequire(import.meta.url)('react-dom/client').createRoot as (el: Element) => { render(node: ReactNode): void; unmount(): void }
const A: PairingRecord = { v: 1, daemonId: 'r' + 'a'.repeat(26), relayHost: 'relay.test', relayUrl: 'wss://relay.test/v2/phone?id=r'+'a'.repeat(26), deviceToken: 'd'+'1'.repeat(48), deviceId: 'aabb0011', pairedAt: 1 }
const B: PairingRecord = { ...A, deviceToken: 'd'+'2'.repeat(48), deviceId: 'aabb0022' }
const hash = async (s: string) => createHash('sha256').update(s).digest('hex')
const gate = () => { let resolve!: () => void; const promise = new Promise<void>(r => { resolve = r }); return { promise, resolve } }
function fixture() {
  const disk = new Map<string,string>([[PAIRING_KEY, JSON.stringify(A)]]), writes: string[] = [], deleted: string[] = []
  let failLoad = false, failSave = false
  let afterWrite: ((key: string, value: string) => Promise<void>) | undefined
  const ss: SecureStoreLike = {
    async getItemAsync(k) { if (k === PAIRING_KEY && failLoad) throw new Error('keychain_unavailable'); return disk.get(k) ?? null },
    async setItemAsync(k,v) { if (k === PAIRING_KEY && failSave) throw new Error('keychain_unavailable'); disk.set(k,v); writes.push(k); await afterWrite?.(k,v) },
    async deleteItemAsync(k) { disk.delete(k); deleted.push(k) },
  }
  return { disk, writes, deleted, ss, store: makeCredentialStore(ss), journal: () => makeInputJournal(ss, hash), failLoad: (v: boolean) => { failLoad = v }, failSave: (v: boolean) => { failSave = v }, afterWrite: (f?: typeof afterWrite) => { afterWrite = f } }
}
let session!: ReturnType<typeof useSession>
const roots: Array<ReturnType<typeof createRoot>> = []
const push = { clear: vi.fn(async () => {}) }
async function mount(f: ReturnType<typeof fixture>, multi?: ReturnType<typeof makeComputerPairings>, notebook = false) {
  const el = document.createElement('div'); document.body.appendChild(el)
  const root = createRoot(el); roots.push(root)
  const demo = makeDemoBackend({ lang: 'en' })
  const live = { ...demo, mode: 'live' as const }
  const Probe = () => {
    session = useSession()
    if (session.ready && notebook) return withProviders(createElement(NotebookCache), {
      backend: session.pairing ? live : demo, inputScope: session.inputScope,
    })
    return createElement('span', null, `${session.ready}:${session.loadError}`)
  }
  await act(async () => { root.render(createElement(SessionProvider, { store: f.store, push, multi, inputs: multi ? makeComputerInputJournal(f.ss, hash, {}) : f.journal(), children: createElement(Probe) })); await new Promise(r => setTimeout(r,0)) })
  await act(async () => { await new Promise(r => setTimeout(r,0)) })
  return root
}
afterEach(async () => { await act(() => { for (const root of roots.splice(0)) root.unmount() }); matterInputState.configure(undefined); await matterInputState.clear(); document.body.innerHTML = ''; push.clear.mockClear(); notebookDisk.clear() })
async function coldClose(root: ReturnType<typeof createRoot>) {
  await act(() => root.unmount())
  roots.splice(roots.indexOf(root), 1)
  matterInputState.configure(undefined)
  await matterInputState.activate(null)
}
async function seed(f: ReturnType<typeof fixture>) {
  matterInputState.configure(f.journal()); await matterInputState.activate(A)
  const row = await matterInputState.prepare('task', '\r\n**保留原文**\r\n', 'first-run', undefined, true); await matterInputState.update(row, { status: 'uncertain' })
  matterInputState.configure(undefined); await matterInputState.activate(null)
  return row
}

describe('real Session + credential store + durable journal transitions', () => {
  it('temporary credential read failure does NOT mean unpaired and cannot erase saved originals; retry restores them', async () => {
    const f = fixture(), row = await seed(f), pointer = f.disk.get(INPUT_JOURNAL_KEY)
    f.failLoad(true); await mount(f)
    expect(session.ready).toBe(false); expect(session.loadError).toBe(true); expect(f.disk.get(INPUT_JOURNAL_KEY)).toBe(pointer)
    expect(f.deleted).not.toContain(PAIRING_KEY)
    await expect(matterInputState.prepare('task','must not send','run',undefined,true)).rejects.toThrow()
    f.failLoad(false); await act(async () => { session.retryLoad(); await new Promise(r => setTimeout(r,0)) }); await act(async () => { await new Promise(r => setTimeout(r,0)) })
    expect(session.ready).toBe(true); expect(session.pairing).toEqual(A); expect(matterInputState.all()[0]).toMatchObject({ requestId: row.requestId, rawText: row.rawText, status: 'uncertain' })
  })
  it('「电脑不认这台手机」(明文 auth_failed,没法验真)不删配对和没发出去的原文;冷启动后照样在,再连一次', async () => {
    const f = fixture(), row = await seed(f), root = await mount(f)
    await act(() => session.dropStoredPairing(session.pairing, session.pairingEpoch))
    expect(f.deleted).not.toContain(PAIRING_KEY); expect(push.clear).not.toHaveBeenCalled()
    await act(async () => { await new Promise(r => setTimeout(r, 0)) })
    expect(f.deleted).not.toContain(PAIRING_KEY)
    await coldClose(root); await mount(f)
    expect(session.pairing).toEqual(A); expect(matterInputState.all()[0]).toMatchObject({ requestId: row.requestId, rawText: row.rawText })
  })
  it('几台电脑时:一台说不认,也不从列表里删它', async () => {
    const f = fixture(), multi = makeComputerPairings(f.ss), other = testPairing('c')
    await multi.save(other); await multi.select(A.daemonId); await mount(f, multi)
    await act(async () => { session.dropStoredPairing(session.pairing, session.pairingEpoch); await new Promise(r => setTimeout(r, 0)) })
    expect((await multi.load()).computers.map(c => c.daemonId).sort()).toEqual([A.daemonId, other.daemonId].sort())
  })
  it('old A revocation after B credential bytes were written cannot delete B; B survives a cold reopen', async () => {
    const f = fixture(); await seed(f); const root = await mount(f)
    const capturedA = session.pairing, epochA = session.pairingEpoch, reached = gate(), release = gate()
    f.afterWrite(async(k,v) => { if (k === PAIRING_KEY && JSON.parse(v).deviceId === B.deviceId) { reached.resolve(); await release.promise } })
    let paired!: Promise<void>
    await act(async () => { paired = session.setPaired(B); await reached.promise })
    await act(() => session.dropStoredPairing(capturedA, epochA))
    expect(JSON.parse(f.disk.get(PAIRING_KEY)!)).toEqual(B); expect(f.deleted).not.toContain(PAIRING_KEY)
    await act(async () => { release.resolve(); await paired })
    expect(session.pairing).toEqual(B); expect(session.inputScope).toMatch(/^[a-f0-9]{64}$/)
    const saved = await act(async () => matterInputState.prepare('B-task', 'B original', 'B-run', undefined, true))
    await act(async () => matterInputState.update(saved, { status: 'uncertain' }))
    await act(() => root.unmount()); roots.splice(roots.indexOf(root),1)
    matterInputState.configure(undefined); await matterInputState.activate(null)
    f.afterWrite(undefined); await mount(f)
    expect(session.pairing).toEqual(B); expect(matterInputState.all()[0]?.rawText).toBe('B original')
  })
  it('old revoke during B tombstone write cannot cancel its journal activation or produce live scope-null send', async () => {
    const f = fixture(); await mount(f)
    const capturedA = session.pairing, epochA = session.pairingEpoch, reached = gate(), release = gate()
    f.afterWrite(async(k,v) => { if (k === INPUT_JOURNAL_KEY && JSON.parse(v).state === 'empty') { reached.resolve(); await release.promise } })
    let paired!: Promise<void>; await act(async () => { paired = session.setPaired(B); await reached.promise })
    const gen = matterInputState.generation(); await act(() => session.dropStoredPairing(capturedA, epochA)); expect(matterInputState.generation()).toBe(gen)
    await act(async () => { release.resolve(); await paired })
    const before = f.writes.length; await act(async () => matterInputState.prepare('B-task','B saved','run',undefined,true))
    expect(f.writes.length).toBeGreaterThan(before); expect(matterInputState.recovery().scope).toBe(session.inputScope)
  })
  it('explicit unpair supersedes a pending save; cancelled setPaired cannot claim success or enable a zero-write POST', async () => {
    const f = fixture(); await mount(f); const reached = gate(), release = gate()
    f.afterWrite(async(k,v) => { if (k === PAIRING_KEY && JSON.parse(v).deviceId === B.deviceId) { reached.resolve(); await release.promise } })
    let error: unknown, paired!: Promise<void>, unpaired!: Promise<void>
    await act(async () => { paired = session.setPaired(B).catch(e => { error = e }); await reached.promise })
    await act(() => { unpaired = session.forgetPairing() })
    await act(async () => { release.resolve(); await paired; await unpaired })
    expect(error).toBeInstanceOf(Error); expect(session.pairing).toBeNull(); expect(f.disk.has(PAIRING_KEY)).toBe(false)
    await expect(matterInputState.prepare('B','must not POST','run',undefined,true)).rejects.toMatchObject({ code: 'input_scope' })
  })
  it('failed B save preserves A and its journal; callbacks bound to A rebuild with a fresh epoch', async () => {
    const f = fixture(), row = await seed(f); await mount(f); const epoch = session.pairingEpoch
    f.failSave(true); await act(async () => { await expect(session.setPaired(B)).rejects.toThrow() })
    expect(session.pairing).toEqual(A); expect(session.pairingTransition).toBe(false); expect(session.pairingEpoch).toBeGreaterThan(epoch)
    expect(matterInputState.all()[0]?.requestId).toBe(row.requestId); expect(JSON.parse(f.disk.get(PAIRING_KEY)!)).toEqual(A)
  })
})

describe('multi-computer session', () => {
  it('preserves pending input and notebook writes through migration, a legacy cold launch and re-upgrade', async () => {
    const f = fixture()
    const row = await seed(f)
    const legacy = await mount(f, undefined, true)
    const scope = session.inputScope!
    const line = { clientId: 'offline-note', body: 'Leave this queued', createdAt: 1 }
    await notebookStorage(scope, () => true).saveQueue([line])
    await coldClose(legacy)
    const upgraded = await mount(f, makeComputerPairings(f.ss), true)
    expect(session.pairing).toEqual(A)
    await coldClose(upgraded)
    const rolledBack = await mount(f, undefined, true)
    expect(session.pairing).toEqual(A)
    expect(matterInputState.all()[0]?.requestId).toBe(row.requestId)
    expect(await notebookStorage(scope, () => true).loadQueue()).toEqual([line])
    await coldClose(rolledBack)
    await mount(f, makeComputerPairings(f.ss), true)
    expect(session.pairing).toEqual(A)
    expect(matterInputState.all()[0]).toMatchObject({ requestId: row.requestId, rawText: row.rawText, status: 'uncertain' })
    expect(await notebookStorage(scope, () => true, true).loadQueue()).toEqual([line])
  })

  it('stops the old backend before committing selection and keeps same-id drafts and receipts in their own generations', async () => {
    const f = fixture()
    const multi = makeComputerPairings(f.ss)
    const other = testPairing('c')
    await multi.save(other); await multi.select(A.daemonId)
    await mount(f, multi)
    setDraft('same-task', 'A draft')
    await act(async () => { await matterInputState.prepare('same-task', 'A receipt', 'r', undefined, true) })
    const oldEpoch = session.pairingEpoch
    const oldDraftGeneration = pairingGen()
    const stop = vi.fn()
    session.bindStop(stop)
    const reached = gate(), release = gate()
    f.afterWrite(async (key, value) => {
      if (key === PAIRING_INDEX && JSON.parse(value).activeComputerId === other.daemonId) {
        expect(stop).toHaveBeenCalledTimes(1)
        expect(session.isCurrent(oldEpoch)).toBe(false)
        reached.resolve()
        await release.promise
      }
    })
    let switchToOther!: Promise<boolean>
    await act(async () => { switchToOther = session.selectComputer(other.daemonId); await reached.promise })
    putReceipt({ requestId: 'late-A', at: 0, localAt: 0, text: 'late-A' }, oldDraftGeneration)
    await act(async () => { release.resolve(); expect(await switchToOther).toBe(true) })
    f.afterWrite(undefined)
    expect(session.pairing?.daemonId).toBe(other.daemonId)
    expect(getDraft('same-task')).toBe('')
    expect(listReceipts()).toEqual([])
    expect(matterInputState.all()).toEqual([])
    setDraft('same-task', 'B draft')
    await act(async () => { await matterInputState.prepare('same-task', 'B receipt', 'r', undefined, true) })
    await act(async () => { expect(await session.selectComputer(A.daemonId)).toBe(true) })
    expect(getDraft('same-task')).toBe('A draft')
    expect(matterInputState.all().map(r => r.rawText)).toEqual(['A receipt'])
    await act(async () => { await session.forgetPairing(A) })
    expect(session.computers).toEqual([other])
    expect(getDraft('same-task')).toBe('B draft')
    expect(matterInputState.all().map(r => r.rawText)).toEqual(['B receipt'])
    expect(push.clear).not.toHaveBeenCalled()
  })
})

it('delayed scan after switching computers revokes only the new, uncommitted device', async () => {
  const f = fixture()
  const catalog = makeComputerPairings(f.ss)
  const other = testPairing('b')
  await catalog.save(other)
  await catalog.select(A.daemonId)
  await mount(f, catalog)
  const epoch = session.pairingEpoch
  const issued = gate()
  const request = vi.fn(async () => ({ status: 200, json: () => ({ ok: true }) })) as unknown as ProtocolClient['request']
  const close = vi.fn()
  const connect = vi.fn(() => ({ request, close } as unknown as ProtocolClient))
  const result = pairAndSave(async () => { await issued.promise; return C }, record => session.setPaired(record, epoch), {
    committed: record => session.hasStoredCredential(record),
    revoke: record => revokePairing(record, { connect }),
  })
  void result.catch(() => {})
  await act(async () => { expect(await session.selectComputer(other.daemonId)).toBe(true) })
  await act(async () => {
    issued.resolve()
    await expect(result).rejects.toThrow('pairing_changed')
  })
  expect(connect.mock.calls).toEqual([[C.relayUrl, C.deviceToken]])
  expect(request).toHaveBeenCalledWith(expect.objectContaining({ body: JSON.stringify({ op: 'unpair_self' }) }))
  expect(close).toHaveBeenCalledTimes(1)
  expect(session.pairing).toEqual(other)
  expect((await catalog.load()).computers).toEqual([A, other])
})

it.each([true, false])('reads the index before compensating when a scan commit is uncertain (persisted = %s)', async persisted => {
  const f = fixture()
  let candidateWrite = false, failedReads = 0
  const catalog = makeComputerPairings({
    ...f.ss,
    async getItemAsync(key) {
      if (key === PAIRING_INDEX && failedReads > 0) { failedReads--; throw new Error('readback') }
      return f.ss.getItemAsync(key)
    },
    async setItemAsync(key, raw) {
      if (key === PAIRING_INDEX && candidateWrite) {
        failedReads = 2
        if (!persisted) throw new Error('interrupted write')
      }
      await f.ss.setItemAsync(key, raw)
    },
  })
  await mount(f, catalog)
  candidateWrite = true
  const revoke = vi.fn(async () => {})
  const committed = vi.fn((record: PairingRecord) => catalog.hasCredential(record))
  await act(async () => {
    await expect(pairAndSave(async () => C, record => session.setPaired(record), { committed, revoke }))
      .rejects.toThrow('pairing_commit_uncertain')
  })
  expect(committed).toHaveBeenCalledWith(C)
  expect(await catalog.hasCredential(C)).toBe(persisted)
  if (persisted) expect(revoke).not.toHaveBeenCalled()
  else expect(revoke).toHaveBeenCalledExactlyOnceWith(C)
})

it('keeps a committed replacement offline when index readback is uncertain until a retry recovers it', async () => {
  const f = fixture()
  let unreadable = false
  const storage: SecureStoreLike = {
    ...f.ss,
    async getItemAsync(key) {
      if (unreadable && key === PAIRING_INDEX) throw new Error('readback')
      return f.ss.getItemAsync(key)
    },
  }
  const multi = makeComputerPairings(storage)
  await mount(f, multi)
  const initial = session.pairingEpoch
  f.afterWrite(async (key, raw) => {
    if (key === PAIRING_INDEX && JSON.parse(raw).activeComputerId === C.daemonId) unreadable = true
  })
  await act(async () => { await expect(session.setPaired(C)).rejects.toThrow('pairing_commit_uncertain') })
  expect(session.ready).toBe(false)
  expect(session.loadError).toBe(true)
  expect(session.isCurrent(initial)).toBe(false)
  unreadable = false
  await act(async () => { session.retryLoad(); await new Promise(r => setTimeout(r, 0)) })
  await act(async () => { await new Promise(r => setTimeout(r, 0)) })
  expect(session.ready).toBe(true)
  expect(session.pairing).toEqual(C)
})

const C = testPairing('c')

it('contains a damaged legacy input journal to its original migrated computer', async () => {
  const f = fixture()
  f.disk.set(INPUT_JOURNAL_KEY, '{bad-pointer')
  const multi = makeComputerPairings(f.ss)
  await multi.load()
  await multi.save(C)
  await multi.select(A.daemonId)
  await mount(f, multi)
  expect(matterInputState.recovery().phase).toBe('error')
  await act(async () => { expect(await session.selectComputer(C.daemonId)).toBe(true) })
  expect(matterInputState.recovery().phase).toBe('ready')
  await act(async () => { await matterInputState.prepare('same-task', 'B original', undefined, undefined, true) })
  await act(async () => { expect(await session.selectComputer(A.daemonId)).toBe(true) })
  expect(matterInputState.recovery().phase).toBe('error')
  await act(async () => { expect(await session.selectComputer(C.daemonId)).toBe(true) })
  expect(matterInputState.all()[0]?.rawText).toBe('B original')
})
