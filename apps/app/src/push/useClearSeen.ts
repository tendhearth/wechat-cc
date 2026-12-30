import { useEffect } from 'react'
import { AppState, Platform } from 'react-native'
import { usePathname } from 'expo-router'
import * as Notifications from 'expo-notifications'
import { useSession } from '../state/session'
import { seenNotifications, threadsFor } from './clear-seen'

/** 打开那一页、回到 app、离开 app 时各撤一次(离开那次管「正看着的时候又来了一条」)。只在 iOS:安卓的通知不带线程标识。 */
export function useClearSeen() {
  const pathname = usePathname()
  const { pairing } = useSession()
  const daemonId = pairing?.daemonId, deviceId = pairing?.deviceId
  useEffect(() => {
    if (Platform.OS !== 'ios') return
    const threads = threadsFor(pathname, daemonId && deviceId ? { daemonId, deviceId } : null)
    if (!threads.length) return
    const clear = async () => {
      try {
        const ids = seenNotifications(await Notifications.getPresentedNotificationsAsync(), threads)
        await Promise.all(ids.map(id => Notifications.dismissNotificationAsync(id)))
      } catch { /* 撤不掉只是多留一条,下次再撤。 */ }
    }
    if (AppState.currentState === 'active') void clear()
    const sub = AppState.addEventListener('change', state => { if (state !== 'background') void clear() })
    return () => sub.remove()
  }, [pathname, daemonId, deviceId])
}
