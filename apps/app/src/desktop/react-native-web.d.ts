// react-native-web 不带类型;桌面这边只直接用这几个。
declare module 'react-native-web' {
  export function render(element: import('react').ReactNode, root: Element): { render(element: import('react').ReactNode): void; unmount(): void }
  export const Pressable: import('react').ComponentType<Record<string, unknown>>
  export const View: import('react').ComponentType<Record<string, unknown>>
}
