import { useState } from 'react'
import { Pressable } from 'react-native'
import { t } from '../i18n'
import { useLang } from '../i18n/useLang'
import { switchToUpdate, useUpdateReady } from '../net/live-update'
import { useOutgoingLeft } from '../state/terminal-outbox'
import { Txt } from './Txt'

/** 新界面下好了:一行小字,点了就换(还有图在送时不给点,重载会丢)。不点也行,下次打开 App 自己换。 */
export function UpdateNotice({ busy }: { busy: boolean }) {
  const lang = useLang(), ready = useUpdateReady(), left = useOutgoingLeft(), [going, setGoing] = useState(false)
  if (!ready || busy || left) return null
  return (
    <Pressable testID="update-ready" accessibilityRole="button" disabled={going} style={{ minHeight: 44, justifyContent: 'center', alignItems: 'center' }}
      onPress={() => { setGoing(true); void switchToUpdate().catch(() => setGoing(false)) }}>
      <Txt role="small" tone="inkSoft">{t(lang, 'update.ready')} <Txt role="small" style={{ textDecorationLine: 'underline' }}>{t(lang, 'update.switch')}</Txt></Txt>
    </Pressable>
  )
}
