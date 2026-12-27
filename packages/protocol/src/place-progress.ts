import z from 'zod'

/** A report, a successful check and an ended terminal are three different observations. */
const ProgressState = z.enum(['waiting', 'failed', 'quota', 'interrupted', 'network', 'quiet', 'checkFailed',
  'working', 'queued', 'stopping', 'stopped', 'reported', 'checked', 'checking', 'ended', 'imported', 'unconfirmed', 'decision', 'commitment', 'remembered'])
export type ProgressStateT = z.infer<typeof ProgressState>

export const PlaceProgress = z.object({
  state: ProgressState,
  at: z.number(),
  target: z.object({ kind: z.enum(['matter', 'terminal', 'topic']), id: z.string().min(1) }),
  blocked: z.number().int().nonnegative(),
  active: z.number().int().nonnegative().optional(),
  summary: z.string(),
  next: z.string(),
  other: z.object({ line: z.string(), state: ProgressState, summary: z.string() }).optional(),
})
export type PlaceProgressT = z.infer<typeof PlaceProgress>

/** 中文也给只读 JSON 的旧式前端用。英文 App 用同一组事实在本地排字。 */
const words: Record<ProgressStateT, readonly [string, string, string, string]> = {
  decision: ['上次定下', '回看这项决定', 'Last decision', 'Review this decision'],
  commitment: ['记着要做', '确认还有哪些没做', 'To do', 'Check what remains'],
  remembered: ['上次记到', '查看当时的记录', 'Last noted', 'View the original note'],
  waiting: ['等你决定', '先看这条请求', 'Waiting on you', 'Review this request'],
  quota: ['额度已用完', '打开任务查看恢复选项', 'Out of quota', 'Open the task for recovery options'],
  failed: ['没做成', '先排查原因', 'Didn’t finish', 'Check what went wrong'],
  interrupted: ['中断了', '先核对做到哪一步', 'Interrupted', 'Check where it stopped'],
  network: ['网络保护已暂停任务', '等网络恢复保护', 'Paused for network safety', 'Wait for protection to resume'],
  quiet: ['可能卡住', '先看最后的动静', 'May be stuck', 'Check the latest activity'],
  checkFailed: ['指定检查没通过', '先看失败的检查', 'Check didn’t pass', 'Review the failed check'],
  working: ['在做', '等这一轮回报', 'In progress', 'Wait for this round'],
  queued: ['在排队', '等它开始', 'Queued', 'Wait for it to start'],
  stopping: ['正在停止', '等它停下', 'Stopping', 'Wait for it to stop'],
  stopped: ['已停下', '需要时再接着做', 'Stopped', 'Resume when needed'],
  reported: ['已有回报', '核对结果', 'Reported back', 'Review the result'],
  checked: ['指定检查已通过', '查看结果', 'Specified check passed', 'View the result'],
  checking: ['还在检查', '等检查结果', 'Checking', 'Wait for the result'],
  ended: ['会话已结束', '查看最后一轮', 'Session ended', 'Review the last turn'],
  imported: ['尚未执行', '先看原会话', 'Not started', 'Review the original session'],
  unconfirmed: ['还没确认进程退出', '先确认它已停下', 'Exit unconfirmed', 'Confirm it has stopped'],
}
export function progressWords(state: ProgressStateT, lang: 'zh-Hans' | 'en' = 'zh-Hans') {
  const [summary, next, enSummary, enNext] = words[state]
  return lang === 'en' ? { summary: enSummary, next: enNext } : { summary, next }
}
