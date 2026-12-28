/**
 * checkpoint ref 的去留:cc/<id> 分支没了 ⇒ 清;任务归档满 30 天 ⇒ 清。删工作区本身不清(那是仅有的备份)。
 * 每件事至多留几个由 pruneCheckpoints 管(打 checkpoint 时随裁),这里只管整件事的清理:开机 10 分钟后一次,之后每天一次。
 */
import { branchExists, deleteCheckpointRefs } from '../checkpoints'
import type { ServiceCtx } from './ctx'

export const CHECKPOINT_RETAIN_MS = 30 * 24 * 3600_000
const DAY_MS = 24 * 3600_000

export function makeCheckpointRetention(ctx: ServiceCtx) {
  const { store } = ctx
  let timers: Array<ReturnType<typeof setTimeout>> = []

  async function pruneRefs(now = ctx.now()): Promise<number> {
    let removed = 0
    let rows: ReturnType<typeof store.worktrees.all>
    try { rows = store.worktrees.all() } catch { return 0 }
    for (const w of rows) {
      const expired = w.archivedAt !== null && now - w.archivedAt > CHECKPOINT_RETAIN_MS
      const gone = expired ? false : (await branchExists(w.repoRoot, w.branch)) === false
      if (expired || gone) removed += await deleteCheckpointRefs(w.repoRoot, w.taskId)
    }
    return removed
  }

  return {
    pruneRefs,
    /** service 建起来时调一次:排每天一次的 ref 清理。 */
    start() {
      const tick = () => { void pruneRefs().catch(() => {}) }
      const first = setTimeout(() => { tick(); const daily = setInterval(tick, DAY_MS); daily.unref?.(); timers.push(daily as unknown as ReturnType<typeof setTimeout>) }, 10 * 60_000)
      first.unref?.(); timers.push(first)
    },
    shutdown() { for (const t of timers) { clearTimeout(t); clearInterval(t) } timers = [] },
  }
}
