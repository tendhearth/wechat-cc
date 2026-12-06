import { afterEach, describe, expect, it } from 'vitest'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MANAGED_MARKER_FILE, SKILLS_DIRNAME, SkillVaultError, createFsSkillsVault, hashSkillFiles } from './fs-skills-vault'

const temps: string[] = []
function tmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix))
  temps.push(d)
  return d
}
afterEach(() => { for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true }) })

const LOCKED_MD = '---\nname: PDF Tools\ndescription: Work with PDFs\naccountUuid: acc-1\noauthToken: tok\n# @synced from vendor\n---\n# PDF\n\nBody stays.\n'

function makeSkill(root: string, dirName: string, files: Record<string, string> = {}): string {
  const dir = join(root, dirName)
  mkdirSync(dir, { recursive: true })
  const all = { 'SKILL.md': `---\nname: ${dirName}\ndescription: about ${dirName}\n---\nbody\n`, ...files }
  for (const [rel, content] of Object.entries(all)) {
    mkdirSync(join(dir, rel, '..'), { recursive: true })
    writeFileSync(join(dir, rel), content)
  }
  return dir
}

function expectVaultError(fn: () => unknown, code: string): void {
  try { fn() } catch (err) {
    expect(err).toBeInstanceOf(SkillVaultError)
    expect((err as SkillVaultError).code).toBe(code)
    return
  }
  throw new Error(`expected SkillVaultError ${code}`)
}

describe('fs skills vault: import / list / remove', () => {
  it('imports into <stateDir>/skills/<slug>, sanitizing vendor lock-in and keeping the body', () => {
    const state = tmp('vault-state-')
    const src = makeSkill(tmp('vault-src-'), 'PDF-Tools', { 'SKILL.md': LOCKED_MD, 'scripts/run.sh': '#!/bin/sh\necho hi\n', '.DS_Store': 'junk' })
    if (process.platform !== 'win32') chmodSync(join(src, 'scripts', 'run.sh'), 0o755)
    const vault = createFsSkillsVault(state)
    const info = vault.importSkill({ sourceDir: src })
    expect(info.slug).toBe('pdf-tools')
    expect(info.name).toBe('PDF Tools')
    expect(info.description).toBe('Work with PDFs')
    expect(info.filesCount).toBe(2) // SKILL.md + scripts/run.sh; .DS_Store skipped
    expect(info.sha256).toMatch(/^[0-9a-f]{64}$/)
    const dest = join(state, SKILLS_DIRNAME, 'pdf-tools')
    const md = readFileSync(join(dest, 'SKILL.md'), 'utf8')
    expect(md).toBe('---\nname: PDF Tools\ndescription: Work with PDFs\n---\n# PDF\n\nBody stays.\n')
    expect(existsSync(join(dest, '.DS_Store'))).toBe(false)
    if (process.platform !== 'win32') expect(statSync(join(dest, 'scripts', 'run.sh')).mode & 0o111).not.toBe(0)
    expect(vault.listSkills()).toEqual([info])
    // no staging residue
    expect(readdirSync(join(state, SKILLS_DIRNAME))).toEqual(['pdf-tools'])
  })

  it('keeps vendor frontmatter verbatim with sanitize: false', () => {
    const state = tmp('vault-state-')
    const src = makeSkill(tmp('vault-src-'), 'locked', { 'SKILL.md': LOCKED_MD })
    createFsSkillsVault(state).importSkill({ sourceDir: src, sanitize: false })
    expect(readFileSync(join(state, SKILLS_DIRNAME, 'locked', 'SKILL.md'), 'utf8')).toBe(LOCKED_MD)
  })

  it('validates slugs and requires SKILL.md', () => {
    const state = tmp('vault-state-')
    const root = tmp('vault-src-')
    const vault = createFsSkillsVault(state)
    expectVaultError(() => vault.importSkill({ sourceDir: makeSkill(root, 'Bad Name') }), 'invalid_slug')
    expectVaultError(() => vault.importSkill({ sourceDir: makeSkill(root, 'ok'), slug: '../evil' }), 'invalid_slug')
    const noMd = join(root, 'nomd')
    mkdirSync(noMd)
    writeFileSync(join(noMd, 'README.md'), 'x')
    expectVaultError(() => vault.importSkill({ sourceDir: noMd }), 'missing_skill_md')
    expectVaultError(() => vault.importSkill({ sourceDir: join(root, 'missing') }), 'source_missing')
    expect(vault.importSkill({ sourceDir: makeSkill(root, 'Bad Name2'), slug: 'renamed' }).slug).toBe('renamed')
  })

  it('refuses secret files explicitly and leaves the vault untouched', () => {
    const state = tmp('vault-state-')
    const root = tmp('vault-src-')
    const vault = createFsSkillsVault(state)
    for (const [i, secret] of ['.env', '.env.local', 'certs/server.pem', 'tls.key', 'id_rsa', 'deep/.ssh/id_ed25519'].entries()) {
      expectVaultError(() => vault.importSkill({ sourceDir: makeSkill(root, `s${i}`, { [secret]: 'SECRET' }) }), 'secret_file')
    }
    expect(vault.listSkills()).toEqual([])
    expect(existsSync(join(state, SKILLS_DIRNAME, 's0'))).toBe(false)
  })

  it.skipIf(process.platform === 'win32')('refuses symlinks inside the skill and a symlinked skill dir', () => {
    const state = tmp('vault-state-')
    const root = tmp('vault-src-')
    const outside = join(root, 'outside.txt')
    writeFileSync(outside, 'private')
    const src = makeSkill(root, 'linky')
    symlinkSync(outside, join(src, 'leak.txt'))
    const vault = createFsSkillsVault(state)
    expectVaultError(() => vault.importSkill({ sourceDir: src }), 'symlink')
    const real = makeSkill(root, 'real')
    symlinkSync(real, join(root, 'alias'))
    expectVaultError(() => vault.importSkill({ sourceDir: join(root, 'alias') }), 'symlink')
    expect(vault.listSkills()).toEqual([])
  })

  it('refuses to replace an existing slug unless overwrite, and overwrite drops stale files', () => {
    const state = tmp('vault-state-')
    const root = tmp('vault-src-')
    const vault = createFsSkillsVault(state)
    vault.importSkill({ sourceDir: makeSkill(root, 'dup', { 'old.md': 'old' }) })
    const v2 = makeSkill(join(root, 'v2'), 'dup', { 'new.md': 'new' })
    expectVaultError(() => vault.importSkill({ sourceDir: v2 }), 'already_exists')
    const info = vault.importSkill({ sourceDir: v2, overwrite: true })
    const dest = join(state, SKILLS_DIRNAME, 'dup')
    expect(existsSync(join(dest, 'old.md'))).toBe(false)
    expect(readFileSync(join(dest, 'new.md'), 'utf8')).toBe('new')
    expect(info.filesCount).toBe(2)
    expect(readdirSync(join(state, SKILLS_DIRNAME))).toEqual(['dup'])
  })

  it('hash is deterministic, content- and path-sensitive, and independent of import location', () => {
    const root = tmp('vault-src-')
    const a = createFsSkillsVault(tmp('vault-a-')).importSkill({ sourceDir: makeSkill(join(root, 'a'), 'same', { 'x/y.md': 'Y' }) })
    const b = createFsSkillsVault(tmp('vault-b-')).importSkill({ sourceDir: makeSkill(join(root, 'b'), 'same', { 'x/y.md': 'Y' }) })
    expect(a.sha256).toBe(b.sha256)
    const c = createFsSkillsVault(tmp('vault-c-')).importSkill({ sourceDir: makeSkill(join(root, 'c'), 'same', { 'x/y.md': 'Z' }) })
    expect(c.sha256).not.toBe(a.sha256)
    const enc = (s: string) => new TextEncoder().encode(s)
    expect(hashSkillFiles([{ rel: 'b', data: enc('1') }, { rel: 'a', data: enc('2') }]))
      .toBe(hashSkillFiles([{ rel: 'a', data: enc('2') }, { rel: 'b', data: enc('1') }]))
    expect(hashSkillFiles([{ rel: 'ab', data: enc('c') }])).not.toBe(hashSkillFiles([{ rel: 'a', data: enc('bc') }]))
  })

  it('lists sorted by slug, skips malformed entries, and removes by slug', () => {
    const state = tmp('vault-state-')
    const root = tmp('vault-src-')
    const vault = createFsSkillsVault(state)
    expect(vault.listSkills()).toEqual([])
    for (const s of ['zeta', 'alpha', 'mid']) vault.importSkill({ sourceDir: makeSkill(root, s) })
    mkdirSync(join(state, SKILLS_DIRNAME, 'no-skill-md'))
    mkdirSync(join(state, SKILLS_DIRNAME, 'Not_A_Slug'))
    writeFileSync(join(state, SKILLS_DIRNAME, 'Not_A_Slug', 'SKILL.md'), 'x')
    expect(vault.listSkills().map(s => s.slug)).toEqual(['alpha', 'mid', 'zeta'])
    expect(vault.listSkills()[0]).toMatchObject({ name: 'alpha', description: 'about alpha', filesCount: 1 })
    expect(vault.removeSkill('mid')).toBe(true)
    expect(vault.removeSkill('mid')).toBe(false)
    expectVaultError(() => vault.removeSkill('../x'), 'invalid_slug')
    expect(vault.listSkills().map(s => s.slug)).toEqual(['alpha', 'zeta'])
  })
})

describe('fs skills vault: materializeToTargets', () => {
  const fixedNow = () => new Date('2026-12-06T00:00:00.000Z')

  function setup() {
    const state = tmp('vault-state-')
    const root = tmp('vault-src-')
    const vault = createFsSkillsVault(state, { now: fixedNow })
    return { state, root, vault }
  }

  it('creates the target, writes skills + marker, and is idempotent', () => {
    const { root, vault } = setup()
    const info = vault.importSkill({ sourceDir: makeSkill(root, 'pdf', { 'ref/a.md': 'A' }) })
    const target = join(tmp('harness-'), 'nested', 'skills')
    const [r] = vault.materializeToTargets([target])
    expect(r).toEqual({ targetDir: target, synced: ['pdf'], pruned: [], skippedUnmanaged: [] })
    expect(readFileSync(join(target, 'pdf', 'ref', 'a.md'), 'utf8')).toBe('A')
    const marker = JSON.parse(readFileSync(join(target, 'pdf', MANAGED_MARKER_FILE), 'utf8'))
    expect(marker).toEqual({ v: 1, managedBy: 'tendhearth-cc', slug: 'pdf', sha256: info.sha256, syncedAt: '2026-12-06T00:00:00.000Z' })
    expect(vault.materializeToTargets([target])[0]).toEqual({ targetDir: target, synced: ['pdf'], pruned: [], skippedUnmanaged: [] })
    expect(readdirSync(target)).toEqual(['pdf']) // no staging / trash residue
  })

  it('never overwrites or deletes an unmanaged directory with the same slug', () => {
    const { root, vault } = setup()
    vault.importSkill({ sourceDir: makeSkill(root, 'pdf') })
    vault.importSkill({ sourceDir: makeSkill(root, 'other') })
    const target = tmp('harness-')
    mkdirSync(join(target, 'pdf'))
    writeFileSync(join(target, 'pdf', 'SKILL.md'), 'OWNER COPY')
    mkdirSync(join(target, 'foreign'))
    writeFileSync(join(target, 'foreign', MANAGED_MARKER_FILE), JSON.stringify({ managedBy: 'someone-else', slug: 'foreign' }))
    const [r] = vault.materializeToTargets([target])
    expect(r!.synced).toEqual(['other'])
    expect(r!.skippedUnmanaged).toEqual(['pdf'])
    expect(r!.pruned).toEqual([])
    expect(readFileSync(join(target, 'pdf', 'SKILL.md'), 'utf8')).toBe('OWNER COPY')
    expect(existsSync(join(target, 'foreign'))).toBe(true)
  })

  it.skipIf(process.platform === 'win32')('treats a symlinked target entry as unmanaged', () => {
    const { root, vault } = setup()
    vault.importSkill({ sourceDir: makeSkill(root, 'pdf') })
    const target = tmp('harness-')
    const elsewhere = makeSkill(tmp('dotfiles-'), 'pdf', { 'SKILL.md': 'DOTFILES' })
    symlinkSync(elsewhere, join(target, 'pdf'))
    expect(vault.materializeToTargets([target])[0]!.skippedUnmanaged).toEqual(['pdf'])
    expect(readFileSync(join(elsewhere, 'SKILL.md'), 'utf8')).toBe('DOTFILES')
  })

  it('refreshes managed copies (stale files removed) and prunes managed skills gone from the vault', () => {
    const { root, vault } = setup()
    vault.importSkill({ sourceDir: makeSkill(root, 'keep', { 'old.md': 'old' }) })
    vault.importSkill({ sourceDir: makeSkill(root, 'gone') })
    const target = tmp('harness-')
    vault.materializeToTargets([target])
    expect(existsSync(join(target, 'gone', 'SKILL.md'))).toBe(true)

    vault.importSkill({ sourceDir: makeSkill(join(root, 'v2'), 'keep', { 'new.md': 'new' }), overwrite: true })
    vault.removeSkill('gone')
    mkdirSync(join(target, 'mine'))
    writeFileSync(join(target, 'mine', 'SKILL.md'), 'owner')
    const [r] = vault.materializeToTargets([target])
    expect(r).toEqual({ targetDir: target, synced: ['keep'], pruned: ['gone'], skippedUnmanaged: [] })
    expect(existsSync(join(target, 'gone'))).toBe(false)
    expect(existsSync(join(target, 'keep', 'old.md'))).toBe(false)
    expect(readFileSync(join(target, 'keep', 'new.md'), 'utf8')).toBe('new')
    expect(readFileSync(join(target, 'mine', 'SKILL.md'), 'utf8')).toBe('owner')
  })

  it('handles several targets (deduplicated) and refuses the vault itself', () => {
    const { state, root, vault } = setup()
    vault.importSkill({ sourceDir: makeSkill(root, 'pdf') })
    const a = tmp('harness-a-'), b = tmp('harness-b-')
    const results = vault.materializeToTargets([a, b, a])
    expect(results.map(r => r.targetDir)).toEqual([a, b])
    expect(results.every(r => r.synced.join() === 'pdf')).toBe(true)
    expectVaultError(() => vault.materializeToTargets([join(state, SKILLS_DIRNAME)]), 'bad_target')
    expectVaultError(() => vault.materializeToTargets([state]), 'bad_target')
  })

  it('materializes nothing from an empty vault but still prunes', () => {
    const { root, vault } = setup()
    vault.importSkill({ sourceDir: makeSkill(root, 'pdf') })
    const target = tmp('harness-')
    vault.materializeToTargets([target])
    vault.removeSkill('pdf')
    expect(vault.materializeToTargets([target])[0]).toEqual({ targetDir: target, synced: [], pruned: ['pdf'], skippedUnmanaged: [] })
    expect(readdirSync(target)).toEqual([])
  })
})
