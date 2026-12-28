// react-native-web 不带类型;桌面入口只用这一个。
declare module 'react-native-web' {
  export function render(element: import('react').ReactNode, root: Element): { render(element: import('react').ReactNode): void; unmount(): void }
}
