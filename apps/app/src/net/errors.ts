import type { BackendCode } from '../backend/types'

const STALE = new Set(['permission_stale', 'question_stale', 'cli_permission_stale', 'stale', 'checkup_target_changed'])
/** daemon 的 409:这件事这一轮还在跑 / 上一条补充还没交付 / 会话正在回话。请求内容冲突另说,不能当排队。 */
const BUSY = new Set(['workbench_busy', 'input_delivery_busy', 'reply_sink_busy', 'chat_busy', 'cli_session_busy', 'busy', 'checkup_busy'])
/** 找不到:事项不在 / 还没有主人那条对话(页面当空对话)/ 原生会话读不了。 */
const NOT_FOUND = new Set(['matter_not_found', 'no_owner_chat', 'owner_chat_not_configured', 'unsupported', 'not_found', 'review_comment_not_found', 'memory_retraction_not_found', 'native_history_unsupported', 'checkup_run_unknown'])
/** daemon 这一块没接上(503):推送 / 跟 CC 说 / 连接 / 原生会话 / 待办。 */
const UNAVAILABLE = new Set(['push_not_wired', 'chat_not_wired', 'connections_not_wired', 'sessions_not_wired', 'voice_not_wired', 'cli_sessions_not_wired', 'cli_actions_not_wired', 'matters_not_wired', 'memory_nightly_not_wired', 'knowledge_not_wired', 'review_not_wired', 'todos_not_wired', 'workbench_not_wired', 'input_storage_unavailable', 'module_off', 'module_degraded', 'module_starting'])
/** 接着做电脑上的会话(spec 2026-10-01-tendhearth-continue-sessions D11):各有各的一句话,不能都说「没送到」。
 *  必须在 `invalid_` 前缀规则之前判(invalid_path ⇒ folder_missing)。后三个(裁决 R5):会话刚变(可重问预览再接)、
 *  没内容可带、已经接过了(不是错:页面重问预览、打开那件事)。 */
const SPECIFIC: ReadonlyMap<string, BackendCode> = new Map<string, BackendCode>([
  // Notebook errors keep the device paired; only the executor session can have ended.
  ['matter_ledger_forbidden','unavailable'],['matter_session_ended','cli_ended'],['matter_note_limit','unavailable'],
  ['notebook_invalid', 'invalid'], ['notebook_not_found', 'not_found'],
  ['notebook_not_owner', 'unavailable'], ['notebook_page_too_large', 'too_large'], ['notebook_unavailable', 'unavailable'],
  ['checkup_invalid_request', 'checkup_invalid'],
  // 拆开话题合并:后来又合过一次 ⇒ 主人得先拆后来那次;其余拆不开的是界面过时了
  ['later_merge', 'topic_later_merge'], ['into_gone', 'topic_gone'], ['private_topic', 'topic_private'], ['from_exists', 'stale'], ['undone', 'stale'],
  ['checkup_rate_limited', 'checkup_rate_limited'],
  ['goal_version_conflict', 'goal_version_conflict'], ['goal_decision_stale', 'goal_decision_stale'],
  ['goal_state_conflict', 'goal_state_conflict'], ['goal_request_conflict', 'goal_request_conflict'],
  ['standing_goals_off', 'standing_goals_off'], ['goal_project_required', 'goal_project_required'], ['goal_not_found', 'not_found'],
  ['input_stale', 'input_stale'], ['input_conflict', 'input_conflict'],
  ['native_session_busy', 'session_busy'], ['native_folder_busy', 'folder_busy'],
  ['unavailable_provider', 'provider_missing'], ['invalid_path', 'folder_missing'], ['provider_quota_exhausted', 'quota'], ['worktree_not_git', 'worktree_not_git'], ['worktree_dirty', 'worktree_dirty'],
  // 合回项目(2026-10-08):工作区还没提交 / 只能回电脑上自己合(项目有改动、不在分支上、快进不了)/ 项目里别的任务在跑。
  ['matter_parallel_not_ready', 'parallel_not_ready'],
  ['matter_parallel_snapshot_changed', 'parallel_snapshot_changed'],
  ['worktree_uncommitted', 'worktree_uncommitted'], ['project_dirty', 'merge_manual'], ['project_detached', 'merge_manual'], ['worktree_not_ff', 'merge_manual'], ['project_busy', 'project_busy'], ['worktree_branch_missing', 'worktree_branch_missing'], ['worktree_base_missing', 'worktree_base_missing'],
  ['native_history_changed', 'session_changed'], ['native_history_empty', 'session_empty'], ['native_session_already_managed', 'session_managed'],
  // 第一句(continueImported)时:记录在确认之后又变了(终端里的 Claude Code 还在写)/ 原会话已经不能直接接上 ⇒ 都按「会话刚变」说(final fix I1)
  ['external_close_confirmation_stale', 'session_changed'], ['restart_confirmation_required', 'session_changed'],
  // 额度用完交给另一位(spec continue-sessions §7-3):额度已恢复 / 接手人变了 / 现在没人能接 ⇒ 都是「情况变了」,页面重读详情
  ['quota_handoff_not_needed', 'handoff_changed'], ['quota_handoff_changed', 'handoff_changed'], ['quota_handoff_unavailable', 'handoff_changed'],
  // 回复里的语音附件(GET /m/api/chat/voice,2026-10-04):装不进中继一帧 / 电脑没设朗读,各有一句话。
  ['too_large', 'too_large'], ['no_voice_config', 'no_voice'],
  // 带图的一句 / 新事(2026-10-06):电脑上那几份暂存不在了(过期 / 已被用掉 / 不是这台手机传的)⇒ 请重新选图;
  // 电脑太旧、对话还不收图 ⇒ 说清楚要先更新电脑。必须在 `invalid_` 前缀规则之前判。
  ['invalid_attachment', 'images_gone'], ['images_not_supported', 'images_unsupported'],
  // 终端里的会话(2026-10-14):终端自己在问(主人在电脑前,没开码)/ 会话已结束 / 在别的电脑上(手机这口 v1 不转)。
  // 按住说话(2026-10-18):电脑上没配语音转文字 / 网络守护没放行 / 服务失败或太慢 / 没听出字 / 录音太大。
  ['no_stt_config', 'stt_not_configured'], ['stt_not_configured', 'stt_not_configured'], ['stt_blocked', 'stt_blocked'], ['stt_failed', 'stt_failed'], ['stt_timeout', 'stt_failed'], ['no_speech', 'no_speech'], ['audio_too_large', 'too_large'],
  // 做到条件成立为止(2026-10-20):检查命令格式不对 / 没开独立工作区 / 免审执行者不收。invalid_until 必须在 `invalid_` 前缀规则之前判。
  ['invalid_until', 'until_invalid'], ['until_requires_worktree', 'until_requires_worktree'], ['until_unattended_unsupported', 'until_unattended'],
  ['cli_not_actionable', 'cli_not_actionable'], ['cli_session_ended', 'cli_ended'], ['cli_session_remote', 'cli_remote'],
  // 撤掉这一轮(回退切片 4):确认过期 / 不是最新那轮 / 那轮已撤掉 ⇒ 都是「工作区刚变过」,重拉预览;停住 ⇒ 只读一句,回电脑上处理。
  ['rewind_confirmation_required', 'rewind_stale'], ['rewind_confirmation_stale', 'rewind_stale'], ['rewind_not_latest', 'rewind_stale'], ['review_round_discarded', 'rewind_stale'],
  ['rewind_needs_owner', 'rewind_needs_owner'], ['rewind_shared_folder', 'rewind_shared'], ['rewind_merged', 'rewind_merged'], ['rewind_ignored_conflict', 'rewind_ignored'],
  ['rewind_unavailable', 'rewind_unavailable'], ['not_worktree', 'rewind_unavailable'], ['rewind_noop', 'rewind_noop'], ['rewind_failed', 'rewind_failed'],
  // 行评论(切片 4):块变了 / 已发出 / 同 id 内容不同 / 草稿满了;评论不在了 ⇒ not_found(下面 NOT_FOUND)
  // 工作区脚本(2026-10-20):批准只在电脑上 / 已经在运行 / setup 在跑(跑完接着运行)/ 没有 run 脚本
  ['script_approval_required', 'scripts_unapproved'], ['script_needs_computer', 'scripts_unapproved'], ['script_running', 'script_running'], ['script_setup_running', 'script_queued'], ['no_scripts', 'no_scripts'],
  ['review_hunk_stale', 'hunk_stale'], ['review_comment_sent', 'comment_sent'], ['review_comment_conflict', 'comment_conflict'], ['review_comment_limit', 'comment_limit'],
])
const errOf = (body: unknown): string | null => {
  if (typeof body !== 'object' || body === null) return null
  const e = (body as { error?: unknown }).error
  return typeof e === 'string' ? e : null
}

/** 一条已到达的响应算不算失败、算哪种。成功 ⇒ null(之后再过 schema)。 */
export function mapPhoneError(status: number, body: unknown): BackendCode | null {
  const err = errOf(body)
  if (status === 401 || err === 'unauthorized' || err === 'auth_failed' || err === 'revoked') return 'revoked'
  const okFalse = typeof body === 'object' && body !== null && (body as { ok?: unknown }).ok === false
  if (!okFalse && status < 400) return null
  if (err && STALE.has(err)) return 'stale'
  if (err && BUSY.has(err)) return 'busy'
  const specific = err ? SPECIFIC.get(err) : undefined
  if (specific) return specific
  if (err && UNAVAILABLE.has(err)) return 'unavailable'
  if (status === 503 && err === 'unavailable') return 'unavailable'
  if (err && NOT_FOUND.has(err)) return 'not_found'
  if (err === 'invalid' || (err !== null && err.startsWith('invalid_'))) return 'invalid'
  return 'unknown'
}

/** 协议客户端拒绝请求的原因(client.ts 的 Error.message)。 */
export function transportErrorCode(e: unknown): BackendCode {
  const m = e instanceof Error ? e.message : ''
  if (m === 'auth_failed' || m === 'unauthorized' || m === 'revoked') return 'revoked'
  if (m === 'timeout') return 'timeout'
  if (m === 'frame_too_large' || m === 'binary_body_needs_v2') return 'unknown'
  return 'offline'
}
