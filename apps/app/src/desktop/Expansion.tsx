import type { ReactNode } from 'react'
import { View } from 'react-native'

/** 桌面打包时顶替 ui/Expansion:点开就在,收起就没,不放动画(见 motion.tsx)。只接这里用到的两样。 */
export function Expansion({ open, children }: { open: boolean; children: ReactNode }) {
  return open ? <View>{children}</View> : null
}
