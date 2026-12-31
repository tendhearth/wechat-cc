/**
 * bun run build:desktop-ui —— 把 src/desktop/shared-ui.tsx(手机的画面 + react-native-web)打成一个文件,
 * 放进 apps/desktop/src/generated/shared-ui.js(进仓库,和别的生成物一样;scripts/desktop-ui.guard.test.ts 查没过期、没带 expo)。
 * 改了 App 里桌面也用的画面就要重跑。桌面的 CSP 只许本机文件、不许内联脚本,所以图标一律打成 data: 图。
 */
/// <reference types="bun" />
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export const ENTRY = new URL('../src/desktop/shared-ui.tsx', import.meta.url)
export const OUT = new URL('../../desktop/src/generated/shared-ui.js', import.meta.url)
const APP = fileURLToPath(new URL('..', import.meta.url))
/** 原生的东西一律不许进桌面的包:这里没列的 expo / react-native-* 被引到就当场失败,而不是打进一个跑不起来的空壳。 */
const WEB = Bun.resolveSync('react-native-web/dist/index.js', APP) // ESM 那一份:没用到的组件不进包
const SWAP: Record<string, string> = {
  'react-native': fileURLToPath(new URL('../src/desktop/react-native.ts', import.meta.url)), // react-native-web 外面薄薄一层:把无障碍状态翻成 aria-*
  'react-native-web': WEB, // 只许这一份:分开解析到两个文件时 Bun 会悄悄丢掉 render 和整个 React(12-25 实测),包能打出来、一开就崩
  'expo-localization': fileURLToPath(new URL('../src/desktop/expo-localization.ts', import.meta.url)),
}

export async function buildDesktopUi(): Promise<string> {
  const result = await Bun.build({
    entrypoints: [fileURLToPath(ENTRY)],
    format: 'esm', target: 'browser', minify: true, sourcemap: 'none',
    define: { 'process.env.NODE_ENV': '"production"', __DEV__: 'false' },
    plugins: [{
      name: 'native-to-web',
      setup(b) {
        // 自己转:Bun 的 dataurl loader 碰上 require() 会给空串(1.x 实测)
        b.onLoad({ filter: /\.png$/ }, args => ({ loader: 'js', contents: `module.exports = ${JSON.stringify(`data:image/png;base64,${readFileSync(args.path).toString('base64')}`)}` }))
        // lib/ 那份是转译过的 CJS,Bun 从 ESM 引它会多包一层 default、一加载就崩;同名的 es/ 是一样的代码
        b.onResolve({ filter: /^(inline-style-prefixer|css-in-js-utils)\/lib\// }, args => ({ path: Bun.resolveSync(args.path.replace('/lib/', '/es/'), args.resolveDir) }))
        // 会动的两样换成桌面自己的:手机那份带着 expo-router 和整个 Animated
        b.onResolve({ filter: /^\.\/(motion|Expansion)$/ }, args => ({ path: fileURLToPath(new URL(`../src/desktop/${args.path.slice(2)}.tsx`, import.meta.url)) }))
        // 桌面只有中文:整份英文词表(六十几 KB)从来用不到,换成中文那份
        b.onResolve({ filter: /^\.\/en$/ }, args => /[\\/]i18n[\\/]index\.ts$/.test(args.importer) ? { path: fileURLToPath(new URL('../src/i18n/zh-Hans.ts', import.meta.url)) } : undefined)
        b.onResolve({ filter: /^(react-native|expo|@expo)([-/].*)?$/ }, args => {
          const to = SWAP[args.path]
          if (to) return { path: to }
          throw new Error(`桌面的画面引到了手机专有的模块:${args.path}(来自 ${args.importer})`)
        })
      },
    }],
  })
  if (!result.success) throw new Error(`buildDesktopUi: ${result.logs.map(String).join('; ')}`)
  const text = await result.outputs[0]!.text()
  return `// 生成物:bun run build:desktop-ui(出处 apps/app/src/desktop/shared-ui.tsx)。别手改。\n${text.trimEnd()}\n`
}

if (import.meta.main) {
  const text = await buildDesktopUi()
  writeFileSync(OUT, text)
  console.log(`shared-ui.js ${(text.length / 1024).toFixed(0)} KB`)
}
