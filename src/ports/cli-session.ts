import type { TerminalLocation } from '@wechat-cc/protocol'
import { type PermissionDisplay } from '@wechat-cc/protocol'
/**
 * 终端会话登记处的口(架构终态 E5):库里一行、对外的一条、身份、store。实现在
 * src/adapters/store/cli-session-store.ts(v76 `cli_sessions`);app 的 hook 事件判定(cli-events)只经这里认它们的形状。
 * 读时折算 / 排序是纯函数,在 src/domain/cli-session-view.ts。只有类型,没有逻辑。
 */

export type CliSessionStatus = 'running' | 'waiting' | 'idle' | 'ended'
/** 同 cli-events.ts 的 CliSessionSource;这里单写一份是为了不和 hub 互相 import(depcruise no-circular 连 type 也算)。 */
type CliSource = 'claude' | 'codex' | 'cursor' | 'agy'

/** 读出来的一行:status / last_summary / pending_* 是从那件事推的(M4d,表里没有这几列)。 */
export interface CliSessionRow {
  session_id: string
  source: CliSource
  cwd: string
  machine: string | null
  terminal_json?: string | null
  transcript_path: string | null
  origin_agent: string | null
  status: CliSessionStatus
  last_event_at: number
  last_prompt_at: number | null
  last_summary: string | null
  pending_tool: string | null
  pending_summary: string | null
  pending_at: number | null
  pending_display_json?: string | null
  pending_cwd?: string | null
  pending_truncated?: number | null
  /** 手机上那张卡等到几点;没有 ⇒ 没有卡在等(终端自己在问)。 */
  pending_until?: number | null
  /** 那张卡是哪一条请求的码。 */
  pending_hash?: string | null
  created_at: number
  unhooked?: 1 | null
}

/** 对外(内部 API / 手机)的一条:状态已按 stale 规则折算。 */
export interface CliSessionView {
  session_id: string
  /** 微信「看 码」「@码」用的短码(会话 id 前 6 位)。 */
  code: string
  source: CliSource
  status: CliSessionStatus
  /** 库里记的是 running / waiting,但超过 30 分钟没事件 ⇒ 折算成 idle。 */
  stale: boolean
  project: string
  cwd: string
  machine: string | null
  origin_agent: string | null
  last_summary: string | null
  last_event_at: number
  last_prompt_at: number | null
  created_at: number
  unhooked?: true
  /** 等批准的那一项;只在 status='waiting' 时有。 */
  pending: { tool: string; summary: string | null; since: number; display?: PermissionDisplay; cwd?: string; truncated?: boolean; /** 这张卡是哪一条请求:能不能拍、拍的是哪条,只认它,别按会话去猜(同一条会话能同时问好几件事)。 */ ask?: string } | null
  /** 这条会话的那件事(kind='terminal',M4a 起);还没有 ⇒ 不带。App 的终端行点进 /matter/<id>(M4c)。 */
  matter_id?: string
}

export interface CliSessionIdentity {
  session_id: string
  source: CliSource
  cwd: string
  machine?: string | undefined
  terminal?: TerminalLocation | undefined
  transcript_path?: string | undefined
  origin_agent?: string | undefined
}

export interface CliSessionListOptions {
  includeEnded?: boolean
  includeUnhooked?: boolean
  limit?: number
  /** 只要这一条,多久以前的、结束没结束都给(从搜索、话题、小卡点回来的)。 */
  sessionId?: string
}

export interface CliSessionStore {
  /** 见到一条事件:没有就建,有就刷新身份字段与 last_event_at。 */
  touch(id: CliSessionIdentity, at: number): void
  /** 刷新 last_event_at;主人发问(promptAt)⇒ 记最近一次发问。状态 / 最近一句 / 等你那一项不在这里写,从那件事推(M4d)。 */
  seen(sessionId: string, at: number, extra?: { promptAt?: number }): void
  get(sessionId: string): CliSessionRow | null
  /** 按会话 id 前缀找(不分大小写),不含已结束的;多条命中取最近有事件的。 */
  findByPrefix(prefix: string): CliSessionRow | null
  /** 最近有事件的在前。 */
  list(opts?: CliSessionListOptions): CliSessionRow[]
  prune(now: number): void
}
