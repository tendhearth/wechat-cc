import { permissionCwd, PermissionDisplaySchema } from '@wechat-cc/protocol'
/**
 * 终端会话的纯规则(架构终态 E5,从 adapters/store/cli-session-store.ts 搬来):读时把库里的状态按 stale 规则折算成
 * 对外的一条、排序。不碰库、不碰 node。
 */
import type { CliSessionRow, CliSessionStatus, CliSessionView } from '../ports/cli-session'
import { stripMarkdown, summarizeOneLine, summarizeOneLineWithTruncation } from './one-line'

/** 「最近一句」「等你那一项」压成一行的上限(M4d 起从这件事的步来,是原文;读时压,同以前写 cli_sessions 时)。 */
export const CLI_SESSION_SUMMARY_MAX = 200
const said = (text: string | null): string | null => (text ? summarizeOneLine(stripMarkdown(text), CLI_SESSION_SUMMARY_MAX) || null : null)
/** 等你那一项多半是一条命令(`ls *.ts`):只压成一行,不当 markdown 去星号。 */
function pendingPermission(row: CliSessionRow): CliSessionView['pending'] {
  if (!row.pending_tool) return null
  const summary = summarizeOneLineWithTruncation(row.pending_summary ?? '', CLI_SESSION_SUMMARY_MAX)
  const truncated = summary.truncated || row.pending_truncated === 1 ? true : row.pending_truncated === 0 ? false : undefined
  let display: NonNullable<CliSessionView['pending']>['display']
  try {
    if (row.pending_display_json) display = PermissionDisplaySchema.safeParse(JSON.parse(row.pending_display_json)).data
  } catch { /* Old or malformed preview data cannot hide a pending approval. */ }
  const cwd = permissionCwd(row.pending_cwd)
  return { tool: row.pending_tool, summary: summary.text || null, since: row.pending_at ?? row.last_event_at,
    ...(display ? { display } : {}), ...(cwd ? { cwd } : {}), ...(truncated !== undefined ? { truncated } : {}),
    ...(row.pending_hash ? { ask: row.pending_hash } : {}),
  }
}

/** running / waiting 多久没事件就当 idle(读时判定,不跑定时器)。 */
export const CLI_SESSION_STALE_MS = 30 * 60_000

/** 读时折算:running / waiting 超过 STALE_MS 没事件 ⇒ idle。手机上的卡还在等的不算 —— 它落定时自己会收。 */
export function effectiveStatus(row: Pick<CliSessionRow, 'status' | 'last_event_at' | 'pending_until'>, now: number): { status: CliSessionStatus; stale: boolean } {
  if (row.status === 'waiting' && (row.pending_until ?? 0) > now) return { status: 'waiting', stale: false }
  if ((row.status === 'running' || row.status === 'waiting') && now - row.last_event_at > CLI_SESSION_STALE_MS) return { status: 'idle', stale: true }
  return { status: row.status, stale: false }
}

export function toCliSessionView(row: CliSessionRow, now: number): CliSessionView {
  const { status, stale } = effectiveStatus(row, now)
  return {
    session_id: row.session_id,
    code: row.session_id.slice(0, 6),
    source: row.source,
    status,
    stale,
    ...(row.unhooked ? { unhooked: true as const } : {}),
    project: basename(row.cwd),
    cwd: row.cwd,
    machine: row.machine,
    origin_agent: row.origin_agent,
    last_summary: said(row.last_summary),
    last_event_at: row.last_event_at,
    last_prompt_at: row.last_prompt_at,
    created_at: row.created_at,
    pending: status === 'waiting' ? pendingPermission(row) : null,
  }
}

/** 等你批准的在最前,其余按最近事件倒序(不按状态再分组 —— 主人要的是「刚刚谁动了」)。 */
export function sortCliSessionViews(views: CliSessionView[]): CliSessionView[] {
  return [...views].sort((a, b) => {
    const wa = a.status === 'waiting' ? 0 : 1, wb = b.status === 'waiting' ? 0 : 1
    if (wa !== wb) return wa - wb
    return b.last_event_at - a.last_event_at
  })
}

function basename(p: string): string {
  const parts = p.split(/[\\/]+/).filter(Boolean)
  return parts[parts.length - 1] ?? p
}
