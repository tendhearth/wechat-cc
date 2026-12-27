/**
 * 把 apps/mobile/src 组装成 daemon 服务的整份文档。纯函数:不碰文件系统、不用 Bun API,
 * bun / node 两个测试运行器都能直接调。
 *
 * 两种标记:
 *   {{>file.js}}   构建期包含,原样内联(页面必须自包含:公网壳页 document.write 整份写入,没有可用的相对路径)
 *   {{UPPER_KEY}}  运行时键,留给 src/features/phone/mobile-page.ts 按请求填;只认 RUNTIME_VARS 里的名字
 */
export const RUNTIME_VARS = ['TOKEN_JSON', 'REMOTE_JSON', 'BRAND_ICON_VERSION'] as const

export interface MobilePage {
  phone: string
  sw: string
  bootstrap: string
  /** 分享给别人看的一件事(只读一页,自带协议客户端,不带手机页的脚本)。 */
  share: string
  /** 单一色板(spec 2026-09-26-web-design-unify),daemon 侧 /set 与过期页也内联它。 */
  tokens: string
  transport: string
  time: string
  scripts: { workbench: string; presence: string }
}

const INCLUDE = /\{\{>([a-z-]+\.(?:js|css|html))\}\}/g
// 键名允许数字(防御性的——正则少了 0-9,任何带数字的键名都会原封不动地以
// {{…}} 送上手机;2026-09-29 起没有真实键名带数字了,但字符类不收窄,免得
// 将来加一个带数字的键又踩同一个坑)。
const RUNTIME = /\{\{([A-Z0-9_]+)\}\}/g
const RUNTIME_ONE = /^\{\{([A-Z0-9_]+)\}\}$/
const ANY_MARKER = /\{\{[^{}\n]*\}\}/g

// 整行的 // 注释不送上手机(10-20:中继帧预算,中文注释一个字 3 字节)。带反引号的文件不动:
// 多行模板字符串里看着像注释的那一行其实是字符串内容。行尾注释、字符串里的 // 都不碰。
// 已知的理论缺口:用反斜杠续行的普通字符串,下一行恰好以 // 开头会被删掉 —— 手机脚本里别这么写(评审 #447)。
// .css 里的 /* */ 说明也不送(11-18:同一份预算);/*! 开头的许可证照留;tokens.css 是生成物,头上那句出处留着。样式表里没有带 /* 的字符串。
function stripLineComments(name: string, text: string): string {
  if (name.endsWith('.css') && name !== 'tokens.css') return text.replace(/\/\*(?!!)[\s\S]*?\*\/\n?/g, '')
  return name.endsWith('.js') && !text.includes('`') ? text.replace(/^[ \t]*\/\/[^\n]*(?:\n|$)/gm, '') : text
}

function expand(name: string, read: (name: string) => string, stack: string[]): string {
  if (stack.includes(name)) throw new Error(`mobile page: include cycle ${[...stack, name].join(' → ')}`)
  return stripLineComments(name, read(name)).replace(INCLUDE, (_m, file: string) => expand(file, read, [...stack, name]))
}

export function assembleMobilePage(read: (name: string) => string): MobilePage {
  const page: MobilePage = {
    // 只省掉手机主页里色板声明之间的缩进，保留值里的空白和其他入口的原文。
    phone: expand('phone.html', name => name === 'tokens.css' ? read(name).replace(/([{};])\r?\n[ \t]*/g, '$1') : read(name), []),
    sw: expand('sw.js', read, []),
    bootstrap: expand('bootstrap.html', read, []),
    share: expand('share.html', read, []),
    tokens: expand('tokens.css', read, []),
    transport: expand('transport.js', read, []),
    time: expand('time.js', read, []),
    scripts: { workbench: expand('workbench.js', read, []), presence: expand('presence.js', read, []) },
  }
  for (const text of [page.phone, page.sw, page.bootstrap, page.share, page.tokens, page.transport, page.time, page.scripts.workbench, page.scripts.presence]) {
    for (const m of text.matchAll(RUNTIME)) {
      if (!(RUNTIME_VARS as readonly string[]).includes(m[1]!)) throw new Error(`mobile page: unknown runtime marker {{${m[1]}}}`)
    }
    // 两种合法标记之外的 {{…}}(小写、空格、错扩展名的包含)两个正则都不认,会原样送上手机 —— 这里兜住。
    for (const m of text.matchAll(ANY_MARKER)) {
      const key = RUNTIME_ONE.exec(m[0])?.[1]
      if (!key || !(RUNTIME_VARS as readonly string[]).includes(key)) throw new Error(`mobile page: malformed or unknown marker ${m[0]}`)
    }
  }
  return page
}

export function serializeMobilePage(page: MobilePage): string {
  return JSON.stringify(page, null, 2) + '\n'
}
