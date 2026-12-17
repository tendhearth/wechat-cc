import z from 'zod'

// 手 → 家里:主人自己另一台电脑上的终端会话(设计稿 2026-12-17-one-cc-many-computers-design.md ①)。
// 只有说过的话、步骤类型和文件名;没有命令、参数、diff、输出,也没有那台电脑上的路径。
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
})
const SyncTurn = z.object({
  id,
  status: z.enum(['running', 'completed', 'failed', 'cancelled', 'interrupted']),
  started_at: at,
  ended_at: at.nullable(),
  automated: z.boolean().optional(),
})
const SyncSession = z.object({
  session_id: id,
  source: z.enum(['claude', 'codex', 'cursor']),
  title: z.string().max(200),
  project: z.object({ repo: z.string().max(400).optional(), folder: z.string().max(200), folderId: z.string().max(64).optional() }),
  created_at: at,
  active_at: at,
  ended: z.boolean(),
  turns: z.array(SyncTurn).max(1000),
  steps: z.array(SyncStep).max(1000),
})
export type CliSyncSessionT = z.infer<typeof SyncSession>

const SyncBatch = z.object({ from: at, through: at, sessions: z.array(SyncSession).max(500) })
export type CliSyncBatchT = z.infer<typeof SyncBatch>

/** source:手那份库的编号。不带 batch ⇒ 只问收到第几号了。 */
export const CliSyncRequest = z.object({ source: z.string().min(1).max(64), batch: SyncBatch.optional() })
export type CliSyncRequestT = z.infer<typeof CliSyncRequest>

export const CliSyncResponse = z.union([
  z.object({ ok: z.literal(true), through: at }),
  z.object({ ok: z.literal(false), error: z.string().max(100), through: at.optional() }),
])
export type CliSyncResponseT = z.infer<typeof CliSyncResponse>
