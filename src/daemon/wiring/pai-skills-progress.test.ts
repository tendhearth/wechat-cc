import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createFsSkillsVault, MANAGED_MARKER_FILE } from '../../adapters/skills-vault/fs-skills-vault'
import { makePaiSkillsProgress, paiSkillsVaultTargets, PAI_RECENT_PROGRESS_LIMIT } from './pai-skills-progress'

const roots: string[] = []
function setup() {
  const root = mkdtempSync(join(tmpdir(), 'wcc-pai-skills-'))
  roots.push(root)
  const stateDir = join(root, 'state'), home = join(root, 'home'), src = join(root, 'src', 'deploy-check')
  mkdirSync(stateDir, { recursive: true }); mkdirSync(home, { recursive: true }); mkdirSync(src, { recursive: true })
  writeFileSync(join(src, 'SKILL.md'), '---\nname: Deploy check\ndescription: verify a deploy\n---\nbody\n')
  writeFileSync(join(src, 'notes.md'), 'n\n')
  createFsSkillsVault(stateDir).importSkill({ sourceDir: src })
  return { root, stateDir, home }
}
afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }) })

describe('makePaiSkillsProgress', () => {
  it('lists vault skills as name + file count only', () => {
    const { stateDir, home } = setup()
    expect(makePaiSkillsProgress({ stateDir, home: () => home }).skills()).toEqual([{ slug: 'deploy-check', name: 'Deploy check', filesCount: 2 }])
  })

  it('omits recent progress without a yi hub, and asks the hub for the newest 10 when present', () => {
    const { stateDir } = setup()
    expect(makePaiSkillsProgress({ stateDir }).recentProgress()).toBeUndefined()
    const calls: Array<[string | undefined, number | undefined]> = []
    const yiHub = { recentProgress: (h?: string, l?: number) => { calls.push([h, l]); return [{ handId: 'la', taskId: 't1', seq: 3, kind: 'step' as const, summary: 'ran tests', at: 5 }] } }
    expect(makePaiSkillsProgress({ stateDir, yiHub }).recentProgress()).toEqual([{ handId: 'la', taskId: 't1', kind: 'step', summary: 'ran tests', at: 5 }])
    expect(calls).toEqual([[undefined, PAI_RECENT_PROGRESS_LIMIT]])
  })

  it('syncs into ~/.agents/skills and ~/.claude/skills, leaving an unmanaged same-name dir alone', async () => {
    const { stateDir, home } = setup()
    const own = join(home, '.claude', 'skills', 'deploy-check')
    mkdirSync(own, { recursive: true }); writeFileSync(join(own, 'SKILL.md'), 'mine\n')
    const r = await makePaiSkillsProgress({ stateDir, home: () => home }).syncSkillsVault()
    expect(r).toEqual({ ok: true, synced: ['deploy-check'], skippedUnmanaged: ['deploy-check'] })
    const [agents] = paiSkillsVaultTargets(home)
    expect(existsSync(join(agents!, 'deploy-check', MANAGED_MARKER_FILE))).toBe(true)
    expect(readFileSync(join(own, 'SKILL.md'), 'utf8')).toBe('mine\n')
  })

  it('refuses a harness dir that is a symlink back into the vault, returning only the error code', async () => {
    const { stateDir, home } = setup()
    mkdirSync(join(home, '.claude'), { recursive: true })
    symlinkSync(join(stateDir, 'skills'), join(home, '.claude', 'skills'))
    const logs: string[] = []
    const r = await makePaiSkillsProgress({ stateDir, home: () => home, log: (_t, l) => logs.push(l) }).syncSkillsVault()
    expect(r).toEqual({ ok: false, error: 'bad_target' })
    expect(existsSync(join(stateDir, 'skills', 'deploy-check', MANAGED_MARKER_FILE))).toBe(false)
    expect(logs.some(l => l.includes('sync failed'))).toBe(true)
  })

  it('refuses to sync without an absolute home', async () => {
    const { stateDir } = setup()
    expect(await makePaiSkillsProgress({ stateDir, home: () => '' }).syncSkillsVault()).toEqual({ ok: false, error: 'no_home' })
  })
})
