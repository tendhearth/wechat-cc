import { View } from 'react-native'
import { t, type Lang } from '../i18n'
import { onTheWay, type Outgoing } from '../state/terminal-outbox'
import { terminalErrorKey } from '../view/terminal'
import { sayNote } from '../view/terminal-say'
import { Button } from './Button'
import { ImageTray } from './ImageTray'
import { space } from './tokens'
import { Txt } from './Txt'

/** 带图说的那一句走到哪了(输入框上方):在送 / 还没确认 / 没送到。没送到能原样再发,也能不要了。 */
export function SayOutgoing({ out, lang, canRetry, onRetry, onDrop }: { out: Outgoing; lang: Lang; canRetry: boolean; onRetry(): void; onDrop(): void }) {
  const failed = out.view.kind === 'failed'
  const line = onTheWay(out) ? t(lang, 'terminal.sayPicturesSending') : out.code ? t(lang, terminalErrorKey(out.code)) : sayNote(out.view, lang)
  return (
    <View testID="terminal-outgoing" style={{ gap: space.s }}>
      <ImageTray testID="terminal-outgoing-images" images={out.images} lang={lang} />
      {out.text ? <Txt role="small" content="user" numberOfLines={2}>{out.text}</Txt> : null}
      <Txt testID="terminal-outgoing-state" role="meta" tone="inkSoft" accessibilityLiveRegion="polite">{line}</Txt>
      {onTheWay(out) ? null : (
        <View style={{ flexDirection: 'row', gap: space.m }}>
          <View style={{ flex: 1 }}><Button kind="secondary" testID="terminal-outgoing-drop" label={t(lang, 'terminal.sayPicturesDrop')} onPress={onDrop} /></View>
          {failed ? <View style={{ flex: 1 }}><Button kind="primary" testID="terminal-outgoing-retry" label={t(lang, 'terminal.sayPicturesRetry')} disabled={!canRetry} onPress={onRetry} /></View> : null}
        </View>
      )}
    </View>
  )
}
