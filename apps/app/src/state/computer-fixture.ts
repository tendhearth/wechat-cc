import { useSyncExternalStore } from 'react'
import { derivePushKey, sealPush, type PendingPhoneJoin } from '@wechat-cc/protocol'
import { makeDemoBackend } from '../backend/demo'
import { IDS } from '../backend/demo-data'
import type { Lang } from '../i18n'
import { ACCOUNT_ENABLED, ACCOUNT_TEST_BUILD } from '../account/native'
import { makeComputerPairings, type ComputerPairing } from '../net/computer-pairings'
import { makeCredentialStore, type SecureStoreLike } from '../net/credentials'
import type { PairingRecord } from '../net/pairing'
import { authenticateDelivery, authenticatedPushHref } from '../push/computer-target'
import { makeComputerInputJournal } from './input-journal'

const makeRecord = (letter: string, label: string): ComputerPairing => {
  const daemonId = 'r' + letter.repeat(26)
  return {
    v: 1, daemonId, label, relayHost: 'offline.example.test', relayUrl: `wss://offline.example.test/v2/phone?id=${daemonId}`,
    deviceId: letter.repeat(8), deviceToken: 'd' + letter.repeat(48), pairedAt: 1,
  }
}
const HOME = makeRecord('a', 'Home Mac')
const STUDIO = makeRecord('b', 'Studio Mac')
type Fixture = 'computers-two' | 'computers-legacy' | 'phone-join-approval'
type MemoryFixture = Awaited<ReturnType<typeof makeFixture>>
let fixture: MemoryFixture | null = null
const listeners = new Set<() => void>()
const subscribe = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn) } }
const current = () => fixture
export const useComputerFixture = () => useSyncExternalStore(subscribe, current)
export const computerFixtureName = (op: unknown): Fixture | undefined => op === 'computers-two' || op === 'computers-legacy' || op === 'phone-join-approval' ? op : undefined

async function makeFixture(name: Fixture) {
  const data = new Map<string, string>()
  const ss: SecureStoreLike = {
    getItemAsync: async key => data.get(key) ?? null,
    setItemAsync: async (key, value) => { data.set(key, value) },
    deleteItemAsync: async key => { data.delete(key) },
  }
  const legacy = makeCredentialStore(ss)
  const pairings = makeComputerPairings(ss)
  if (name === 'computers-legacy') await legacy.save(HOME)
  else {
    await pairings.save(HOME)
    await pairings.save(STUDIO)
    await pairings.select(HOME.daemonId)
  }
  return {
    name, legacy, pairings,
    inputs: makeComputerInputJournal(ss, async text => {
      const crypto = await import('expo-crypto')
      return crypto.digestStringAsync(crypto.CryptoDigestAlgorithm.SHA256, text)
    }, {}),
    backend(pairing: PairingRecord, lang: Lang) {
      const demo = makeDemoBackend({ lang })
      let items: PendingPhoneJoin[] = [{
        computerId: pairing.daemonId, requestId: 'A'.repeat(22), phoneName: 'New iPhone', code: 'PAB2CD',
        createdAt: Math.floor(Date.now() / 1000), expiresAt: Math.floor(Date.now() / 1000) + 600,
      }]
      const listeners = new Set<(data: { items: PendingPhoneJoin[] }) => void>()
      const joinFixture = name === 'phone-join-approval' ? {
        subscribe: <T,>(topic: Parameters<typeof demo.subscribe>[0], cb: (data: T) => void) => {
          if (topic !== 'phone-joins') return demo.subscribe(topic, cb)
          const emit = (data: { items: PendingPhoneJoin[] }) => cb(data as T)
          listeners.add(emit)
          emit({ items })
          return () => { listeners.delete(emit) }
        },
        resolvePhoneJoin: async ({ decision }: { decision: 'allow' | 'deny' }) => {
          items = []
          for (const emit of listeners) emit({ items })
          return decision === 'allow' ? 'approved' as const : 'denied' as const
        },
      } : {}
      return {
        ...demo, ...joinFixture, mode: 'live' as const,
        matter: async (id: string, locale: Lang) => {
          const d = await demo.matter(id, locale)
          return id === IDS.notes ? { ...d, matter: { ...d.matter, title: pairing.daemonId === HOME.daemonId ? 'Home Mac task' : 'Studio Mac task' } } : d
        },
        devices: async () => [{ id: pairing.deviceId, created_at: '', last_seen_at: '', current: true }],
      }
    },
  }
}

export async function installComputerFixture(name: Fixture) {
  if (!ACCOUNT_ENABLED || !ACCOUNT_TEST_BUILD) return
  if (fixture?.name === name) return
  fixture = await makeFixture(name)
  for (const fn of listeners) fn()
}

export function fixturePushHref(computer: 'home' | 'studio') {
  if (!fixture) return null
  const p = computer === 'home' ? HOME : STUDIO
  const receivedAt = Date.now()
  const proof = JSON.stringify(sealPush(derivePushKey(p.deviceToken), {
    kind: 'task_done', taskId: IDS.notes, title: '', body: '', ts: receivedAt,
  }))
  const target = authenticateDelivery([p], proof, receivedAt)?.target
  return target ? authenticatedPushHref(target) : null
}
