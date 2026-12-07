import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'citty'
import { resolveSyncTargets, runSkillsImport, runSkillsList, runSkillsRemove, runSkillsSync, skillsCmd, type SkillsCliIo } from './skills'

const temps: string[] = []
function tmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix))
  temps.push(d)
  return d
}
afterEach(() => { for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true }) })

function io(): SkillsCliIo & { out: string[]; err: string[] } {
  const out: string[] = [], err: string[] = []
  return { out, err, log: l => out.push(l), error: l => err.push(l) }
}

const LOCKED = '---\nname: PDF Tools\ndescription: Work with PDFs\naccountUuid: a-1\nsyncedFrom: vendor\n---\n# Body\n'

function skillDir(name: string, md = `---\nname: ${name}\ndescription: about ${name}\n---\nbody\n`, extra: Record<string, string> = {}): string {
  const dir = join(tmp('skills-src-'), name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'SKILL.md'), md)
  for (const [rel, c] of Object.entries(extra)) writeFileSync(join(dir, rel), c)
  return dir
}

async function subCommands(): Promise<Record<string, unknown>> {
  const sub = typeof skillsCmd.subCommands === 'function' ? await skillsCmd.subCommands() : await skillsCmd.subCommands
  return (sub ?? {}) as Record<string, unknown>
}

describe('skills CLI: command table', () => {
  it('exposes list / import / sync / remove', async () => {
    expect(Object.keys(await subCommands())).toEqual(['list', 'import', 'sync', 'remove'])
  })

  it('import parses --no-sanitize / --overwrite / --slug', async () => {
    const importCmd = (await subCommands()).import as { args: Parameters<typeof parseArgs>[1] }
    const parsed = parseArgs(['./dir', '--no-sanitize', '--overwrite', '--slug', 'x'], importCmd.args)
    expect(parsed.dir).toBe('./dir')
    expect(parsed.sanitize).toBe(false)
    expect(parsed.overwrite).toBe(true)
    expect(parsed.slug).toBe('x')
    expect(parseArgs(['./dir'], importCmd.args).sanitize).toBe(true)
  })
})

describe('skills import / list / remove', () => {
  it('imports with sanitize by default, reports what was stripped, then lists and removes', async () => {
    const state = tmp('skills-state-')
    const a = io()
    expect(await runSkillsImport({ stateDir: state, dir: skillDir('PDF', LOCKED) }, a)).toBe(0)
    expect(a.out.join('\n')).toContain('pdf')
    expect(a.out.join('\n')).toContain('key:accountUuid')
    expect(readFileSync(join(state, 'skills', 'pdf', 'SKILL.md'), 'utf8')).toBe('---\nname: PDF Tools\ndescription: Work with PDFs\n---\n# Body\n')

    const l = io()
    expect(await runSkillsList({ stateDir: state, json: true }, l)).toBe(0)
    const listed = JSON.parse(l.out[0]!)
    expect(listed.ok).toBe(true)
    expect(listed.skills).toHaveLength(1)
    expect(listed.skills[0]).toMatchObject({ slug: 'pdf', name: 'PDF Tools', description: 'Work with PDFs', filesCount: 1 })

    const human = io()
    expect(await runSkillsList({ stateDir: state }, human)).toBe(0)
    expect(human.out[0]).toContain('pdf  PDF Tools — Work with PDFs')

    const r = io()
    expect(await runSkillsRemove({ stateDir: state, slug: 'pdf', json: true }, r)).toBe(0)
    expect(JSON.parse(r.out[0]!)).toEqual({ ok: true, removed: 'pdf' })
    const again = io()
    expect(await runSkillsRemove({ stateDir: state, slug: 'pdf' }, again)).toBe(1)
    expect(again.err.join('\n')).toContain('pdf')
    const empty = io()
    expect(await runSkillsList({ stateDir: state }, empty)).toBe(0)
    expect(empty.out[0]).toContain('skills import')
  })

  it('--no-sanitize keeps the file verbatim; --slug renames; JSON shape', async () => {
    const state = tmp('skills-state-')
    const a = io()
    expect(await runSkillsImport({ stateDir: state, dir: skillDir('Locked', LOCKED), slug: 'kept', sanitize: false, json: true }, a)).toBe(0)
    const j = JSON.parse(a.out[0]!)
    expect(j.ok).toBe(true)
    expect(j.skill.slug).toBe('kept')
    expect(j.stripped).toEqual([])
    expect(j.keptLockIn).toEqual(['key:accountUuid', 'key:syncedFrom'])
    expect(readFileSync(join(state, 'skills', 'kept', 'SKILL.md'), 'utf8')).toBe(LOCKED)
  })

  it('fails with exit 1 on duplicates (unless --overwrite), secrets, and bad slugs', async () => {
    const state = tmp('skills-state-')
    const dir = skillDir('dup')
    expect(await runSkillsImport({ stateDir: state, dir }, io())).toBe(0)
    const dup = io()
    expect(await runSkillsImport({ stateDir: state, dir }, dup)).toBe(1)
    expect(dup.err.join('\n')).toContain('--overwrite')
    expect(await runSkillsImport({ stateDir: state, dir, overwrite: true }, io())).toBe(0)

    const sec = io()
    expect(await runSkillsImport({ stateDir: state, dir: skillDir('leaky', undefined, { '.env': 'TOKEN=1' }), json: true }, sec)).toBe(1)
    expect(JSON.parse(sec.out[0]!)).toMatchObject({ ok: false, error: 'secret_file' })
    expect(existsSync(join(state, 'skills', 'leaky'))).toBe(false)

    const bad = io()
    expect(await runSkillsRemove({ stateDir: state, slug: '../etc', json: true }, bad)).toBe(1)
    expect(JSON.parse(bad.out[0]!)).toMatchObject({ ok: false, error: 'invalid_slug' })
  })
})

describe('skills sync', () => {
  it('resolveSyncTargets: default, --claude, --codex, --target (comma-separated, ~ and relative), deduplicated', () => {
    const home = '/home/owner'
    const cwd = '/work'
    expect(resolveSyncTargets({ home, cwd })).toEqual([join(home, '.agents', 'skills')])
    expect(resolveSyncTargets({ home, cwd, claude: true })).toEqual([join(home, '.claude', 'skills')])
    expect(resolveSyncTargets({ home, cwd, codex: true })).toEqual([join(home, '.agents', 'skills')])
    expect(resolveSyncTargets({ home, cwd, claude: true, codex: true })).toEqual([join(home, '.claude', 'skills'), join(home, '.agents', 'skills')])
    expect(resolveSyncTargets({ home, cwd, target: '/a, rel/b ,~/c,,/a' })).toEqual(['/a', join(cwd, 'rel', 'b'), join(home, 'c')].map(p => resolve(p)))
    expect(resolveSyncTargets({ home, cwd, target: ['/x', '/y'], codex: true })).toEqual([join(home, '.agents', 'skills'), resolve('/x'), resolve('/y')])
  })

  it('defaults to ~/.agents/skills under the given home and never touches unmanaged dirs', async () => {
    const state = tmp('skills-state-')
    const home = tmp('skills-home-')
    await runSkillsImport({ stateDir: state, dir: skillDir('pdf') }, io())
    await runSkillsImport({ stateDir: state, dir: skillDir('mine') }, io())
    const claudeDir = join(home, '.claude', 'skills')
    mkdirSync(join(claudeDir, 'mine'), { recursive: true })
    writeFileSync(join(claudeDir, 'mine', 'SKILL.md'), 'OWNER')

    const a = io()
    expect(await runSkillsSync({ stateDir: state, home, json: true }, a)).toBe(0)
    const j = JSON.parse(a.out[0]!)
    expect(j.results).toEqual([{ targetDir: join(home, '.agents', 'skills'), synced: ['mine', 'pdf'], pruned: [], skippedUnmanaged: [] }])
    expect(existsSync(join(home, '.agents', 'skills', 'pdf', '.wcc-managed-skill.json'))).toBe(true)

    const b = io()
    expect(await runSkillsSync({ stateDir: state, home, claude: true }, b)).toBe(0)
    expect(b.out.join('\n')).toContain('mine')
    expect(readFileSync(join(claudeDir, 'mine', 'SKILL.md'), 'utf8')).toBe('OWNER')
    expect(existsSync(join(claudeDir, 'pdf', 'SKILL.md'))).toBe(true)

    // removal + sync prunes the managed copy only
    await runSkillsRemove({ stateDir: state, slug: 'pdf' }, io())
    const c = io()
    expect(await runSkillsSync({ stateDir: state, home, claude: true, json: true }, c)).toBe(0)
    expect(JSON.parse(c.out[0]!).results[0]).toMatchObject({ pruned: ['pdf'], skippedUnmanaged: ['mine'] })
    expect(existsSync(join(claudeDir, 'pdf'))).toBe(false)
    expect(readFileSync(join(claudeDir, 'mine', 'SKILL.md'), 'utf8')).toBe('OWNER')
  })

  it('custom --target and refusal to sync into the vault', async () => {
    const state = tmp('skills-state-')
    await runSkillsImport({ stateDir: state, dir: skillDir('pdf') }, io())
    const t1 = join(tmp('skills-t1-'), 'a'), t2 = join(tmp('skills-t2-'), 'b')
    const a = io()
    expect(await runSkillsSync({ stateDir: state, target: `${t1},${t2}`, home: tmp('skills-home-') }, a)).toBe(0)
    expect(existsSync(join(t1, 'pdf', 'SKILL.md'))).toBe(true)
    expect(existsSync(join(t2, 'pdf', 'SKILL.md'))).toBe(true)
    const bad = io()
    expect(await runSkillsSync({ stateDir: state, target: join(state, 'skills'), home: tmp('skills-home-') }, bad)).toBe(1)
    expect(bad.err.join('\n')).toContain('vault')
  })
})
