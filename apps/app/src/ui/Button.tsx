import { ActivityIndicator, Pressable } from 'react-native'
import { componentAppearance, space } from './tokens'
import { Txt } from './Txt'
import { useTheme } from './useTheme'

export type ButtonProps = {
  kind: 'primary' | 'secondary'
  label: string
  accessibilityLabel?: string
  onPress: () => void
  disabled?: boolean
  busy?: boolean
  testID?: string
  /** desktop:鼠标用的紧凑尺寸(共用画面跑在桌面里时)。 */
  surface?: 'phone' | 'desktop'
}

// 主 = 唯一的强调色(深绿)实底;次 = 透明底 + 细线。没有阴影、没有渐变。
export function Button({ kind, label, accessibilityLabel = label, onPress, disabled, busy, testID, surface = 'phone' }: ButtonProps) {
  const { c } = useTheme()
  const inactive = !!disabled || !!busy
  const appearance = componentAppearance.button
  const primary = kind === 'primary'
  const textTone = appearance[kind].text
  return (
    <Pressable
      accessibilityRole="button"
      testID={testID}
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ disabled: inactive, busy: !!busy }}
      disabled={inactive}
      onPress={onPress}
      style={({ pressed }) => ({
        minHeight: appearance.minHeight[surface],
        paddingHorizontal: appearance.paddingX[surface],
        paddingVertical: appearance.paddingY[surface],
        borderRadius: appearance.radius,
        alignItems: 'center',
        justifyContent: 'center',
        flexDirection: 'row',
        gap: space.s,
        backgroundColor: primary ? c[appearance.primary.background] : appearance.secondary.background,
        borderWidth: appearance.borderWidth,
        borderColor: c[primary ? appearance.primary.border : appearance.secondary.border],
        opacity: inactive ? appearance.disabledOpacity : pressed ? appearance.pressedOpacity : 1,
      })}
    >
      {busy ? <ActivityIndicator color={c[textTone]} /> : null}
      <Txt role={appearance.role[surface]} tone={textTone}>{label}</Txt>
    </Pressable>
  )
}
