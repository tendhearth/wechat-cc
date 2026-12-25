/** 桌面打包时顶替 expo-localization(原生模块):只有 useLang 用到的这一个函数,由浏览器的语言给。 */
export function getLocales(): { languageTag: string }[] {
  return navigator.languages.map(languageTag => ({ languageTag }))
}
