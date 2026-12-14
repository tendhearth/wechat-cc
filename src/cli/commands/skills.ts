// skills — 主人自己的技能库(2026-12-06):SKILL.md 存在 STATE_DIR/skills/<slug>/,跟着 backup / 延续包走,
// 不绑任何一家的账号;`sync` 把它铺到各家 harness 读的目录(~/.agents/skills、~/.claude/skills …)。
// 只铺带 .wcc-managed-skill.json 标记的副本;主人自己放的同名目录一律不碰。
import { defineCommand } from 'citty'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { STATE_DIR } from '../../lib/config'
import { parseSkillFrontmatter } from '../../domain/skills-manifest'

export interface SkillsCliIo { log(line: string): void; error(line: string): void }
const consoleIo: SkillsCliIo = { log: l => console.log(l), error: l => console.error(l) }

const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err))
const errCode = (err: unknown): string => {
  const code = (err as { code?: unknown } | null)?.code
  return typeof code === 'string' ? code : 'error'
}

async function openVault(stateDir: string) {
  const { createFsSkillsVault } = await import('../../adapters/skills-vault/fs-skills-vault')
  return createFsSkillsVault(stateDir)
}

function fail(o: { json?: boolean }, io: SkillsCliIo, err: unknown): number {
  if (o.json) io.log(JSON.stringify({ ok: false, error: errCode(err), message: errText(err) }))
  else io.error(`✗ ${errText(err)}`)
  return 1
}

export async function runSkillsList(o: { stateDir: string; json?: boolean }, io: SkillsCliIo = consoleIo): Promise<number> {
  try {
    const skills = (await openVault(o.stateDir)).listSkills()
    if (o.json) { io.log(JSON.stringify({ ok: true, skills })); return 0 }
    if (skills.length === 0) { io.log('技能库还是空的 — 用 `wechat-cc skills import <目录>` 收进第一个技能。'); return 0 }
    for (const s of skills) {
      io.log(`${s.slug}  ${s.name === s.slug ? '' : `${s.name} — `}${s.description || '(无描述)'}  [${s.filesCount} 个文件, ${s.sha256.slice(0, 12)}]`)
    }
    return 0
  } catch (err) { return fail(o, io, err) }
}

/** Vendor lock-in found in the source SKILL.md (best-effort, for reporting; the adapter does the real work). */
function sourceLockIn(dir: string): string[] {
  try { return parseSkillFrontmatter(readFileSync(join(dir, 'SKILL.md'), 'utf8')).lockInReasons } catch { return [] }
}

export async function runSkillsImport(o: {
  stateDir: string; dir: string; slug?: string; sanitize?: boolean; overwrite?: boolean; json?: boolean
}, io: SkillsCliIo = consoleIo): Promise<number> {
  const sourceDir = resolve(o.dir)
  const sanitize = o.sanitize !== false
  const lockIn = sourceLockIn(sourceDir)
  try {
    const info = (await openVault(o.stateDir)).importSkill({ sourceDir, slug: o.slug || undefined, sanitize, overwrite: o.overwrite === true })
    const stripped = sanitize ? lockIn : []
    if (o.json) { io.log(JSON.stringify({ ok: true, skill: info, stripped, keptLockIn: sanitize ? [] : lockIn })); return 0 }
    io.log(`✓ 已收进技能库 → ${info.slug}(${info.filesCount} 个文件, sha256 ${info.sha256.slice(0, 12)})`)
    if (stripped.length > 0) io.log(`  已去掉厂商绑定的字段:${stripped.join(', ')}`)
    if (!sanitize && lockIn.length > 0) io.log(`  ⚠ --no-sanitize:保留了厂商绑定的字段 ${lockIn.join(', ')}`)
    io.log('  跑 `wechat-cc skills sync` 把它铺到 harness 目录。')
    return 0
  } catch (err) {
    if (!o.json && errCode(err) === 'already_exists') io.error('  (确定要替换就加 --overwrite)')
    return fail(o, io, err)
  }
}

function expandHome(p: string, home: string): string {
  if (p === '~') return home
  if (p.startsWith('~/') || p.startsWith('~\\')) return join(home, p.slice(2))
  return p
}

/**
 * Harness directories to materialize into. No flag ⇒ `~/.agents/skills` (the cross-harness location);
 * `--claude` ⇒ `~/.claude/skills`; `--codex` ⇒ `~/.agents/skills`; `--target a,b` ⇒ custom dirs. Deduplicated, absolute.
 */
export function resolveSyncTargets(o: { target?: string | string[]; claude?: boolean; codex?: boolean; home: string; cwd: string }): string[] {
  const custom = (Array.isArray(o.target) ? o.target : o.target ? [o.target] : [])
    .flatMap(t => t.split(','))
    .map(t => t.trim())
    .filter(t => t !== '')
    .map(t => resolve(o.cwd, expandHome(t, o.home)))
  const out: string[] = []
  if (o.claude) out.push(join(o.home, '.claude', 'skills'))
  if (o.codex) out.push(join(o.home, '.agents', 'skills'))
  out.push(...custom)
  if (out.length === 0) out.push(join(o.home, '.agents', 'skills'))
  return [...new Set(out)]
}

export async function runSkillsSync(o: {
  stateDir: string; target?: string | string[]; claude?: boolean; codex?: boolean; json?: boolean; home?: string; cwd?: string
}, io: SkillsCliIo = consoleIo): Promise<number> {
  const targets = resolveSyncTargets({ target: o.target, claude: o.claude, codex: o.codex, home: o.home ?? homedir(), cwd: o.cwd ?? process.cwd() })
  try {
    const results = (await openVault(o.stateDir)).materializeToTargets(targets)
    if (o.json) { io.log(JSON.stringify({ ok: true, results })); return 0 }
    for (const r of results) {
      io.log(`✓ ${r.targetDir}:同步 ${r.synced.length} 个${r.pruned.length > 0 ? `,清掉 ${r.pruned.length} 个(${r.pruned.join(', ')})` : ''}`)
      if (r.skippedUnmanaged.length > 0) {
        io.log(`  跳过 ${r.skippedUnmanaged.join(', ')} — 那里已有同名目录、不是 Tendhearth 铺的,没有动它`)
      }
    }
    return 0
  } catch (err) { return fail(o, io, err) }
}

export async function runSkillsRemove(o: { stateDir: string; slug: string; json?: boolean }, io: SkillsCliIo = consoleIo): Promise<number> {
  try {
    const removed = (await openVault(o.stateDir)).removeSkill(o.slug)
    if (o.json) { io.log(JSON.stringify(removed ? { ok: true, removed: o.slug } : { ok: false, error: 'not_found', message: `no skill ${o.slug}` })); return removed ? 0 : 1 }
    if (!removed) { io.error(`✗ 技能库里没有 ${o.slug}`); return 1 }
    io.log(`✓ 已从技能库删除 ${o.slug}。跑 \`wechat-cc skills sync\` 把 harness 目录里铺过的副本也清掉。`)
    return 0
  } catch (err) { return fail(o, io, err) }
}

const exitWith = (code: number): void => { if (code !== 0) process.exit(code) }

const skillsListCmd = defineCommand({
  meta: { name: 'list', description: '列出技能库里的技能(STATE_DIR/skills)' },
  args: { json: { type: 'boolean', description: '输出 JSON' } },
  async run({ args }) {
    exitWith(await runSkillsList({ stateDir: STATE_DIR, json: Boolean(args.json) }))
  },
})

const skillsImportCmd = defineCommand({
  meta: { name: 'import', description: '把一个技能目录(含 SKILL.md)收进技能库;默认去掉厂商绑定的 frontmatter' },
  args: {
    dir: { type: 'positional', required: true, description: '技能目录(里面要有 SKILL.md)' },
    slug: { type: 'string', description: '在技能库里的名字(默认取目录名,转小写)' },
    sanitize: { type: 'boolean', default: true, description: '去掉厂商绑定字段(accountUuid / oauthToken / @synced …)', negativeDescription: '原样保留 SKILL.md,不去厂商绑定字段' },
    overwrite: { type: 'boolean', description: '同名技能已存在时替换' },
    json: { type: 'boolean', description: '输出 JSON' },
  },
  async run({ args }) {
    exitWith(await runSkillsImport({
      stateDir: STATE_DIR, dir: String(args.dir), slug: args.slug, sanitize: args.sanitize !== false,
      overwrite: Boolean(args.overwrite), json: Boolean(args.json),
    }))
  },
})

const skillsSyncCmd = defineCommand({
  meta: { name: 'sync', description: '把技能库铺到 harness 目录(默认 ~/.agents/skills);不碰主人自己放的同名目录' },
  args: {
    target: { type: 'string', description: '自定义目录,逗号分隔' },
    claude: { type: 'boolean', description: '铺到 ~/.claude/skills' },
    codex: { type: 'boolean', description: '铺到 ~/.agents/skills' },
    json: { type: 'boolean', description: '输出 JSON' },
  },
  async run({ args }) {
    exitWith(await runSkillsSync({
      stateDir: STATE_DIR, target: args.target as string | string[] | undefined,
      claude: Boolean(args.claude), codex: Boolean(args.codex), json: Boolean(args.json),
    }))
  },
})

const skillsRemoveCmd = defineCommand({
  meta: { name: 'remove', description: '从技能库删除一个技能(之后 sync 会清掉铺过的副本)' },
  args: {
    slug: { type: 'positional', required: true, description: '技能名(skills list 里的第一列)' },
    json: { type: 'boolean', description: '输出 JSON' },
  },
  async run({ args }) {
    exitWith(await runSkillsRemove({ stateDir: STATE_DIR, slug: String(args.slug), json: Boolean(args.json) }))
  },
})

export const skillsCmd = defineCommand({
  meta: { name: 'skills', description: '主人自己的技能库(SKILL.md):收进、列出、铺到各家 harness、删除' },
  subCommands: { list: skillsListCmd, import: skillsImportCmd, sync: skillsSyncCmd, remove: skillsRemoveCmd },
})
