import { ActivityIndicator, View } from 'react-native'
import { useTheme } from '../ui/useTheme'

/** 桌面打包时顶替 ui/motion:转圈交给 CSS。手机那份要 expo-router 和整个 Animated(约 95 KB)。 */
export function BusyIndicator({ label, size = 18, color, testID }: { label: string; size?: number; color?: string; testID?: string }) {
  const { c } = useTheme()
  return <View accessible accessibilityRole="progressbar" accessibilityLabel={label} accessibilityState={{ busy: true }} testID={testID} style={{ width: size, height: size }}>
    <ActivityIndicator size={size} color={color ?? c.inkSoft} />
  </View>
}
