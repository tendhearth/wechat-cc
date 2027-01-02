import z from 'zod'

// 手 → 家里:主人自己另一台电脑上的终端会话(设计稿 2026-12-17-one-cc-many-computers-design.md ①)。
// 只有说过的话、步骤类型和文件名;没有命令、参数、diff、输出,也没有那台电脑上的路径。
// 贴的图只说有几张;图留在那台,主人点开看时家里才去取(乙流的 cli/image),家里不存。
const at = z.number().int().nonnegative()
const id = z.string().min(1).max(200)

const SyncStep = z.object({
  key: z.string().min(3).max(200).startsWith('t:'),
  turn: id.optional(),
  who: z.enum(['you', 'said', 'step']),
  at,
  text: z.string().max(40_000).optional(),
  verb: z.string().max(40).optional(),
  target: z.string().max(200).optional(),
  error: z.boolean().optional(),
  /** 这句贴了几张图(只在 you 上)。老的家里不认,当没有。 */
  images: z.number().int().min(1).max(100).optional(),
})
const SyncProject = z.object({ repo: z.string().max(400).optional(), folder: z.string().max(200), folderId: z.string().max(64).optional() })
const SyncTurn = z.object({
  id,
  status: z.enum(['running', 'completed', 'failed', 'cancelled', 'interrupted']),
  started_at: at,
  ended_at: at.nullable(),
  automated: z.boolean().optional(),
  /** 这一轮在别的文件夹里做的(会话中途换过);不带 ⇒ 就是会话的那个。 */
  project: SyncProject.optional(),
})
export const CliSyncSession = z.object({
  session_id: id,
  source: z.enum(['claude', 'codex', 'cursor', 'agy']),
  title: z.string().max(200),
  project: SyncProject,
  created_at: at,
  active_at: at,
  ended: z.boolean(),
  turns: z.array(SyncTurn).max(1000),
  steps: z.array(SyncStep).max(1000),
})
export type CliSyncSessionT = z.infer<typeof CliSyncSession>

/**
 * withdrawn:家里说还在做、而这台从此不送的会话(中途设成只留在这台)。只有会话号,家里据此收尾。
 * mark:这一批的记号,家里和进度一起记下;下次接上时手拿它核对自己的库有没有退回过旧备份。
 */
const SyncBatch = z.object({ from: at, through: at, mark: z.string().max(64).optional(), sessions: z.array(CliSyncSession).max(500), withdrawn: z.array(id).max(500).optional() })
export type CliSyncBatchT = z.infer<typeof SyncBatch>

/** source:手那份库的编号。不带 batch ⇒ 只问收到第几号了。 */
export const CliSyncRequest = z.object({ source: z.string().min(1).max(64), batch: SyncBatch.optional() })
export type CliSyncRequestT = z.infer<typeof CliSyncRequest>

/** open:家里还显示在做的;skipped:这一批里没收的(会话号在家里是别人的)。 */
export const CliSyncResponse = z.union([
  z.object({ ok: z.literal(true), through: at, mark: z.string().nullish(), open: z.array(z.string()).optional(), skipped: z.array(z.string()).optional() }),
  z.object({ ok: z.literal(false), error: z.string().max(100), through: at.optional() }),
])
export type CliSyncResponseT = z.infer<typeof CliSyncResponse>

// 手 → 家里:主人自己的电脑按项目向家里要项目近况(设计稿 2026-12-17-one-cc-many-computers-design.md ②)。
// 只带 ProjectRef(远端仓库地址 / 文件夹名与哈希),绝不带那台电脑上的路径;帮手电脑一律回 not_own。
export const CliProjectContextRequest = z.object({ project: SyncProject })
export type CliProjectContextRequestT = z.infer<typeof CliProjectContextRequest>

export const CliProjectContextResponse = z.union([
  z.object({
    ok: z.literal(true),
    context: z.string().max(2400).refine(s => [...s].length <= 1200),
    reason: z.string().max(100),
  }),
  z.object({ ok: z.literal(false), error: z.string().max(100) }),
])
export type CliProjectContextResponseT = z.infer<typeof CliProjectContextResponse>
