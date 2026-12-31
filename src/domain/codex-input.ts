/** Codex marks the source of each message part, even when several parts share a user envelope. */
type Part = { type?: string; text?: unknown }
type ItemMetadata = { provenance?: { type?: string } }

// 2026-12 起的 Codex 这一行不再带文件夹
const instructionsStart = /^# AGENTS\.md instructions(?: for (?:\/|[A-Za-z]:[\\/]|\\\\)[^\r\n]*)?\r?\n(?:[\t ]*\r?\n)*<INSTRUCTIONS>[\t ]*\r?\n/
const environmentStart = /^<environment_context>[\t ]*\r?\n[\t ]*<cwd>[^\r\n]+<\/cwd>/

export function codexContextStart(text: string): boolean {
  return instructionsStart.test(text) || environmentStart.test(text)
}

export function codexInput(record: Record<string, unknown>): { context: string; user: string } | undefined {
  const p = record.payload as { type?: unknown; role?: unknown; content?: Part[]; internal_chat_message_metadata_passthrough?: {
    content_item_kinds?: unknown[]; content_item_metadata?: ItemMetadata[]
  } } | null | undefined
  if (record.type !== 'response_item' || p?.type !== 'message' || p.role !== 'user' || !Array.isArray(p.content)) return
  const kinds = p.internal_chat_message_metadata_passthrough?.content_item_kinds
  const sources = p.internal_chat_message_metadata_passthrough?.content_item_metadata
  if (!Array.isArray(kinds) || !Array.isArray(sources) || p.content.length !== kinds.length || kinds.length !== sources.length) return
  const context: string[] = [], user: string[] = []
  for (const [i, part] of p.content.entries()) {
    const source = sources[i]?.provenance?.type, kind = kinds[i]
    if (kind === 'user.image' && source === 'user' && part?.type === 'input_image') continue
    if (part?.type !== 'input_text' || typeof part.text !== 'string') return
    if (kind === 'user.text' && source === 'user') user.push(part.text)
    else if (kind === 'agents_md.instructions' && source === 'agents_md' && instructionsStart.test(part.text)
      && /\r?\n<\/INSTRUCTIONS>\s*$/.test(part.text)) context.push(part.text)
    else if (kind === 'environments.environment_context' && source === 'harness'
      && /^<environment_context>[\s\S]*\r?\n<\/environment_context>\s*$/.test(part.text)) context.push(part.text)
    else return
  }
  return { context: context.join('\n'), user: user.join('\n').trim() }
}

/** Old projections lost part provenance. Only remove a complete wrapper at the start.
 * An ellipsis in an unclosed wrapper is the old activity length cap, with no recoverable task. */
export function legacyCodexTask(text: string): string {
  let rest = text
  for (const [start, end] of [
    [instructionsStart, /^<\/INSTRUCTIONS>[\t ]*\r?$/m],
    [environmentStart, /^<\/environment_context>[\t ]*\r?$/m],
  ] as const) {
    if (!start.test(rest)) continue
    const close = end.exec(rest)
    if (!close) return rest.endsWith('…') ? '' : rest
    rest = rest.slice(close.index + close[0].length).trimStart()
  }
  return rest
}

const FILES_HEAD = /^\s*# Files mentioned by the user:[^\n]*\n([\s\S]*?)\n## My request[^\n]*(?:\n([\s\S]*))?$/
const IMAGE_TAG = /<image name=(\[Image #\d+\])[^>]*>\s*<\/image>/g
/**
 * 给人看的那句话。Codex 把贴的图写成 `<image name=[Image #1] path=…></image>`,把附件写成一段英文清单(文件路径、给模型的提醒),
 * 都塞在主人那句话里。这里只留主人写的话:图留「[Image #1]」,别的附件在最后写一行文件名。不是这两种样子的原样返回。
 */
export function codexSpokenWords(text: string): string {
  const listed = FILES_HEAD.exec(text)
  const marks = [...text.matchAll(IMAGE_TAG)].map(m => m[1]!)
  if (!listed && !marks.length) return text
  const said = (listed ? listed[2] ?? '' : text).replace(IMAGE_TAG, '').trim()
  const files = [...(listed?.[1] ?? '').matchAll(/^## (.+?): (?:[/~]|[A-Za-z]:\\)/gm)].map(m => m[1]!)
    .filter(name => !marks.length || !/\.(?:png|jpe?g|gif|webp)$/i.test(name))
  const lead = [...new Set(marks)].filter(mark => !said.includes(mark)).join(' ')
  return [[lead, said].filter(Boolean).join(' '), files.length ? `附件：${files.join('、')}` : ''].filter(Boolean).join('\n\n')
}
