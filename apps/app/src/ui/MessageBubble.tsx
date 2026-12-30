import type { ReactNode } from 'react'
import { View } from 'react-native'
import { componentAppearance, space } from './tokens'
import { useTheme } from './useTheme'

export function MessageBubble({ children, testID, mine, failed = false, wide = false }: {
  children: ReactNode; testID: string; mine: boolean; failed?: boolean
  /** 用满这一栏(桌面上 CC 的正文)。 */
  wide?: boolean
}) {
  const { c } = useTheme()
  const appearance = componentAppearance.message
  return <View testID={testID} style={{
    alignSelf: mine ? 'flex-end' : 'flex-start',
    maxWidth: wide ? '100%' : '88%', paddingVertical: wide ? space.xs : appearance.paddingY, paddingHorizontal: mine ? appearance.paddingX : 0,
    gap: space.s, borderRadius: appearance.radius,
    backgroundColor: mine ? c[appearance.userBackground] : appearance.replyBackground,
    opacity: failed ? 0.8 : 1,
  }}>{children}</View>
}
