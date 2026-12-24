import Constants from 'expo-constants'
import * as SecureStore from 'expo-secure-store'
import { useSyncExternalStore } from 'react'
import { E2E_BUILD } from '../e2e-build'
import { rnConnect, rnSocket } from '../net/rn-connect'
import { authenticateJoinedDevice } from './join-auth'
import { PhoneJoinClient } from './join-client'
import { makeJoinStorage } from './join-storage'
import { accountRelayHost, makeAccountClient, resolveAccountOrigin } from './client'
import { AccountSession } from './session'

export const ACCOUNT_TEST_BUILD = E2E_BUILD || (typeof __DEV__ !== 'undefined' && __DEV__)
const extra = Constants.expoConfig?.extra
export const ACCOUNT_ENABLED = extra?.accountEnabled === true
export const ACCOUNT_SURFACE_ENABLED = ACCOUNT_ENABLED || ACCOUNT_TEST_BUILD

export type AccountSurface = {
  session: AccountSession | null
  join?: PhoneJoinClient
  openBrowser?: (url: string) => Promise<unknown>
  deleteEnabled?: boolean
  approveDeletionInFixture?: () => void
}
let surface: AccountSurface | undefined
const listeners = new Set<() => void>()
const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

function getSurface(): AccountSurface {
  if (surface) return surface
  if (!ACCOUNT_SURFACE_ENABLED) return surface = { session: null }
  try {
    const origin = resolveAccountOrigin(extra?.accountOrigin, ACCOUNT_TEST_BUILD)
    const api = makeAccountClient(origin, async (url, init) => (await import('expo/fetch')).fetch(url, init))
    // The default app-private access group is separate from the notification extension's shared group.
    const options = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY }
    const session = new AccountSession(api, SecureStore, options)
    const relayHost = accountRelayHost(origin)
    const join = ACCOUNT_ENABLED && relayHost ? new PhoneJoinClient({
      relayOrigin: 'wss://' + relayHost, open: rnSocket, storage: makeJoinStorage(SecureStore, options),
      authenticate: (record, signal) => authenticateJoinedDevice(record, rnConnect, signal),
    }) : undefined
    if (join) {
      let restored: AbortSignal | undefined
      session.subscribe(() => {
        const account = session.joinScope()
        if (account && restored !== account.signal) {
          restored = account.signal
          void join.recover(account)
        }
        if (session.getSnapshot().phase === 'signedOut') void join.clearAttempt()
      })
    }
    surface = { session, join, deleteEnabled: ACCOUNT_ENABLED }
  } catch {
    surface = { session: null }
  }
  return surface
}

const inactive: AccountSurface = { session: null }
export function useAccountSurface(open = true) {
  return useSyncExternalStore(subscribe, open ? getSurface : () => inactive)
}

export function installAccountFixture(fixture: AccountSurface) {
  if (!ACCOUNT_TEST_BUILD) return false
  surface?.session?.dispose()
  surface = fixture
  for (const listener of listeners) listener()
  return true
}
