/**
 * skills-vault port — the owner's vendor-neutral SKILL.md vault (2026-12-06).
 *
 * Canonical copy lives in the state dir (`<stateDir>/skills/<slug>/SKILL.md` + helper
 * files), so it rides along in `backup create` and sealed continuity bundles. Harness
 * directories (`~/.agents/skills`, `~/.claude/skills`, …) only ever receive materialized
 * copies tagged with a marker file; a skill directory there without our marker belongs
 * to the owner and is never overwritten or deleted.
 *
 * Implemented by src/adapters/skills-vault/fs-skills-vault.ts. Pure interface: no node built-ins.
 */

export interface VaultSkillInfo {
  slug: string
  /** Frontmatter `name`, else the slug. */
  name: string
  /** Frontmatter `description`, else ''. */
  description: string
  filesCount: number
  /** Lowercase hex SHA-256 over the skill's files, sorted by relative path (deterministic across machines). */
  sha256: string
}

export interface ImportSkillOpts {
  /** Directory holding SKILL.md (and optional helper files). */
  sourceDir: string
  /** Vault slug; defaults to the lowercased basename of sourceDir. */
  slug?: string
  /** Strip vendor lock-in frontmatter from SKILL.md (default true). */
  sanitize?: boolean
  /** Replace an existing vault skill with the same slug (default false ⇒ throw). */
  overwrite?: boolean
}

export interface MaterializeTargetResult {
  targetDir: string
  /** Slugs written (fresh or refreshed) into the target. */
  synced: string[]
  /** Managed directories removed because their skill is gone from the vault. */
  pruned: string[]
  /** Slugs left alone because the target already has an owner-made directory with that name. */
  skippedUnmanaged: string[]
}

export interface SkillsVaultPort {
  /** Every well-formed skill in the vault, sorted by slug. */
  listSkills(): VaultSkillInfo[]
  /** Copy a skill directory into the vault. Throws on invalid slug, missing SKILL.md, symlinks, secret files, or an existing slug without `overwrite`. */
  importSkill(opts: ImportSkillOpts): VaultSkillInfo
  /** Delete a vault skill; true when it existed. Throws on an invalid slug. */
  removeSkill(slug: string): boolean
  /** Mirror the vault into each harness directory (sync managed copies, prune stale managed ones, never touch unmanaged ones). */
  materializeToTargets(targetDirs: string[]): MaterializeTargetResult[]
}
