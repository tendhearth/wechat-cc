import { useEffect } from 'react'
import { AppState, Platform } from 'react-native'
import { usePathname } from 'expo-router'
import * as Notifications from 'expo-notifications'
import type { CliSessionRowT } from '../backend/types'
import { useBackendCtx } from '../state/BackendProvider'
import { useQuery } from '../state/hooks'
import { useSession } from '../state/session'
import { answeredNotifications, seenNotifications, threadsFor } from './clear-seen'

/**
 * 换页、回到 app、离开 app、会话列表变了时各撤一次(离开那次管「正看着的时候又来了一条」)。
 * 只在 iOS:安卓的通知不带线程标识。会话列表用大家共用的那份缓存,重新连上电脑时它自己会重拉。
 */
export function useClearSeen() {
  const pathname = usePathname()
  const { pairing } = useSession()
  const { backend } = useBackendCtx()
  const sessions = useQuery<CliSessionRowT[]>('cli:sessions', () => backend.cliSessions(), { enabled: Platform.OS === 'ios' }).data
  const daemonId = pairing?.daemonId, deviceId = pairing?.deviceId
  useEffect(() => {
    if (Platform.OS !== 'ios') return
    const on = daemonId && deviceId ? { daemonId, deviceId } : null
    const threads = threadsFor(pathname, on)
    const clear = async () => {
      try {
        const shown = await Notifications.getPresentedNotificationsAsync()
        const ids = new Set([...seenNotifications(shown, threads), ...answeredNotifications(shown, sessions ?? [], on)])
        await Promise.all([...ids].map(id => Notifications.dismissNotificationAsync(id)))
      } catch { /* 撤不掉只是多留一条,下次再撤。 */ }
    }
    if (AppState.currentState === 'active') void clear()
    const sub = AppState.addEventListener('change', state => { if (state !== 'background') void clear() })
    return () => sub.remove()
  }, [pathname, daemonId, deviceId, sessions])
}
