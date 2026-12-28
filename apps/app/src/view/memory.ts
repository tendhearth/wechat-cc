// 「CC 记得你」一条记忆的出处(2026-10-21):从别的助手导入的(#440,sources[].kind === 'import')点开显示「从 X 导入」。
// daemon 存的 excerpt 就是「从 X 导入」;拆不出 X ⇒「从别的助手导入」。kind 开放(string),别的类这里不画。纯 TS。
import type { MemoryViewT } from '../backend/types'
import { t, type Lang } from '../i18n'

type Source = { ts: string; excerpt: string; kind?: string }

export function memoryImportLine(sources: readonly Source[] | undefined, lang: Lang): string | null {
  const src = sources?.find(s => s.kind === 'import')
  if (!src) return null
  const x = /^从\s*(.+?)\s*导入$/.exec(src.excerpt.trim())?.[1]?.trim()
  return x ? t(lang, 'memory.importedFrom', { x }) : t(lang, 'memory.importedOther')
}

type Item = MemoryViewT['sections'][number]['items'][number]

/** 列表里那一行的字:人写成「名字 · 关系」,约定后面带日子。 */
export function memoryLine(it: Item): string {
  return `${it.person ? `${it.person.name} · ${it.person.rel}` : it.display}${it.due_label ? `  ${it.due_label}` : ''}`
}

/** 查找(宽窗口才有):整句原文和显示出来的那一行都算;空的分组不留标题。 */
export function filterMemory(sections: MemoryViewT['sections'], query: string): MemoryViewT['sections'] {
  const q = query.trim().toLocaleLowerCase()
  if (!q) return sections
  return sections
    .map(s => ({ ...s, items: s.items.filter(it => `${it.text}\n${memoryLine(it)}`.toLocaleLowerCase().includes(q)) }))
    .filter(s => s.items.length > 0)
}
