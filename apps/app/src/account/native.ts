import Constants from 'expo-constants'
import * as SecureStore from 'expo-secure-store'
import { useSyncExternalStore } from 'react'
import { E2E_BUILD } from '../e2e-build'
import { makeAccountClient, resolveAccountOrigin } from './client'
import { AccountSession } from './session'

export const ACCOUNT_TEST_BUILD = E2E_BUILD || (typeof __DEV__ !== 'undefined' && __DEV__)
const extra = Constants.expoConfig?.extra
export const ACCOUNT_ENABLED = extra?.accountEnabled === true
export const ACCOUNT_SURFACE_ENABLED = ACCOUNT_ENABLED || ACCOUNT_TEST_BUILD

type Surface = {
  session: AccountSession | null
  openBrowser?: (url: string) => Promise<unknown>
}
let surface: Surface | undefined
const listeners = new Set<() => void>()
const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

function getSurface(): Surface {
  if (surface) return surface
  try {
    const origin = resolveAccountOrigin(extra?.accountOrigin, ACCOUNT_TEST_BUILD)
    const api = makeAccountClient(origin, async (url, init) => (await import('expo/fetch')).fetch(url, init))
    // The default app-private access group is separate from the notification extension's shared group.
    surface = { session: new AccountSession(api, SecureStore, {
      keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
    }) }
  } catch {
    surface = { session: null }
  }
  return surface
}

export function useAccountSurface() {
  return useSyncExternalStore(subscribe, getSurface)
}

export function installAccountFixture(fixture: Surface) {
  if (!ACCOUNT_TEST_BUILD) return false
  surface?.session?.dispose()
  surface = fixture
  for (const listener of listeners) listener()
  return true
}
