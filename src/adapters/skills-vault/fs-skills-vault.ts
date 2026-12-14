/**
 * fs-skills-vault — the sovereign SKILL.md vault on disk (2026-12-06).
 *
 * Canonical store: `<stateDir>/skills/<slug>/` (must hold `SKILL.md`). Because it sits in the
 * state dir it is part of `backup create` and of sealed continuity bundles (lib/backup DIR_COPIES),
 * so the owner's skills follow them from Hub to Hub instead of living in one vendor account.
 *
 * Import is strict: no symlinks (a link could pull files from anywhere on the machine into
 * a bundle that leaves it), no secret-looking files (`.env*`, `*.pem`, `*.key`, ssh keys —
 * refused, not silently dropped, so the owner knows), OS residue (`.DS_Store`, our own marker,
 * `.git/`) skipped. SKILL.md is sanitized of vendor lock-in frontmatter unless `sanitize: false`.
 *
 * Materialize mirrors the vault into harness dirs (`~/.agents/skills`, `~/.claude/skills`, …).
 * Every copy it writes carries `.wcc-managed-skill.json`; a directory without that marker is the
 * owner's own and is never overwritten or deleted. Each skill is written into a staging dir next
 * to its destination and swapped in by rename, so a crash never leaves a half-written skill.
 */
import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { classifySkillFile, isValidSkillSlug, parseSkillFrontmatter, sanitizeSkillMarkdown } from '../../domain/skills-manifest'
import { writeJsonAtomic } from '../../lib/json-file'
import { readJsonFile } from '../../lib/read-json-file'
import type { ImportSkillOpts, MaterializeTargetResult, SkillsVaultPort, VaultSkillInfo } from '../../ports/skills-vault'

export const SKILLS_DIRNAME = 'skills'
export const MANAGED_MARKER_FILE = '.wcc-managed-skill.json'
export const MANAGED_BY = 'tendhearth-cc'
const SKILL_FILE = 'SKILL.md'
/** Directories never copied as skill content (VCS metadata can carry credentials in remote URLs). */
const SKIP_DIRS = new Set(['.git'])

export interface ManagedSkillMarker {
  v: 1
  managedBy: typeof MANAGED_BY
  slug: string
  sha256: string
  syncedAt: string
}

export type SkillVaultErrorCode =
  | 'invalid_slug' | 'source_missing' | 'not_a_directory' | 'symlink' | 'missing_skill_md'
  | 'secret_file' | 'unsafe_path' | 'unsupported_file' | 'already_exists' | 'bad_target'

export class SkillVaultError extends Error {
  constructor(readonly code: SkillVaultErrorCode, message: string) {
    super(message)
    this.name = 'SkillVaultError'
  }
}

interface SkillFile { rel: string; data: Buffer; mode: number }
interface LoadedSkill { info: VaultSkillInfo; files: SkillFile[] }

function byRel(a: SkillFile, b: SkillFile): number {
  return a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0
}

function pathExists(p: string): boolean {
  try { lstatSync(p); return true } catch { return false }
}

/** Walk a skill directory: refuse symlinks / secrets / unsafe names, skip residue. Sorted by relPath ('/'-separated). */
function collectSkillFiles(root: string): SkillFile[] {
  const out: SkillFile[] = []
  const walk = (dir: string, relDir: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const abs = join(dir, name)
      const rel = relDir === '' ? name : `${relDir}/${name}`
      const st = lstatSync(abs)
      if (st.isSymbolicLink()) throw new SkillVaultError('symlink', `refusing symlink in skill: ${rel}`)
      const cls = classifySkillFile(rel)
      if (cls === 'unsafe') throw new SkillVaultError('unsafe_path', `refusing unsafe path in skill: ${rel}`)
      if (cls === 'secret') throw new SkillVaultError('secret_file', `refusing secret-looking file in skill: ${rel} (remove it from the skill first)`)
      if (cls === 'skip') continue
      if (st.isDirectory()) {
        if (!SKIP_DIRS.has(name)) walk(abs, rel)
        continue
      }
      if (!st.isFile()) throw new SkillVaultError('unsupported_file', `refusing non-regular file in skill: ${rel}`)
      out.push({ rel, data: readFileSync(abs), mode: st.mode & 0o777 })
    }
  }
  walk(root, '')
  return out.sort(byRel)
}

/** Deterministic SHA-256: files sorted by relPath, each framed as `relPath \0 byteLength \0 content`. */
export function hashSkillFiles(files: ReadonlyArray<{ rel: string; data: Uint8Array }>): string {
  const h = createHash('sha256')
  for (const f of [...files].sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0))) {
    h.update(f.rel, 'utf8')
    h.update('\0')
    h.update(String(f.data.length))
    h.update('\0')
    h.update(f.data)
  }
  return h.digest('hex')
}

function describeSkill(slug: string, files: SkillFile[]): VaultSkillInfo {
  const md = files.find(f => f.rel === SKILL_FILE)
  if (!md) throw new SkillVaultError('missing_skill_md', `skill ${slug} has no ${SKILL_FILE}`)
  const fm = parseSkillFrontmatter(md.data.toString('utf8'))
  return { slug, name: fm.name ?? slug, description: fm.description ?? '', filesCount: files.length, sha256: hashSkillFiles(files) }
}

function loadSkillDir(dir: string, slug: string): LoadedSkill {
  const files = collectSkillFiles(dir)
  return { info: describeSkill(slug, files), files }
}

function writeTree(dir: string, files: SkillFile[]): void {
  mkdirSync(dir, { recursive: true })
  for (const f of files) {
    const p = join(dir, ...f.rel.split('/'))
    mkdirSync(dirname(p), { recursive: true })
    const mode = f.mode | 0o600
    writeFileSync(p, f.data, { mode })
    if (process.platform !== 'win32') chmodSync(p, mode)   // keep scripts executable regardless of umask
  }
}

function scratchName(kind: 'staging' | 'trash', slug: string): string {
  return `.wcc-${kind}-${slug}-${process.pid}-${randomBytes(4).toString('hex')}`
}

/** Replace `dest` with `staging` by rename; the old copy is moved aside first and restored if the swap fails. */
function swapInto(staging: string, dest: string): void {
  let trash: string | null = null
  if (pathExists(dest)) {
    trash = join(dirname(dest), scratchName('trash', basename(dest)))
    renameSync(dest, trash)
  }
  try {
    renameSync(staging, dest)
  } catch (err) {
    if (trash) renameSync(trash, dest)
    throw err
  }
  if (trash) rmSync(trash, { recursive: true, force: true })
}

function readMarker(dir: string): Partial<ManagedSkillMarker> | null {
  const p = join(dir, MANAGED_MARKER_FILE)
  try {
    if (!lstatSync(p).isFile()) return null
    const raw = readJsonFile<unknown>(p)
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Partial<ManagedSkillMarker>) : null
  } catch {
    return null
  }
}

type TargetEntryState = 'absent' | 'managed' | 'unmanaged'

function targetEntryState(p: string): TargetEntryState {
  let st
  try { st = lstatSync(p) } catch { return 'absent' }
  if (st.isSymbolicLink() || !st.isDirectory()) return 'unmanaged'
  return readMarker(p)?.managedBy === MANAGED_BY ? 'managed' : 'unmanaged'
}

export interface FsSkillsVaultOptions {
  /** Only for tests: clock for the marker's `syncedAt`. */
  now?: () => Date
}

export function createFsSkillsVault(stateDir: string, opts: FsSkillsVaultOptions = {}): SkillsVaultPort {
  const vaultRoot = resolve(stateDir, SKILLS_DIRNAME)
  const now = opts.now ?? (() => new Date())

  /** Well-formed vault skills only: an entry with no SKILL.md, a symlink or a secret is not listed and never materialized. */
  function loadVault(): LoadedSkill[] {
    let names: string[]
    try { names = readdirSync(vaultRoot) } catch { return [] }
    const out: LoadedSkill[] = []
    for (const name of names) {
      if (!isValidSkillSlug(name)) continue
      const dir = join(vaultRoot, name)
      try {
        const st = lstatSync(dir)
        if (st.isSymbolicLink() || !st.isDirectory()) continue
        out.push(loadSkillDir(dir, name))
      } catch {
        continue
      }
    }
    return out.sort((a, b) => (a.info.slug < b.info.slug ? -1 : a.info.slug > b.info.slug ? 1 : 0))
  }

  function requireSlug(slug: string): string {
    if (!isValidSkillSlug(slug)) throw new SkillVaultError('invalid_slug', `invalid skill slug ${JSON.stringify(slug)} (lowercase letters, digits, _ and -, starting with a letter or digit, ≤ 64 chars)`)
    return slug
  }

  function importSkill(o: ImportSkillOpts): VaultSkillInfo {
    const sourceDir = resolve(o.sourceDir)
    let st
    try { st = lstatSync(sourceDir) } catch { throw new SkillVaultError('source_missing', `skill directory not found: ${sourceDir}`) }
    if (st.isSymbolicLink()) throw new SkillVaultError('symlink', `refusing symlinked skill directory: ${sourceDir} (pass the real path)`)
    if (!st.isDirectory()) throw new SkillVaultError('not_a_directory', `not a directory: ${sourceDir}`)
    const slug = requireSlug(o.slug ?? basename(sourceDir).toLowerCase())

    const files = collectSkillFiles(sourceDir)
    const md = files.find(f => f.rel === SKILL_FILE)
    if (!md) throw new SkillVaultError('missing_skill_md', `no ${SKILL_FILE} in ${sourceDir}`)
    if (o.sanitize !== false) md.data = Buffer.from(sanitizeSkillMarkdown(md.data.toString('utf8')), 'utf8')

    const dest = join(vaultRoot, slug)
    if (pathExists(dest) && o.overwrite !== true) throw new SkillVaultError('already_exists', `skill ${slug} is already in the vault (use overwrite to replace it)`)
    mkdirSync(vaultRoot, { recursive: true, mode: 0o700 })
    const staging = join(vaultRoot, scratchName('staging', slug))
    try {
      writeTree(staging, files)
      swapInto(staging, dest)
    } finally {
      rmSync(staging, { recursive: true, force: true })
    }
    return loadSkillDir(dest, slug).info
  }

  function removeSkill(slug: string): boolean {
    const dir = join(vaultRoot, requireSlug(slug))
    if (!pathExists(dir)) return false
    rmSync(dir, { recursive: true, force: true })
    return true
  }

  function materializeOne(targetDir: string, skills: LoadedSkill[]): MaterializeTargetResult {
    const result: MaterializeTargetResult = { targetDir, synced: [], pruned: [], skippedUnmanaged: [] }
    mkdirSync(targetDir, { recursive: true })
    const syncedAt = now().toISOString()
    for (const { info, files } of skills) {
      const dest = join(targetDir, info.slug)
      if (targetEntryState(dest) === 'unmanaged') { result.skippedUnmanaged.push(info.slug); continue }
      const staging = join(targetDir, scratchName('staging', info.slug))
      try {
        writeTree(staging, files)
        const marker: ManagedSkillMarker = { v: 1, managedBy: MANAGED_BY, slug: info.slug, sha256: info.sha256, syncedAt }
        writeJsonAtomic(join(staging, MANAGED_MARKER_FILE), marker, { mode: 0o644 })
        swapInto(staging, dest)
      } finally {
        rmSync(staging, { recursive: true, force: true })
      }
      result.synced.push(info.slug)
    }
    const inVault = new Set(skills.map(s => s.info.slug))
    for (const name of readdirSync(targetDir).sort()) {
      if (name.startsWith('.')) continue
      const p = join(targetDir, name)
      if (targetEntryState(p) !== 'managed') continue
      const slug = readMarker(p)?.slug
      if (typeof slug !== 'string' || inVault.has(slug)) continue
      rmSync(p, { recursive: true, force: true })
      result.pruned.push(name)
    }
    return result
  }

  function materializeToTargets(targetDirs: string[]): MaterializeTargetResult[] {
    const targets = [...new Set(targetDirs.map(t => resolve(t)))]
    const under = (child: string, parent: string): boolean => child.startsWith(parent.endsWith(sep) ? parent : parent + sep)
    for (const t of targets) {
      if (t === vaultRoot || under(t, vaultRoot) || under(vaultRoot, t)) {
        throw new SkillVaultError('bad_target', `refusing to materialize into or around the vault itself: ${t}`)
      }
    }
    const skills = loadVault()
    return targets.map(t => materializeOne(t, skills))
  }

  return {
    listSkills: () => loadVault().map(s => s.info),
    importSkill,
    removeSkill,
    materializeToTargets,
  }
}
