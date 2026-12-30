// CC 回复的过程(回复交付,2026-10-04):灰、默认收起,说清没发到微信。手机和桌面同一份。
import { useState } from 'react'
import { Pressable, View } from 'react-native'
import { t, type Lang } from '../i18n'
import { Icon } from './Icon'
import { componentAppearance, space } from './tokens'
import { Txt } from './Txt'
import { useTheme } from './useTheme'

export function ReplyProcess({ lines, lang, testID, surface = 'phone' }: { lines: string[]; lang: Lang; testID: string; surface?: 'phone' | 'desktop' }) {
  const { c } = useTheme()
  const [open, setOpen] = useState(false)
  if (!lines.length) return null
  return (
    <View style={{ gap: space.xs, maxWidth: '85%' }}>
      <Pressable
        testID={`${testID}-toggle`}
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        accessibilityHint={t(lang, 'chat.processHint')}
        onPress={() => setOpen(o => !o)}
        style={{ minHeight: surface === 'desktop' ? componentAppearance.button.compactHeight : 44, flexDirection: 'row', alignItems: 'center', gap: space.xs }}
        accessibilityLabel={t(lang, 'chat.process', { n: lines.length })}
      >
        <Txt role="small" tone="inkSoft">{t(lang, 'chat.process', { n: lines.length })}</Txt>
        <Icon name={open ? 'chevronDown' : 'chevronRight'} color={c.inkSoft} size={14} />
      </Pressable>
      {open ? (
        <View testID={`${testID}-lines`} style={{ gap: space.s, paddingVertical: space.s }}>
          <Txt role="caption" tone="inkSoft">{t(lang, 'chat.processHint')}</Txt>
          {lines.map((l, i) => <Txt key={i} role="small" tone="inkSoft" content="user">{l}</Txt>)}
        </View>
      ) : null}
    </View>
  )
}
