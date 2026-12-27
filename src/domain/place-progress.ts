import { progressWords, type PlaceProgressT, type ProgressStateT, type RosterItemT } from '@wechat-cc/protocol'

export interface PlaceTask {
  status: string
  phase?: string
  networkSuspended?: { since: number }
  check?: 'passed' | 'exhausted' | 'active'
  importedOnly?: boolean
  writerExit?: string
  quota?: boolean
}

export const rosterLine = (item: RosterItemT) => item.terminal?.summary?.trim() || item.title

function stateOf(row: RosterItemT, task?: PlaceTask | null): ProgressStateT {
  if (row.group === 'waiting') return 'waiting'
  if (task?.writerExit) return 'unconfirmed'
  if (task?.status === 'interrupted' || task?.phase === 'interrupted') return 'interrupted'
  if (row.status === 'failed') return task?.quota ? 'quota' : 'failed'
  if (row.status === 'stopped') return 'stopped'
  if (task?.importedOnly) return 'imported'
  if (task?.networkSuspended) return 'network'
  if (task?.status === 'cancelling') return 'stopping'
  if (task?.status === 'queued') return 'queued'
  // 名单上有旧事项、工作台却没有对应任务时，不能推断还有进程卡着。
  if (row.quiet && task !== null) return 'quiet'
  if (row.group === 'working') return 'working'
  if (task?.check === 'passed') return 'checked'
  if (task?.check === 'exhausted') return 'checkFailed'
  if (task?.check === 'active') return 'checking'
  if (row.terminal && row.status === 'done') return 'ended'
  return 'reported'
}

// 待决定的事永远在前。已知的阻碍比「可能卡住」确定；同级先说最近的。
const blockers = new Set<ProgressStateT>(['failed', 'quota', 'checkFailed', 'interrupted', 'network', 'unconfirmed', 'quiet'])
export function placeProgress(recent: RosterItemT[], first: RosterItemT | undefined, changed: RosterItemT[],
  taskOf?: (id: string) => PlaceTask | null | undefined) {
  const state = (i: RosterItemT) => stateOf(i, i.kind === 'matter' && !i.terminal ? taskOf?.(i.id) : undefined)
  const blocked = recent.filter(i => blockers.has(state(i)))
  const head = first ?? blocked.find(i => state(i) !== 'quiet') ?? blocked[0]
    ?? changed[0] ?? recent.find(i => i.group === 'working') ?? recent[0]
  if (!head) return {}
  const current = state(head)
  const sibling = changed.find(i => i !== head)
    ?? (blockers.has(current) ? recent.find(i => i.updatedAt > head.updatedAt) : undefined)
  const other = sibling && !first ? state(sibling) : undefined
  const progress: PlaceProgressT = {
    state: current, ...progressWords(current), at: head.updatedAt, blocked: blocked.length,
    active: recent.filter(i => i.group === 'working' && !blockers.has(state(i))).length,
    target: head.terminal ? { kind: 'terminal', id: head.terminal.sessionId } : { kind: 'matter', id: head.id },
    ...(sibling && other ? { other: { state: other, summary: progressWords(other).summary,
      line: Array.from(rosterLine(sibling)).slice(0, 48).join('') } } : {}),
  }
  return { head, progress }
}
