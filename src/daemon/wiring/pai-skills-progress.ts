/**
 * 设置面板「多机协同与容灾」里 Wave 5 那两块(2026-12-06):主权技能库(列表 + 同步到本机 CLI)和远程手最近几步。
 * 从 wire-settings-panel.ts 拆出来只为一件事:`home` 可注入 —— 测试 / E2E 走的是同一份装配,却不会碰真的 `~/.claude/skills`。
 *
 * 安全口径:
 *  - 列表只给名字 / 文件数(不带正文、不带 sha、不带描述);读库出错 ⇒ 这一块不出现,不拖垮整个面板。
 *  - 同步只往两处铺:`~/.agents/skills`(跨 harness 那一处,Codex 等读它)和 `~/.claude/skills`。
 *    已存在的目标先 realpath 一遍,软链指回库本身也会被库那一层(bad_target)挡下;
 *    目标里不是我们铺的同名目录(没有 .wcc-managed-skill.json)一律不动,只回 skippedUnmanaged。
 *  - 错误只回库的错误码(invalid_slug / bad_target …)或 `failed`,不把本机路径回给手机;详情进日志。
 */
import { existsSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { createFsSkillsVault, SkillVaultError } from '../../adapters/skills-vault/fs-skills-vault'
import type { YiHub } from '../../app/yi-hub'

/** 面板上「远程手最近几步」带几条。 */
export const PAI_RECENT_PROGRESS_LIMIT = 10

/** 同步技能库要铺到的 harness 目录(顺序即回包里的顺序)。 */
export function paiSkillsVaultTargets(home: string): string[] {
  return [join(home, '.agents', 'skills'), join(home, '.claude', 'skills')]
}

export interface PaiSkillsProgressDeps {
  stateDir: string
  /** 只给测试换掉;默认 os.homedir()。每次同步时现取。 */
  home?: () => string
  /** 没开乙(没有远程手)⇒ undefined,面板上那一块就不出现。 */
  yiHub?: Pick<YiHub, 'recentProgress'>
  log?: (tag: string, line: string) => void
}

export interface PaiSkillsProgress {
  skills(): Array<{ slug: string; name: string; filesCount: number }> | undefined
  recentProgress(): Array<{ handId: string; taskId: string; kind: string; summary: string; at: number }> | undefined
  syncSkillsVault(): Promise<{ ok: boolean; synced?: string[]; skippedUnmanaged?: string[]; error?: string }>
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/**
 * 已存在的路径按真实路径给库:库那一层的 bad_target 只比 resolve 过的路径、不跟软链,
 * 所以目标和库根两边都要 realpath(macOS 上 /var → /private/var 这种也算),软链指回库才挡得住。
 */
function realTarget(p: string): string {
  if (!existsSync(p)) return p
  try { return realpathSync(p) } catch { return p }
}

export function makePaiSkillsProgress(d: PaiSkillsProgressDeps): PaiSkillsProgress {
  const log = d.log ?? (() => {})
  const home = d.home ?? homedir
  const vault = createFsSkillsVault(realTarget(d.stateDir))
  return {
    skills() {
      try {
        return vault.listSkills().map(s => ({ slug: s.slug, name: s.name, filesCount: s.filesCount }))
      } catch (err) {
        log('PAI', `skills vault list failed: ${errText(err)}`)
        return undefined
      }
    },
    recentProgress() {
      if (!d.yiHub) return undefined
      return d.yiHub.recentProgress(undefined, PAI_RECENT_PROGRESS_LIMIT).map(e => ({
        handId: e.handId, taskId: e.taskId, kind: e.kind, summary: e.summary, at: e.at,
      }))
    },
    async syncSkillsVault() {
      const h = home()
      if (typeof h !== 'string' || !isAbsolute(h)) return { ok: false, error: 'no_home' }
      try {
        const results = vault.materializeToTargets(paiSkillsVaultTargets(h).map(realTarget))
        const synced = new Set<string>()
        const skipped = new Set<string>()
        for (const r of results) {
          for (const s of r.synced) synced.add(s)
          for (const s of r.skippedUnmanaged) skipped.add(s)
          log('PAI', `skills vault → ${r.targetDir}: synced ${r.synced.length}, pruned ${r.pruned.length}, skipped ${r.skippedUnmanaged.length}`)
        }
        return { ok: true, synced: [...synced], skippedUnmanaged: [...skipped] }
      } catch (err) {
        log('PAI', `skills vault sync failed: ${errText(err)}`)
        return { ok: false, error: err instanceof SkillVaultError ? err.code : 'failed' }
      }
    },
  }
}
