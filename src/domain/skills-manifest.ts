/**
 * skills-manifest — pure rules for the owner's sovereign skill vault (2026-12-06).
 *
 * A "skill" is a directory with a `SKILL.md` (YAML frontmatter `name` / `description`
 * + a markdown body) and optional helper files. The same SKILL.md runs under any
 * harness that reads `~/.agents/skills` / `~/.claude/skills`; what makes a copy
 * vendor-locked is sync metadata a hosted product stamps into the frontmatter
 * (account / org ids, OAuth tokens, "synced from" markers). Those keys are flagged
 * here and stripped on import, so the vault copy belongs to the owner, not to an account.
 *
 * Pure: zero node / bun built-ins, zero I/O. The frontmatter reader is a deliberately
 * small line parser (top-level `key: value`, quoted scalars, `|` / `>` blocks) — enough
 * for `name` / `description`; it never rewrites anything it doesn't strip.
 */

/** Directory-name rule for a skill in the vault (also its name in every harness target). */
export const SKILL_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/

export function isValidSkillSlug(slug: string): boolean {
  return typeof slug === 'string' && SKILL_SLUG_RE.test(slug)
}

/** Frontmatter keys that tie a skill to a vendor account; stripped by sanitizeSkillMarkdown. */
export const VENDOR_LOCKIN_KEYS = ['accountUuid', 'organizationUuid', 'oauthToken', 'syncedFrom'] as const

/** Any frontmatter line carrying this marker (comment or value) is vendor sync residue. */
const SYNCED_MARKER_RE = /@synced\b/i

/** `accountUuid`, `account_uuid`, `Account-UUID` all name the same key. */
function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[_-]/g, '')
}
const LOCKIN_BY_NORMALIZED = new Map<string, string>(VENDOR_LOCKIN_KEYS.map(k => [normalizeKey(k), k]))

export interface SkillFrontmatter {
  name?: string
  description?: string
  hasVendorLockIn: boolean
  /** e.g. `key:accountUuid`, `marker:@synced` — deduplicated, in order of appearance. */
  lockInReasons: string[]
}

interface FrontmatterBlock {
  /** Everything up to and including the opening `---` line (BOM included). */
  head: string
  /** Frontmatter lines, each with its own line ending. */
  lines: string[]
  /** The closing `---` line and the entire body, untouched. */
  tail: string
}

function stripEol(line: string): string {
  return line.replace(/\r?\n$/, '')
}

function splitLinesKeepEol(text: string): string[] {
  const out: string[] = []
  let start = 0
  while (start < text.length) {
    const nl = text.indexOf('\n', start)
    if (nl === -1) { out.push(text.slice(start)); break }
    out.push(text.slice(start, nl + 1))
    start = nl + 1
  }
  return out
}

/** Frontmatter only counts at the very top of the file and only when it is closed. */
function locateFrontmatter(markdown: string): FrontmatterBlock | null {
  const bom = markdown.charCodeAt(0) === 0xfeff ? 1 : 0
  const open = /^---[ \t]*\r?\n/.exec(markdown.slice(bom))
  if (!open) return null
  const bodyStart = bom + open[0].length
  const lines: string[] = []
  let offset = bodyStart
  for (const line of splitLinesKeepEol(markdown.slice(bodyStart))) {
    const text = stripEol(line).trimEnd()
    if (text === '---' || text === '...') {
      return { head: markdown.slice(0, bodyStart), lines, tail: markdown.slice(offset) }
    }
    lines.push(line)
    offset += line.length
  }
  return null
}

const KEY_LINE_RE = /^([ \t]*)(["']?)([A-Za-z0-9_.-]+)\2[ \t]*:(?:[ \t]+(.*))?$/

interface KeyLine { indent: number; key: string; value: string }

function parseKeyLine(text: string): KeyLine | null {
  const m = KEY_LINE_RE.exec(text)
  if (!m) return null
  return { indent: (m[1] ?? '').length, key: m[3] ?? '', value: (m[4] ?? '').trim() }
}

function indentOf(text: string): number {
  return /^[ \t]*/.exec(text)?.[0].length ?? 0
}

function isBlank(text: string): boolean {
  return text.trim() === ''
}

/** Is `text` a child (nested / continuation) line of a key line at `keyIndent` with value `value`? */
function isChildLine(text: string, keyIndent: number, value: string): boolean {
  if (isBlank(text)) return false
  const indent = indentOf(text)
  if (indent > keyIndent) return true
  // `key:` followed by a same-indent YAML sequence (`- a`) also belongs to the key.
  return value === '' && indent === keyIndent && /^-(\s|$)/.test(text.slice(indent))
}

/** Index one past the last child line of the key line at `i` (blank lines inside the block go with it). */
function blockEnd(lines: string[], i: number, keyIndent: number, value: string): number {
  let end = i + 1
  let j = i + 1
  while (j < lines.length) {
    const text = stripEol(lines[j] ?? '')
    if (isBlank(text)) { j++; continue }
    if (!isChildLine(text, keyIndent, value)) break
    j++
    end = j
  }
  return end
}

interface Scan { block: FrontmatterBlock | null; drop: boolean[]; reasons: string[] }

function scanFrontmatter(markdown: string): Scan {
  const block = locateFrontmatter(markdown)
  if (!block) return { block: null, drop: [], reasons: [] }
  const drop = block.lines.map(() => false)
  const reasons: string[] = []
  const addReason = (r: string): void => { if (!reasons.includes(r)) reasons.push(r) }
  let i = 0
  while (i < block.lines.length) {
    const text = stripEol(block.lines[i] ?? '')
    const kl = parseKeyLine(text)
    const lockKey = kl ? LOCKIN_BY_NORMALIZED.get(normalizeKey(kl.key)) : undefined
    const marker = SYNCED_MARKER_RE.test(text)
    if (!lockKey && !marker) { i++; continue }
    if (lockKey) addReason(`key:${lockKey}`)
    if (marker) addReason('marker:@synced')
    const end = kl ? blockEnd(block.lines, i, kl.indent, kl.value) : i + 1
    for (let j = i; j < end; j++) drop[j] = true
    i = end
  }
  return { block, drop, reasons }
}

function unquoteDouble(s: string): string {
  return s.replace(/\\(["\\/nt])/g, (_m, c: string) => (c === 'n' ? '\n' : c === 't' ? '\t' : c))
}

/** Read the scalar value of the top-level key line at `i`. */
function readTopLevelScalar(lines: string[], i: number, value: string): string | undefined {
  const following: string[] = []
  for (let j = i + 1; j < lines.length; j++) {
    const text = stripEol(lines[j] ?? '')
    if (!isBlank(text) && indentOf(text) === 0) break
    following.push(text)
  }
  while (following.length > 0 && isBlank(following[following.length - 1] ?? '')) following.pop()

  if (value.startsWith('"') || value.startsWith("'")) {
    const q = value[0]
    const joined = [value, ...following.map(l => l.trim())].join(' ')
    const inner = joined.slice(1)
    if (q === '"') {
      const close = /(^|[^\\])(\\\\)*"/.exec(inner)
      const raw = close ? inner.slice(0, close.index + close[0].length - 1) : inner
      return unquoteDouble(raw)
    }
    let out = ''
    for (let k = 0; k < inner.length; k++) {
      const ch = inner[k]
      if (ch === "'") {
        if (inner[k + 1] === "'") { out += "'"; k++; continue }
        break
      }
      out += ch
    }
    return out
  }

  const blockScalar = /^([|>])[+-]?[0-9]?[ \t]*(#.*)?$/.exec(value)
  if (blockScalar) {
    const nonBlank = following.filter(l => !isBlank(l))
    const base = nonBlank.length > 0 ? Math.min(...nonBlank.map(indentOf)) : 0
    const body = following.map(l => (isBlank(l) ? '' : l.slice(base)))
    if (blockScalar[1] === '|') return body.join('\n').trimEnd() || undefined
    // Folded: single newlines become spaces, blank lines become newlines.
    let out = ''
    for (const l of body) {
      if (l === '') out += '\n'
      else out += out === '' || out.endsWith('\n') ? l : ` ${l}`
    }
    return out.trim() || undefined
  }

  const plain = [value.replace(/[ \t]+#.*$/, ''), ...following.filter(l => !isBlank(l)).map(l => l.trim())]
    .filter(s => s !== '')
    .join(' ')
    .trim()
  return plain === '' ? undefined : plain
}

/** Parse the `--- … ---` frontmatter at the top of a SKILL.md. No frontmatter ⇒ no name / description, no lock-in. */
export function parseSkillFrontmatter(markdown: string): SkillFrontmatter {
  const { block, reasons } = scanFrontmatter(markdown)
  const out: SkillFrontmatter = { hasVendorLockIn: reasons.length > 0, lockInReasons: reasons }
  if (!block) return out
  for (let i = 0; i < block.lines.length; i++) {
    const kl = parseKeyLine(stripEol(block.lines[i] ?? ''))
    if (!kl || kl.indent !== 0) continue
    if (kl.key === 'name' && out.name === undefined) {
      const v = readTopLevelScalar(block.lines, i, kl.value)
      if (v !== undefined) out.name = v
    } else if (kl.key === 'description' && out.description === undefined) {
      const v = readTopLevelScalar(block.lines, i, kl.value)
      if (v !== undefined) out.description = v
    }
  }
  return out
}

/**
 * Remove vendor lock-in key lines (with their nested / continuation lines) and `@synced`
 * lines from the frontmatter. Every other byte — other frontmatter fields, line endings,
 * the closing fence and the whole body — is returned unchanged. Nothing to strip ⇒ the
 * input string itself.
 */
export function sanitizeSkillMarkdown(markdown: string): string {
  const { block, drop } = scanFrontmatter(markdown)
  if (!block || !drop.some(Boolean)) return markdown
  return block.head + block.lines.filter((_l, i) => !drop[i]).join('') + block.tail
}

/** File names that never enter (or leave) the vault as skill content. */
export const FORBIDDEN_SKILL_FILES = ['.env', '.DS_Store', '.wcc-managed-skill.json'] as const

/**
 * - `ok`     — normal skill content
 * - `skip`   — OS / tool residue (`.DS_Store`, the materializer's own marker): silently left out
 * - `secret` — looks like a credential (`.env*`, `*.pem`, `*.key`, ssh private keys): refuse the import
 * - `unsafe` — absolute path or `..` traversal: refuse
 */
export type SkillFileClass = 'ok' | 'skip' | 'secret' | 'unsafe'

const SKIP_BASENAMES = new Set(['.ds_store', '.wcc-managed-skill.json'])
const SECRET_BASENAMES = new Set(['.env', 'id_rsa', 'id_ed25519', 'id_ecdsa', 'id_dsa'])

export function classifySkillFile(relPath: string): SkillFileClass {
  const p = relPath.replace(/\\/g, '/')
  if (p === '' || p.includes('\0')) return 'unsafe'
  if (p.startsWith('/') || /^[A-Za-z]:/.test(p)) return 'unsafe'
  const segs = p.split('/').filter(s => s !== '' && s !== '.')
  if (segs.length === 0 || segs.some(s => s === '..')) return 'unsafe'
  const base = (segs[segs.length - 1] ?? '').toLowerCase()
  if (SKIP_BASENAMES.has(base)) return 'skip'
  if (SECRET_BASENAMES.has(base) || base.startsWith('.env.') || base.endsWith('.pem') || base.endsWith('.key')) return 'secret'
  return 'ok'
}

export function isForbiddenSkillFile(relPath: string): boolean {
  return classifySkillFile(relPath) !== 'ok'
}
