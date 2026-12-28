import { parseHunks, type Hunk } from './review-hunks'
import type { ReviewHunkEntry } from '../../adapters/store/workbench/review-hunk-log'

/**
 * reviewList 给每个文件加的块清单(只读):optional 字段,老客户端不看就不受影响。纯函数,服务端在 reviewList 里拼。
 */
export interface ReviewHunkView {
  index: number; sha256: string; header: string
  oldStart: number; oldCount: number; newStart: number; newCount: number
  /** 块体行数(不含 `\ No newline` 标记行);客户端自己切 diff 后拿它和 sha 对一下。 */
  rows: number
  /** 主人撤回过这一块 —— 只是小签,写入从不信它。 */
  reverted?: { at: number }
}

/** 块清单:只给 diff 解析得了的文件;解析不了 ⇒ undefined(界面照旧显示整段)。 */
export function hunkViews(diff: string | undefined, revertedAt: (index: number, sha256: string) => number | undefined, parse: (diff: string) => Hunk[] | null = parseHunks): ReviewHunkView[] | undefined {
  if (!diff) return undefined
  const hunks = parse(diff)
  if (!hunks) return undefined
  return hunks.map(h => {
    const at = revertedAt(h.index, h.sha256)
    return { index: h.index, sha256: h.sha256, header: h.header, oldStart: h.oldStart, oldCount: h.oldCount, newStart: h.newStart, newCount: h.newCount, rows: h.rows.length, ...(at !== undefined ? { reverted: { at } } : {}) }
  })
}

/** 留痕表 ⇒ 「这一块现在该不该标已撤回」:reverted、块 sha 对得上。 */
export function revertedLookup(entries: readonly ReviewHunkEntry[]) {
  const map = new Map<string, ReviewHunkEntry>()
  for (const e of entries) if (e.state === 'reverted') map.set(`${e.artifactSha256}\0${e.path}\0${e.hunkIndex}`, e)
  return (artifactSha256: string, path: string) => (index: number, sha256: string): number | undefined => {
    const e = map.get(`${artifactSha256}\0${path}\0${index}`)
    return e && e.hunkSha256 === sha256 ? e.createdAt : undefined
  }
}
