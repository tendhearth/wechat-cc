// 桌面打包时顶替 react-native:就是 react-native-web,只多一件事 —— 把手机写法的 accessibilityState 翻成 aria-*。
// react-native-web 早就不认 accessibilityState:不翻的话,桌面上读屏听不到「展开 / 选中 / 忙着」(2026-12-30 才发现,记忆页、话题页一直这样)。
import { createElement, forwardRef, type ComponentType } from 'react'
import { Pressable as WebPressable, View as WebView } from 'react-native-web'

export * from 'react-native-web'

type State = { expanded?: boolean; selected?: boolean; checked?: boolean | 'mixed'; busy?: boolean; disabled?: boolean }
type Props = Record<string, unknown> & { accessibilityState?: State; accessibilityRole?: string }

export function ariaOf({ accessibilityState: state, ...props }: Props): Record<string, unknown> {
  if (!state) return props
  const aria = Object.fromEntries((['expanded', 'selected', 'checked', 'busy', 'disabled'] as const)
    .filter(key => state[key] !== undefined).map(key => [`aria-${key}`, state[key]]))
  // aria-selected 只对页签这类角色有意义;按钮的「选中」是 aria-pressed。
  if ('aria-selected' in aria && props.accessibilityRole === 'button') { aria['aria-pressed'] = aria['aria-selected']; delete aria['aria-selected'] }
  return { ...aria, ...props }
}
const spoken = (Base: ComponentType<Record<string, unknown>>, name: string) =>
  Object.assign(forwardRef<unknown, Props>((props, ref) => createElement(Base, { ...ariaOf(props), ref })), { displayName: name })

export const Pressable = spoken(WebPressable, 'Pressable')
export const View = spoken(WebView, 'View')
