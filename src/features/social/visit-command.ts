/**
 * visit-command.ts — 微信里的「串门」触发词。确定性解析。
 *
 *   串门                → 我自己挑一家邻居
 *   串门 邻居 / 串门 阿柚 → 指定去邻居家(某一位)
 *   /visit [<目标>]     → 同上(英文别名)
 */
export function parseVisitCommand(text: string): { target?: string } | null {
  const m = /^\s*(?:串门|去串门|出去串个门|\/visit)(?:\s+([A-Za-z0-9:\-\u4e00-\u9fff]{2,}))?\s*[!！。]?\s*$/.exec(text)
  if (!m) return null
  return m[1] ? { target: m[1] } : {}
}
