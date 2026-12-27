import { useState, type ReactNode } from 'react'
import { Pressable, View } from 'react-native'
import { Expansion } from './Expansion'
import { Icon } from './Icon'
import { space } from './tokens'
import { Txt } from './Txt'
import { useTheme } from './useTheme'

export { Expansion }

// 可展开区块:标题一行,点开看内容;沿用页面纸色与留白,不再画一层卡片。
export function Sheet({ title, children, defaultOpen = false, testID, expanded, onExpandedChange, onOpened, quiet = false }: {
  title: string; children: ReactNode; defaultOpen?: boolean; testID?: string
  /** 次要的入口:标题小一号、灰一级,行矮一点。 */
  quiet?: boolean
  expanded?: boolean; onExpandedChange?: (open: boolean) => void; onOpened?: () => void
}) {
  const { c } = useTheme()
  const [internalOpen, setOpen] = useState(defaultOpen)
  const open = expanded ?? internalOpen
  return (
    <View style={{ backgroundColor: c.paper, overflow: 'hidden' }}>
      <Pressable
        accessibilityRole="button"
        testID={testID}
        accessibilityState={{ expanded: open }}
        accessibilityLabel={title}
        onPress={() => (onExpandedChange ?? setOpen)(!open)}
        style={{ minHeight: quiet ? 44 : 48, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}
      >
        <Txt role={quiet ? 'small' : 'bubble'} tone={quiet ? 'inkSoft' : 'ink'} style={{ flex: 1 }}>{title}</Txt>
        <Icon name={open ? 'chevronDown' : 'chevronRight'} color={c.inkSoft} />
      </Pressable>
      <Expansion open={open} onOpened={onOpened}><View style={{ paddingVertical: space.l }}>{children}</View></Expansion>
    </View>
  )
}
