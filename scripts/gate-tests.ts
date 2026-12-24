/**
 * 合并门跑哪些单测(vitest.gate.config.ts 用)。2026-12-23 主人定:单测不再整套当合并门槛,只留两类 ——
 *   1. 守卫:查「漏了哪一处」(命令没进帮助、路由没登记、迁移被改过),这正是 AI 写代码最常犯的;
 *   2. 错了会丢数据、放宽权限、泄密,而端到端又不容易看出来的:权限、迁移 / 库、备份、加密与配对、联网守护、记忆收回。
 * 其余的单测每晚全量跑一次(.github/workflows/nightly.yml)。账号服务、中继、App 各有自己的作业,不在这里。
 *
 * 往这里加东西之前先想:它坏了,端到端看不看得出来?看得出来就不加。
 * 每一条都必须至少对上一个文件(scripts/gate-tests.guard.test.ts),改名搬家不会让它安静地少跑。
 */
import { readFileSync, readdirSync } from 'node:fs'
import { join, relative } from 'node:path'
import { isTaskCachePath } from './task-cache-paths'

export const GUARD_TESTS = [
  'scripts/**/*.test.ts',
  '**/*guard.test.ts',
  '**/no-bun-globals.test.ts',
]

export const HIGH_RISK_TESTS = [
  // 权限:谁能做什么、哪条命令放不放
  'src/domain/{authorize,authorize.parity,policy,tool-decision,user-tier}.test.ts',
  'src/domain/enforcement-matrix*.test.ts',
  'src/adapters/permission-rules/*.test.ts',
  'src/adapters/workbench/permission*.test.ts',
  'src/adapters/executors/chat-approval*.test.ts',
  'src/adapters/executors/*token*.test.ts',
  'src/adapters/executors/claude/permission-relay*.test.ts',
  'src/daemon/permission-*.test.ts',
  'src/daemon/pending-permissions.test.ts',
  'src/daemon/bootstrap/{chat-token-*,wire-permissions}.test.ts',
  'src/daemon/internal-api/{route-tiers,routes-permissions,token-registry}.test.ts',
  'src/daemon/inbound/mw-access*.test.ts',
  'src/features/workbench/*permission*.test.ts',
  'src/app/cli-permission-relay.test.ts',
  'src/lib/{access,access-path,fs-access}.test.ts',
  // 数据:迁移、库、备份
  'src/lib/{db,migration-order,state-migration,backup}.test.ts',
  'src/adapters/knowledge/migrations.test.ts',
  'src/cli/commands/backup.test.ts',
  // 加密与配对
  'packages/protocol/src/*.test.ts',
  'src/adapters/mailbox/*-crypto.test.ts',
  'src/app/pairing*.test.ts',
  'src/lib/a2a-pairing.test.ts',
  'src/cli/hand-pairing.test.ts',
  // 联网守护(连错出口可能封号)
  'src/daemon/guard/*.test.ts',
  // 记忆:收回的不许再出现
  'src/domain/memory/*.test.ts',
  'src/features/memory/retract.test.ts',
]

/** 住在 src/ 里、文件里标了 `@repo-guard` 的仓库级守卫(跟 scripts/verify.ts 同一个认法)。 */
export function markedGuards(root: string): string[] {
  const out: string[] = []
  const walk = (dir: string): void => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name)
      if (e.name === 'node_modules' || isTaskCachePath(p)) continue
      if (e.isDirectory()) walk(p)
      else if (e.name.endsWith('.test.ts') && readFileSync(p, 'utf8').includes('@repo-guard')) out.push(relative(root, p).replaceAll('\\', '/'))
    }
  }
  walk(join(root, 'src'))
  return out.sort()
}
