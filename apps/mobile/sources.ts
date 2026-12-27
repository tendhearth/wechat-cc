import { readFileSync } from 'node:fs'
import { renderTokensCss } from '../../packages/design-tokens/src/index'

export const MOBILE_SRC = new URL('./src/', import.meta.url)
/** daemon 吃的生成物;与 mobile-presence-art.json 同理 —— 编译后的 sidecar 没有源码树。 */
export const MOBILE_PAGE_OUT = new URL('../../src/features/phone/mobile-page.generated.json', import.meta.url)

/**
 * transport.js(与 relay/pset.src.html)里协议 IIFE 该嵌入的地方。手机协议包
 * v2 Task 4:v1 密封帧改由 packages/protocol 生成的 CCP 算,不再手写
 * WebCrypto。特意写成一句合法的空 JS 注释(`/*...*\/`),不是 apps/mobile 的
 * `{{>file.js}}` 构建期包含语法 —— 那套标记本身不是合法 JS,transport.js 若
 * 直接以 `{{>protocol-generated.js}}` 开头,`tsc -p apps/mobile` 的
 * `checkJs`(把 src/*.js 当真 JS 解析)会在替换之前就报语法错误;写成注释,
 * 替换前(仓库里存的样子)和替换后(真正执行的样子)都是合法 JS。
 */
export const CCP_PLACEHOLDER = '/*@@CCP@@*/'

/** 执行者头像(2026-10-19):跟桌面共用一份图形与画法(apps/desktop/src/shared/agent-avatars.{js,css})。 */
const AGENT_AVATARS_JS = new URL('../desktop/src/shared/agent-avatars.js', import.meta.url)
const AGENT_AVATARS_CSS = new URL('../desktop/src/shared/agent-avatars.css', import.meta.url)

function compactCss(source: string) {
  // Keep descendant pseudo-classes and quoted values intact while reclaiming relay frame space.
  return source.replace(/\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|\s*([{};,])\s*/g,
    (part, delimiter) => delimiter ?? (part.startsWith('/*') && !part.startsWith('/*!') ? '' : part)).trim()
}

export function readMobileSource(name: string): string {
  if (name === 'activity.js') return readFileSync(new URL('activity-generated.js', MOBILE_SRC), 'utf8')
  const source = readFileSync(name === 'agent-avatars.css' ? AGENT_AVATARS_CSS : new URL(name, MOBILE_SRC), 'utf8')
  if (name === 'activity.css') return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\s+/g, ' ').replace(/\s*([{}:;,])\s*/g, '$1').trim()
  if (name === 'conversation.css' || name === 'presence.css' || name === 'agent-avatars.css') return compactCss(source)
  if (name === 'phone.html') return source.replace(/<style>([\s\S]*?)<\/style>/g,
    (_, css: string) => `<style>${compactCss(css)}</style>`)
  if (name === 'workbench.js') {
    // 读源码字节(不用 Function.toString():Bun 与 Vitest 排版不同,会让生成物漂移),只取工厂本身,在经典脚本里调一次。页面要塞进中继一帧,
    // 工厂里的 JSDoc 与行注释不随页面走(源码里都在);LobeHub 的 MIT 声明是 /* */ 块,原样带上。
    const factory = /^export (function createAgentAvatars\(\) \{[\s\S]*?^\})/m.exec(readFileSync(AGENT_AVATARS_JS, 'utf8'))?.[1]
    if (!factory) throw Error('mobile page: shared agent avatars factory shape changed')
    const lean = factory.replace(/\/\*\*[\s\S]*?\*\/[ \t]*/g, '').replace(/^[ \t]*\/\/.*\n/gm, '').replace(/^[ \t]*\n/gm, '')
      // Mark the existing full MIT attribution as legal text for Bun's printer.
      .replace('/*\n   * Agent glyphs', '/*!\n   * Agent glyphs')
    return `var mAgents = (${lean})()\n${source}`
  }
  if (name === 'tokens.css') return renderTokensCss() + source
  if (name === 'transport.js') {
    if (!source.includes(CCP_PLACEHOLDER)) throw Error(`mobile page: transport.js is missing the ${CCP_PLACEHOLDER} placeholder`)
    const protocolJs = readFileSync(new URL('protocol-generated.js', MOBILE_SRC), 'utf8')
    // 函数形式的替换值,不能直接传字符串给 String.replace —— 压缩后的协议 JS
    // 到处是 `$`(minifier 起的短变量名),字符串替换值会把 `$&`/`$\`` 这类
    // 片段当成特殊模式吃掉,产物看着像样、实际错位(build.ts 的
    // assembleRelayShell 踩过一次同款坑,理由写在那边)。
    return source.replace(CCP_PLACEHOLDER, () => protocolJs)
  }
  return source
}
