import { RELAY_ID_RE } from '@wechat-cc/protocol'
import z from 'zod'
import { E2E_STASH_KEY, makeCredentialStore, PAIRING_KEY, parsePairing, type SecureStoreLike } from './credentials'
import type { PairingRecord } from './pairing'
import { uuid } from './uuid'

export const PAIRING_INDEX = 'tendhearth.pairing.v2.index'
export const MAX_COMPUTERS = 10
const STASH = 'tendhearth.pairing.v2.e2e-stash'
const PENDING = 'tendhearth.pairing.v2.pending'
const credentialKey = (ref: string) => 'tendhearth.pairing.v2.credential.' + ref
const Ref = z.string().regex(/^[a-f0-9-]{36}$/)
const Pending = z.object({ refs: z.array(Ref).max(MAX_COMPUTERS + 1), mirror: Ref.optional() })
const Credential = z.object({
  computerId: z.string().regex(RELAY_ID_RE),
  deviceId: z.string().regex(/^[0-9a-f]{8}$/),
  deviceToken: z.string().regex(/^d[0-9a-f]{48}$/),
})
const Row = z.object({
  computerId: Credential.shape.computerId,
  relayHost: z.string().regex(/^[a-z0-9.-]+(?::\d{1,5})?$/),
  relayUrl: z.string(),
  label: z.string().max(128).optional(),
  pairedAt: z.number(),
  credentialRef: Ref,
}).refine(r => r.relayUrl === `wss://${r.relayHost}/v2/phone?id=${r.computerId}`)
const Envelope = z.object({ v: z.literal(2), activeComputerId: z.string().nullable(), computers: z.array(z.unknown()).max(MAX_COMPUTERS), retired: z.array(Ref).optional() })
type Entry = z.infer<typeof Row>
type Index = { v: 2; activeComputerId: string | null; computers: Entry[]; retired?: string[] }
const empty: Index = { v: 2, activeComputerId: null, computers: [] }

export class PairingCommitUncertain extends Error {
  constructor() { super('pairing_commit_uncertain') }
}

export type ComputerPairing = PairingRecord & { label?: string }
export type PairingSnapshot = { active: ComputerPairing | null; computers: ComputerPairing[] }
export const sameCredential = (a: PairingRecord, b: PairingRecord) => a.daemonId === b.daemonId && a.deviceToken === b.deviceToken

export function makeComputerPairings(ss: SecureStoreLike, opts: Record<string, unknown> = {}) {
  const legacy = makeCredentialStore(ss, opts)
  let tail: Promise<unknown> = Promise.resolve()
  const serial = <T,>(fn: () => Promise<T>): Promise<T> => {
    const next = tail.then(fn)
    tail = next.catch(() => {})
    return next
  }
  const get = (key: string) => ss.getItemAsync(key, opts)
  const del = (key: string) => ss.deleteItemAsync(key, opts)
  const write = async (key: string, value: unknown) => {
    const raw = JSON.stringify(value)
    const written = await ss.setItemAsync(key, raw, opts).then(() => true, () => false)
    let readback: string | null
    try { readback = await get(key).catch(() => get(key)) } catch (error) {
      if (key === PAIRING_INDEX) throw new PairingCommitUncertain()
      throw error
    }
    if (readback !== raw) throw new Error(written ? 'pairing_verify_failed' : 'pairing_write_failed')
  }
  const json = (raw: string) => { try { return JSON.parse(raw) as unknown } catch { return null } }
  async function readIndex(key = PAIRING_INDEX): Promise<Index | null> {
    const raw = await get(key)
    if (raw === null) return null
    const index = Envelope.parse(json(raw))
    const unique = new Map<string, Entry>()
    for (const item of index.computers) {
      const row = Row.safeParse(item)
      if (row.success && !unique.has(row.data.computerId)) unique.set(row.data.computerId, row.data)
    }
    return { ...index, computers: [...unique.values()] }
  }
  async function readPairings(index: Index) {
    const pairs = await Promise.all(index.computers.map(async row => {
      const raw = await get(credentialKey(row.credentialRef))
      const cred = Credential.safeParse(raw === null ? null : json(raw))
      if (!cred.success || cred.data.computerId !== row.computerId) return null
      const { computerId, relayHost, relayUrl, pairedAt, label } = row
      const { deviceId, deviceToken } = cred.data
      const pairing: ComputerPairing = { v: 1, daemonId: computerId, relayHost, relayUrl, pairedAt, deviceId, deviceToken, ...(label ? { label } : {}) }
      return { row, pairing }
    }))
    return pairs.filter(p => p !== null)
  }
  function snapshot(index: Index, pairs: Awaited<ReturnType<typeof readPairings>>): PairingSnapshot {
    const computers = pairs.map(p => p.pairing)
    return { active: computers.find(p => p.daemonId === index.activeComputerId) ?? computers[0] ?? null, computers }
  }
  async function readCredential(ref: string) {
    const raw = await get(credentialKey(ref))
    const parsed = Credential.safeParse(raw === null ? null : json(raw))
    return parsed.success ? parsed.data : null
  }
  async function recover(index: Index) {
    const raw = await get(PENDING)
    if (raw === null) return
    const { refs, mirror } = Pending.parse(json(raw))
    const archived = await readIndex(STASH)
    const retained = new Set([
      ...index.computers.map(row => row.credentialRef), ...(index.retired ?? []),
      ...(archived?.computers.map(row => row.credentialRef) ?? []),
    ])
    if (mirror && index.retired?.includes(mirror)) {
      const captured = await readCredential(mirror)
      const old = await legacy.load()
      if (captured && old?.daemonId === captured.computerId && old.deviceToken === captured.deviceToken) {
        const replacement = index.computers.find(row => row.computerId === old.daemonId)
        const [next] = replacement ? await readPairings({ ...index, computers: [replacement] }) : []
        if (next) await write(PAIRING_KEY, next.pairing)
        else {
          await legacy.clear()
          if (await get(PAIRING_KEY) !== null) throw new Error('pairing_verify_failed')
        }
      }
    }
    for (const ref of refs) if (!retained.has(ref)) await del(credentialKey(ref))
    await del(PENDING)
  }
  async function add(index: Index, pairing: ComputerPairing, key = PAIRING_INDEX, isCurrent = () => true) {
    const before = await readPairings(index)
    const validRefs = new Set(before.map(p => p.row.credentialRef))
    const previous = index.computers.find(r => r.computerId === pairing.daemonId)
    const others = before.filter(p => p.row.computerId !== pairing.daemonId)
    if (others.length >= MAX_COMPUTERS) throw new Error('computer_limit')
    const credentialRef = uuid()
    const computerId = pairing.daemonId
    const row = Row.parse({ ...pairing, computerId, credentialRef, label: pairing.label ?? previous?.label })
    const credential = Credential.parse({ ...pairing, computerId })
    const replaced = before.find(p => p.row === previous && !sameCredential(p.pairing, pairing))
    const retired = [...(index.retired ?? []), ...(replaced ? [replaced.row.credentialRef] : []) ]
    // Record references before writing the credential so interrupted writes can reclaim both generations.
    const discarded = index.computers.filter(r => r === previous || !validRefs.has(r.credentialRef)).map(r => r.credentialRef)
    await write(PENDING, { refs: [credentialRef, ...new Set(discarded)], mirror: replaced?.row.credentialRef })
    await write(credentialKey(credentialRef), credential)
    const next: Index = { v: 2, activeComputerId: computerId, computers: [...others.map(p => p.row), row],
      ...(retired.length ? { retired } : {}) }
    if (!isCurrent()) { await recover(index); throw new Error('pairing_changed') }
    await write(key, next)
    if (!isCurrent()) {
      try { await write(key, index) } catch { throw new PairingCommitUncertain() }
      await recover(index)
      throw new Error('pairing_changed')
    }
    await recover(key === STASH ? index : next).catch(() => {})
    return { next, pairs: [...others, { row, pairing: { ...pairing, ...(row.label ? { label: row.label } : {}) } }] }
  }
  async function initialize(readOnly = false) {
    const index = await readIndex()
    if (readOnly && index) await recover(index).catch(() => {})
    else await recover(index ?? empty)
    if (index) return index
    const old = await legacy.load()
    const rawStash = await get(E2E_STASH_KEY)
    const oldStash = rawStash === null ? null : parsePairing(rawStash)
    if (oldStash && !await readIndex(STASH)) await add(empty, oldStash, STASH)
    if (old && (!oldStash || !sameCredential(old, oldStash))) return (await add(empty, old)).next
    await write(PAIRING_INDEX, empty)
    return empty
  }
  // Keep original credentials until both push deletions succeed. A separate queue avoids
  // holding the catalog lock while the shared key store is reading the catalog.
  let cleanupTail = Promise.resolve()
  type PushCredential = Pick<PairingRecord, 'daemonId' | 'deviceId' | 'deviceToken'>
  return {
    recoverLegacyMirror: () => serial(async () => {
      if (await get(PENDING) === null) return
      const index = await readIndex()
      if (index) await recover(index)
    }),
    drainPush(clean: (p: PushCredential) => Promise<void>) {
      const result = cleanupTail.then(async () => {
        const refs = await serial(async () => {
          const index = await readIndex()
          if (index) await recover(index)
          return index?.retired ?? []
        })
        for (const ref of refs) {
          const cred = await readCredential(ref)
          if (cred) await clean({ daemonId: cred.computerId, deviceId: cred.deviceId, deviceToken: cred.deviceToken })
          await serial(async () => {
            const index = await initialize()
            const retired = index.retired?.filter(item => item !== ref)
            await del(credentialKey(ref))
            await write(PAIRING_INDEX, { ...index, retired: retired?.length ? retired : undefined })
          })
        }
      })
      cleanupTail = result.catch(() => {})
      return result
    },
    hasCredential: (p: PairingRecord) => serial(async () => {
      const index = await readIndex()
      if (!index) return false
      return (await readPairings(index)).some(item => sameCredential(item.pairing, p))
    }),
    load: () => serial(async () => {
      const index = await initialize(true)
      return snapshot(index, await readPairings(index))
    }),
    save: (pairing: ComputerPairing, isCurrent?: () => boolean) => serial(async () => {
      const { next, pairs } = await add(await initialize(), pairing, PAIRING_INDEX, isCurrent)
      return snapshot(next, pairs)
    }),
    select: (id: string) => serial(async () => {
      const index = await initialize()
      const pairs = await readPairings(index)
      if (!pairs.some(p => p.row.computerId === id)) return null
      const next = { ...index, activeComputerId: id }
      if (index.activeComputerId !== id) await write(PAIRING_INDEX, next)
      return snapshot(next, pairs)
    }),
    remove: (captured: PairingRecord) => serial(async () => {
      const index = await initialize()
      const pairs = await readPairings(index)
      const match = pairs.find(p => sameCredential(p.pairing, captured))
      if (!match) return null
      const rest = pairs.filter(p => p !== match)
      const next = { ...index, computers: index.computers.filter(r => r !== match.row),
        retired: [...(index.retired ?? []), match.row.credentialRef],
        activeComputerId: index.activeComputerId === captured.daemonId ? rest[0]?.row.computerId ?? null : index.activeComputerId }
      await write(PENDING, { refs: [match.row.credentialRef], mirror: match.row.credentialRef })
      await write(PAIRING_INDEX, next)
      await recover(next).catch(() => {})
      return snapshot(next, rest)
    }),
    stash: () => serial(async () => {
      const index = await initialize()
      const archived = await readIndex(STASH)
      if (archived) {
        if (JSON.stringify(archived.computers) === JSON.stringify(index.computers)) await write(PAIRING_INDEX, { ...empty, retired: index.retired })
        return 'already_stashed' as const
      }
      if (!index.computers.length) return 'nothing' as const
      await write(STASH, { ...index, retired: undefined })
      await write(PAIRING_INDEX, { ...empty, retired: index.retired })
      return 'stashed' as const
    }),
    restore: () => serial(async () => {
      const index = await initialize()
      const stash = await readIndex(STASH)
      if (!stash) return 'nothing' as const
      const ids = new Set(stash.computers.map(r => r.computerId))
      const computers = [...stash.computers, ...index.computers.filter(r => !ids.has(r.computerId))]
      if (computers.length > MAX_COMPUTERS) throw new Error('computer_limit')
      const next = { ...stash, computers, retired: index.retired }
      await write(PENDING, { refs: index.computers.filter(r => !computers.some(kept => kept.credentialRef === r.credentialRef)).map(r => r.credentialRef) })
      await write(PAIRING_INDEX, next)
      const oldStash = await get(E2E_STASH_KEY)
      const legacyStash = oldStash === null ? null : parsePairing(oldStash)
      if (legacyStash) {
        await legacy.save(legacyStash)
        const restored = await legacy.load()
        if (!restored || !sameCredential(restored, legacyStash)) throw new Error('stash_verify_failed')
        await del(E2E_STASH_KEY)
      }
      await del(STASH)
      await recover(next).catch(() => {})
      return 'restored' as const
    }),
    status: () => serial(async () => {
      const index = await initialize()
      const stashed = await readIndex(STASH)
      const paired = index.computers.length > 0
      return stashed ? (paired ? 'stash-and-pairing' : 'stash-only') : (paired ? 'pairing-only' : 'empty')
    }),
  }
}

export type ComputerPairings = ReturnType<typeof makeComputerPairings>
