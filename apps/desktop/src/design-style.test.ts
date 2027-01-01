import { isTaskCachePath } from '../../../scripts/task-cache-paths'
import { tmpdir } from 'node:os'
// 桌面样式守卫(spec 2026-10-01 §6.1)。
import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync, statSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join, relative, dirname } from 'node:path'

const ROOT = __dirname
const walk = (d: string, out: string[] = []): string[] => {
  for (const n of readdirSync(d)) { const f = join(d, n); if (isTaskCachePath(f)) continue; statSync(f).isDirectory() ? (n === 'vendor' ? 0 : walk(f, out)) : out.push(f) }
  return out
}
const STYLESHEETS = walk(ROOT).filter(f => f.endsWith('.css'))
const CSS = STYLESHEETS.filter(f => !f.endsWith('tokens.css'))
// 统一成正斜杠:Windows 上 relative() 给的是反斜杠,下面的检查都按正斜杠比
const rel = (f: string) => relative(ROOT, f).replaceAll('\\', '/')
const hexCount = (s: string) => (s.match(/#[0-9a-fA-F]{3,8}\b|rgba?\(\s*\d/g) ?? []).length
/** 三块主界面零字面色值;其余按棘轮。Task 12 / 13 只许把数字往下改。 */
export const HEX_BUDGET: Record<string, number> = {
  // 2026-10-01 实测基线(Task 8,机械替换旧色板之后)。companion-window / animation-lab 不在换皮范围(spec §8)。
  'animation-lab.css': 32,
  'cc-life.css': 0,
  'cc-page-art.css': 0,
  'cc-surfaces.css': 0,
  'companion-window.css': 16,
  'fonts.css': 0,
  // 屏幕顶上的小岛(2026-12-14):纯黑一处,和刘海是同一块黑;别的颜色都从色板来。
  'island/island.css': 1,
  'postcard-album.css': 0,
  'styles.css': 5,
}
/** Task 10 加 cc-life.css、cc-now.css;Task 12 加工作台三份(styles/workbench*.css、styles/task-entry.css);converse.css 新建即零。 */
const ZERO_HEX: string[] = ['cc-life.css', 'cc-now.css', 'styles/workbench.css', 'styles/task-entry.css', 'styles/converse.css', 'styles/desk-two-pane.css']

/** 写死的字号 / 圆角 / 间距有几处(注释不算;间距里 0、1px、2px 的细调不算)。规范见 docs/reference/desktop-ui-style.md。 */
export function hardcodedSizes(css: string): { size: number; radius: number; space: number } {
  const out = { size: 0, radius: 0, space: 0 }
  const source = css.replace(/\/\*[\s\S]*?\*\//g, '')
  for (const [, prop, value] of source.matchAll(/(?<![\w-])(font|font-size|border(?:-[a-z]+)*-radius|(?:padding|margin)(?:-[a-z]+)*|(?:row-|column-)?gap)\s*:\s*([^;{}]+)/g)) {
    const px = [...value!.matchAll(/(?<![\w.])(\d*\.?\d+)px/g)].map(m => Number(m[1]))
    if (prop === 'font' || prop === 'font-size') out.size += px.length
    else if (prop!.endsWith('radius')) out.radius += px.filter(n => n > 0).length
    else out.space += px.filter(n => n > 2).length
  }
  return out
}
/** 2026-12-30 实测基线,[字号, 圆角, 间距]。只许往下改;没列出来的文件(新文件)是零。 */
const SIZE_BUDGET: Record<string, readonly [number, number, number]> = {
  'animation-lab.css': [10, 16, 21],
  'cc-life.css': [0, 0, 13],
  'cc-now.css': [0, 0, 2],
  'companion-window.css': [16, 14, 36],
  'island/island.css': [8, 9, 18],
  'styles.css': [15, 0, 30],
  'styles/converse.css': [0, 0, 2],
  'styles/desk-two-pane.css': [1, 0, 17],
  'styles/forage.css': [0, 0, 2],
  'styles/notebook.css': [10, 0, 2],
  'styles/places.css': [0, 0, 3],
  'styles/secondary-minimal.css': [0, 0, 3],
  'styles/settings-memory.css': [0, 0, 1],
  'styles/todos.css': [0, 0, 3],
  'styles/workbench.css': [4, 0, 6],
}

function mixedIdSelectorLists(css: string): string[] {
  const violations: string[] = []
  const candidates: string[] = []
  const functions: {
    name: string
    line: number
    zeroSpecificity: boolean
    currentHasId: boolean
    previousHasId: boolean
    previousHasNonId: boolean
  }[] = []
  let inComment = false
  let inAttribute = false
  let prelude: 'at-rule' | 'rule' | undefined
  const lines = css.replace(/\r\n?/g, '\n').split('\n')
  for (const [index, line] of lines.entries()) {
    // 按行找注释边界，保留 */ 后同一行的代码。引号和转义里的标点不是选择器语法。
    const tokens = /\/\*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\\.|:[a-z-]+\(|[()[\],]|#(?=[\w\\\u0080-\uFFFF-])|[^#\s]/gi
    while (tokens.lastIndex < line.length) {
      if (inComment) {
        const end = line.indexOf('*/', tokens.lastIndex)
        if (end === -1) break
        tokens.lastIndex = end + 2
        inComment = false
      }
      const token = tokens.exec(line)?.[0]
      if (!token) break
      if (token === '/*') {
        inComment = true
        continue
      }
      // A style rule ends its selector prelude with an opening brace. At-rule
      // preludes (including @supports selector()) and declarations are discarded.
      if (!inAttribute && functions.length === 0 && ['{', '}', ';'].includes(token)) {
        if (token === '{' && prelude === 'rule') violations.push(...candidates)
        candidates.length = 0
        prelude = undefined
        continue
      }
      prelude ??= token === '@' ? 'at-rule' : 'rule'
      if (token === '[') inAttribute = true
      else if (token === ']') inAttribute = false
      else if (!inAttribute) {
        const current = functions.at(-1)
        if (token.endsWith('(') && (token === '(' || token.startsWith(':'))) {
          const name = token.slice(0, -1).toLowerCase()
          functions.push({
            name, line: index + 1, zeroSpecificity: name === ':where' || (current?.zeroSpecificity ?? false),
            currentHasId: false, previousHasId: false, previousHasNonId: false,
          })
        } else if (current && token === ',') {
          current.previousHasId ||= current.currentHasId
          current.previousHasNonId ||= !current.currentHasId
          current.currentHasId = false
        } else if (current && token === ')') {
          functions.pop()
          if (current.zeroSpecificity) continue
          const hasId = current.previousHasId || current.currentHasId
          const hasNonId = current.previousHasNonId || !current.currentHasId
          if (hasId && hasNonId && [':is', ':not', ':has'].includes(current.name)) {
            candidates.push(`${current.line} ${current.name}()`)
          }
          const parent = functions.at(-1)
          if (parent) parent.currentHasId ||= hasId
        } else if (current && token === '#') {
          current.currentHasId = true
        }
      }
    }
  }
  return violations
}

describe('desktop design style', () => {
  it('selector lists do not lend ID specificity to non-ID branches', () => {
    const violations = STYLESHEETS.flatMap(f =>
      mixedIdSelectorLists(readFileSync(f, 'utf8')).map(location => `${rel(f)}:${location}`),
    )
    expect(violations, ':is(), :not() and :has() take the specificity of their strongest argument, so an ID also raises the non-ID branches. Wrap the ID in :where() and keep a separate ID selector if its cascade needs it.').toEqual([])
  })

  it('checks multiline and nested selector lists without counting comments, attributes or :where() IDs', () => {
    const css = [
      '/* :is(#comment, .skip)',
      '   :not(#comment, .skip) */ :is(.thing, #thread) {}',
      ':not(/* keep scanning */ [hidden],',
      '  :has(#image:not([hidden]))) {}',
      ':has(> #thread, > article) {}',
      ':is(#earlier, #later) {}',
      ':is(#thread .item) {}',
      ':is(.item, :where(#earlier, #later)) {}',
      ':not([data-href="#thread,)"], :has(:where(#image):not([hidden]))) {}',
      ':has([href=\\#thread], .item) { content: ":is(#fake, .fake)"; }',
    ].join('\r\n')
    expect(mixedIdSelectorLists(css)).toEqual(['2 :is()', '3 :not()', '5 :has()'])
  })

  it('checks rule selectors inside feature queries, skipping the feature tests and declaration values', () => {
    const css = [
      '@supports selector(:is(#probe, .probe)) { .thread { display: block } }',
      '/* feature */ @supports',
      '  selector(:is(#probe, .probe)) {',
      '  @media (min-width: 600px) {',
      '    /* rule */ :is(#thread, .thread) { --example: :is(#value, .value) }',
      '  }',
      '}',
    ].join('\n')
    expect(mixedIdSelectorLists(css)).toEqual(['5 :is()'])
  })

  it('no dark mode', () => { for (const f of CSS) expect(readFileSync(f, 'utf8'), rel(f)).not.toMatch(/prefers-color-scheme:\s*dark/) })
  it('font-weight is 400 / 500 / normal only', () => {
    for (const f of CSS) expect(readFileSync(f, 'utf8').match(/font-weight:\s*(?!400\b|500\b|normal\b|var\()[^;}\s]+/g) ?? [], rel(f)).toEqual([])
    // 简写里的字重(`font: 600 11px/1.5 …`)同样只许 400 / 500 —— 裁决 E3。
    for (const f of CSS) expect(readFileSync(f, 'utf8').match(/\bfont:\s*(?!400\b|500\b)(\d{3}|bold|bolder)\b/g) ?? [], rel(f)).toEqual([])
  })
  it('fonts are local; no runtime CDN', () => {
    const html = readFileSync(join(ROOT, 'index.html'), 'utf8')
    for (const s of [html, ...CSS.map(f => readFileSync(f, 'utf8'))]) expect(s).not.toMatch(/fonts\.(googleapis|gstatic)\.com/)
    expect(html.indexOf('tokens.css')).toBeGreaterThan(-1)
    expect(html.indexOf('tokens.css')).toBeLessThan(html.indexOf('styles.css'))
  })
  it('body text uses system sans', () => {
    const css = readFileSync(join(ROOT, 'styles.css'), 'utf8')
    expect(css).toMatch(/--sans:\s*var\(--th-font-sans\)/)
    expect(css).not.toMatch(/font-family:\s*"Geist"/)
  })
  it('workbench status is the status-table glyph + text, same as 此刻 (no tinted chips, no coloured dots)', () => {
    const css = readFileSync(join(ROOT, 'styles/workbench.css'), 'utf8')
    expect(css.match(/background(-color)?:\s*var\(--(green|amber|rouge)-soft\)/g) ?? []).toEqual([])
    // 2026-11-05 U4 一套语言:行与详情的状态记号走 matter-status.js 的 .now-row-status(此刻同款),
    // 状态词旁边不再画红黄绿圆点 —— 圆点是第二套状态语言。
    expect(css).not.toMatch(/\.wb-status(\[[^\]]*\])?::before/)
    expect(css).not.toMatch(/\.wb-task-attention::before/)
    expect(css).toMatch(/\.now-row-status\[data-tone="accent"\]/)
    for (const f of ['styles/workbench.css', 'styles/task-entry.css', 'styles/converse.css', 'styles/desk-two-pane.css']) {
      let css = readFileSync(join(ROOT, f), 'utf8')
      if (f === 'styles/desk-two-pane.css') {
        // 旧的一处投影和宽窗口的三层 token(浮出左栏的投影 11-30 去掉了)。
        css = css.replace(/(\[data-desk-wide\] \.desk-waiting-card \{[^}]*?)box-shadow: 0 1px 0 var\(--th-hair\), 0 8px 18px color-mix\(in srgb, var\(--th-ink\) 7%, transparent\);/, '$1')
          .replace('box-shadow: var(--th-desk-shadow-sheet);', '')
          .replaceAll('box-shadow: var(--th-desk-shadow-raised);', '')
          .replaceAll('box-shadow: var(--th-desk-shadow-selection);', '')
      }
      expect(css, f).not.toMatch(/box-shadow:\s*(?!none|\s)/)
    }
  })
  it('literal colours: ratchet', () => {
    for (const f of CSS) {
      const r = rel(f)
      const budget = ZERO_HEX.includes(r) ? 0 : HEX_BUDGET[r]
      if (budget === undefined) continue
      expect(hexCount(readFileSync(f, 'utf8')), r).toBeLessThanOrEqual(budget)
    }
  })
  it('literal font sizes, radii and spacing: ratchet', () => {
    const over = CSS.flatMap(f => {
      const r = rel(f)
      const found = hardcodedSizes(readFileSync(f, 'utf8'))
      const [size, radius, space] = SIZE_BUDGET[r] ?? [0, 0, 0]
      return [
        ...(found.size > size ? [`${r}: 字号 ${found.size} 处,上限 ${size}`] : []),
        ...(found.radius > radius ? [`${r}: 圆角 ${found.radius} 处,上限 ${radius}`] : []),
        ...(found.space > space ? [`${r}: 间距 ${found.space} 处,上限 ${space}`] : []),
      ]
    })
    expect(over, '多写了写死的数值。换成 var(--th-size-* / --th-radius-* / --th-space-*),见 docs/reference/desktop-ui-style.md').toEqual([])
  })
  it('counts literal sizes in shorthands and skips tokens, comments and hairline nudges', () => {
    expect(hardcodedSizes(`
      /* font-size: 99px */
      .a { font: 500 12.5px/1.4 var(--th-font-sans); border-radius: 8px 8px 0 0; padding: 0 10px 2px; margin-left: -6px }
      .b { font-size: var(--th-size-small); border-radius: var(--th-radius-nav); gap: var(--th-space-s); width: 320px; line-height: 20px }
      .c { --gap: 20px; border-top-left-radius: 6px; row-gap: 1px; margin: calc(100% + 3px) auto }
    `)).toEqual({ size: 1, radius: 3, space: 3 })
  })
})

it('桌面的缺省字体是系统字体,忘了写字体的地方不会变成衬线', () => {
  const css = readFileSync(join(ROOT, 'styles/desk-two-pane.css'), 'utf8')
  const root = css.slice(css.indexOf('--desk-rail-space: var(--desk-rail-width)')).split('}')[0]
  expect(root).toMatch(/font-family: var\(--th-font-desk-ui\)/)
})

it('衬线只留给本子和招牌字,别处一律系统字体', () => {
  const serif = CSS.filter(f => !f.endsWith('fonts.css')).flatMap(f => readFileSync(f, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').split('}')
    .filter(rule => /var\(--th-font-(?:serif|reading)\)/.test(rule)).map(rule => `${rel(f)} ${rule.split('{').at(-2)!.trim()}`))
  expect(serif.filter(r => !r.startsWith('styles/notebook.css ') && !/^styles\.css \.(?:wz|dash)-wordmark$/.test(r))).toEqual([])
})

it('source discovery excludes both task cache trees', () => {
  const root = mkdtempSync(join(tmpdir(), 'desktop-source-guard-'))
  try {
    for (const file of ['ordinary.css', '.cc-tasks/task/cache/copy.css', 'node_modules/.cache/cc-tasks/task/copy.css']) {
      mkdirSync(dirname(join(root, file)), { recursive: true })
      writeFileSync(join(root, file), 'body {}')
    }
    expect(walk(root).map(file => relative(root, file).replaceAll('\\', '/'))).toEqual(['ordinary.css'])
  } finally { rmSync(root, { recursive: true, force: true }) }
})
