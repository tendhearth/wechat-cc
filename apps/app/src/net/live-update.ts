import { clearLastNotificationResponse } from 'expo-notifications'
import * as Updates from 'expo-updates'
import { useEffect } from 'react'
import { AppState } from 'react-native'

const EVERY_MS = 10 * 60_000
let looked = 0, looking = false

/** 有新界面就先下好。查不到、没网、签名不对都不打扰:手上这一版照常用,下次再查。 */
export async function lookForUpdate(now = Date.now()): Promise<void> {
  if (!Updates.isEnabled || looking || now - looked < EVERY_MS) return
  looking = true; looked = now
  try { if ((await Updates.checkForUpdateAsync()).isAvailable) await Updates.fetchUpdateAsync() } catch { looked = 0 } finally { looking = false }
}

/** 下好了、等着换上。启动那次由组件自己查;App 常驻后台几天不重开,所以切回来也查。 */
export function useUpdateReady(): boolean {
  const { isUpdatePending } = Updates.useUpdates()
  useEffect(() => {
    const sub = AppState.addEventListener('change', s => { if (s === 'active') void lookForUpdate() })
    return () => sub.remove()
  }, [])
  return isUpdatePending
}

export async function switchToUpdate(): Promise<void> {
  // 系统还记着上一次点开的通知;不清掉,换完会当成刚点的又打开一遍
  clearLastNotificationResponse()
  await Updates.reloadAsync()
}

/** 装着的包 + 正在用的界面,报问题时对得上是哪一份。 */
export function versionLine(version: string | undefined, build: string | null | undefined, running: Pick<Updates.CurrentlyRunningInfo, 'isEmbeddedLaunch' | 'manifest'>): string {
  const extra = (running.manifest as { extra?: { commit?: unknown } } | undefined)?.extra
  return `${version ?? '—'}${build ? ` (${build})` : ''}${!running.isEmbeddedLaunch && typeof extra?.commit === 'string' ? ` · ${extra.commit}` : ''}`
}
