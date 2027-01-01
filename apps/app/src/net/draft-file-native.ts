import { File, Paths } from 'expo-file-system'
import { AppState } from 'react-native'
import { flushDrafts, keepDraftsIn } from '../state/drafts'

// 没发出去的话在本机留一份。放缓存目录:不进 iCloud / 系统备份;系统清缓存时丢了,和从前一样。
const file = () => new File(Paths.cache, 'unsent-drafts.json')

/** 启动时、配对读出来之前调一次。 */
export function keepDraftsOnThisPhone(): void {
  keepDraftsIn({ read: () => { const f = file(); return f.exists ? f.textSync() : null }, write: text => file().write(text) })
  // iOS 只在后台清 App:退到后台那一刻写下就不会漏
  AppState.addEventListener('change', state => { if (state !== 'active') flushDrafts() })
}
