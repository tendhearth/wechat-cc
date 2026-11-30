import { describe, expect, it } from 'vitest'
import { makeCredentialStore, PAIRING_KEY } from './credentials'
import { makeComputerPairings, PAIRING_INDEX, MAX_COMPUTERS } from './computer-pairings'
import { testPairing } from './computer-pairings.test-support'
import { memSecureStore } from '../push/mem-secure-store'

const A = testPairing('a')
const B = testPairing('b')
const indexKey = 'app/' + PAIRING_INDEX

describe('computer pairing index', () => {
  it('migrates the original credentials only after the index is read back, and retries a torn write', async () => {
    const { ss, m } = memSecureStore()
    await makeCredentialStore(ss).save(A)
    const storage = { ...ss, setItemAsync: async (key: string, raw: string) => {
      if (key !== PAIRING_INDEX) await ss.setItemAsync(key, raw)
    } }
    await expect(makeComputerPairings(storage).load()).rejects.toThrow('pairing_verify_failed')
    expect(m.has('app/' + PAIRING_KEY)).toBe(true)
    const store = makeComputerPairings(ss)
    expect(await store.load()).toEqual({ active: A, computers: [A] })
    expect(m.has('app/' + PAIRING_KEY)).toBe(false)
    expect(m.get(indexKey)).not.toContain(A.deviceToken)
    expect([...m.keys()].filter(key => key.includes('.credential.'))).toHaveLength(1)
  })

  it('retries legacy cleanup after an index commit without rereading v1', async () => {
    const { ss, m } = memSecureStore()
    await makeCredentialStore(ss).save(A)
    ss.deleteItemAsync.mockRejectedValueOnce(new Error('interrupt'))
    expect((await makeComputerPairings(ss).load()).active).toEqual(A)
    expect(m.has('app/' + PAIRING_KEY)).toBe(true)
    ss.getItemAsync.mockClear()
    expect((await makeComputerPairings(ss).load()).active).toEqual(A)
    expect(ss.getItemAsync.mock.calls.map(([key]) => key)).not.toContain(PAIRING_KEY)
    expect(m.has('app/' + PAIRING_KEY)).toBe(false)
  })

  it('never imports a v1 record after an empty index was initialized', async () => {
    const { ss } = memSecureStore()
    const store = makeComputerPairings(ss)
    expect(await store.load()).toEqual({ active: null, computers: [] })
    await makeCredentialStore(ss).save(A)
    ss.getItemAsync.mockClear()
    expect(await makeComputerPairings(ss).load()).toEqual({ active: null, computers: [] })
    expect(ss.getItemAsync.mock.calls.map(([key]) => key)).not.toContain(PAIRING_KEY)
  })

  it('serializes appends, persists selection and compares revocation by original token and computer', async () => {
    const { ss, m } = memSecureStore()
    const store = makeComputerPairings(ss)
    await Promise.all([store.save(A), store.save(B)])
    expect((await store.select(A.daemonId))?.active).toEqual(A)
    expect((await makeComputerPairings(ss).load()).active).toEqual(A)
    const newer = testPairing('a', 'c')
    await store.save(newer)
    expect(await store.remove(A)).toBeNull()
    expect(await store.remove({ ...B, daemonId: A.daemonId })).toBeNull()
    expect(await store.remove(B)).toEqual({ active: newer, computers: [newer] })
    expect([...m.keys()].filter(key => key.includes('.credential.'))).toHaveLength(1)
  })

  it('isolates a bad credential and an invalid relay URL without deleting another computer', async () => {
    const { ss, m } = memSecureStore()
    const store = makeComputerPairings(ss)
    const c = testPairing('c')
    await store.save(A); await store.save(B); await store.save(c)
    const index = JSON.parse(m.get(indexKey)!)
    m.set('app/tendhearth.pairing.v2.credential.' + index.computers[0].credentialRef, '{invalid')
    index.computers[2].relayUrl = 'wss://elsewhere.test'
    m.set(indexKey, JSON.stringify(index))
    expect(await store.load()).toEqual({ active: B, computers: [B] })
  })

  it('requires removal before adding an eleventh computer and permits same-computer replacement', async () => {
    const { ss } = memSecureStore()
    const store = makeComputerPairings(ss)
    for (const letter of 'abcdefghij') await store.save(testPairing(letter, 'a'))
    await expect(store.save(testPairing('k', 'b'))).rejects.toThrow('computer_limit')
    expect((await store.load()).computers).toHaveLength(MAX_COMPUTERS)
    expect((await store.save(testPairing('a', 'c'))).computers).toHaveLength(MAX_COMPUTERS)
  })

  it('restores the e2e stash without dropping computers added after the stash', async () => {
    const { ss } = memSecureStore()
    const store = makeComputerPairings(ss)
    await store.save(A); await store.save(B)
    expect(await store.stash()).toBe('stashed')
    expect(await store.status()).toBe('stash-only')
    const c = testPairing('c')
    await store.save(c)
    expect(await store.restore()).toBe('restored')
    expect(await store.load()).toEqual({ active: B, computers: [A, B, c] })
  })
})

it('recognizes a committed index after a transient readback error and returns the verified replacement', async () => {
  const { ss, m } = memSecureStore()
  let failReadback = false
  const store = makeComputerPairings({
    ...ss,
    async setItemAsync(key, value) {
      await ss.setItemAsync(key, value)
      if (key === PAIRING_INDEX && failReadback) {
        failReadback = false
        ss.getItemAsync.mockRejectedValueOnce(new Error('read failed after commit'))
      }
    },
  })
  await store.save(A)
  failReadback = true
  const replacement = testPairing('a', 'b')
  expect(await store.save(replacement)).toEqual({ active: replacement, computers: [replacement] })
  expect([...m.keys()].filter(key => key.includes('.credential.'))).toHaveLength(1)
})

it('reuses corrupt slots at capacity while a transient credential read blocks changes', async () => {
  const { ss, m } = memSecureStore()
  const store = makeComputerPairings(ss)
  for (const letter of 'abcdefghij') await store.save(testPairing(letter, 'a'))
  const ref = JSON.parse(m.get(indexKey)!).computers[0].credentialRef
  const item = 'app/tendhearth.pairing.v2.credential.' + ref
  const read = ss.getItemAsync.getMockImplementation()!
  ss.getItemAsync.mockImplementation((key, opts) => 'app/' + key === item ? Promise.reject(new Error('temporary')) : read(key, opts))
  await expect(store.save(testPairing('k', 'b'))).rejects.toThrow('temporary')
  ss.getItemAsync.mockImplementation(read)
  expect((await store.load()).computers).toHaveLength(MAX_COMPUTERS)
  m.set(item, '{broken')
  expect((await store.save(testPairing('k', 'b'))).computers).toHaveLength(MAX_COMPUTERS)
  expect(m.has(item)).toBe(false)
})
