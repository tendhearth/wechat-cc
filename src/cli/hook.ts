import { execFile } from 'node:child_process'
import { hookTerminalEnvironment, needsTerminalTty } from './hook-terminal-location'
import { terminalLocation } from '../../packages/protocol/src/terminal-location'
import { isPermissionCommandTool, permissionCwd, toolPermissionDisplay } from '@wechat-cc/protocol'
/**
 * hook.ts — `wechat-cc hook …`:终端 claude / codex / cursor 会话的 hooks 出口
 * (spec docs/superpowers/specs/2026-09-09-cli-hook-push-design.md)。
 *
 * 三块纯逻辑,cli.ts 只做拼装:
 *   1. normalizeHookPayload:两家的 hook JSON → daemon 认的 CliEvent(不认的事件回 null)
 *   2. postCliEvent:读 internal-api-info.json,POST /v1/cli/event;任何失败都只是 ok:false
 *   3. installHooks / uninstallHooks / hookStatus:幂等写 ~/.claude/settings.json、
 *      $CODEX_HOME/hooks.json 与 ~/.cursor/hooks.json;只动带自己标记的条目,别人的 hook 原样保留
 *
 * Cursor(2026-10-15):~/.cursor/hooks.json 是另一种形状(`{version:1,hooks:{<event>:[{command,timeout}]}}`,
 * 没有 type / statusMessage),事件名也不同(stop / beforeSubmitPrompt / sessionEnd /
 * beforeShellExecution / beforeMCPExecution);会话 id 是 conversation_id,目录是 workspace_roots[0]。
 * IDE 里的 agent 和终端 cursor-agent 都会触发,所以「Cursor」= 两者。Cursor 的 hook 一律同步等输出,
 * 权限类的答复是 `{"permission":"allow"|"deny"|"ask"}` —— 没拿到主人的决定一律 ask(让 Cursor 自己问,
 * 绝不替主人放行)。
 *
 * 回环守卫:daemon 自己经 SDK 拉起的 claude / codex 继承 daemon 的环境,daemon 启动时
 * 置 WECHAT_CC_DAEMON_CHILD=1(daemon/main.ts);hook 看到就直接退出,不然 daemon 的每个
 * 回合都会被推回微信。
 */
import { writeFileAtomic } from '../lib/json-file'
import { toolInputFacts } from '../domain/permission-rules/facts'
import { existsSync, readFileSync, mkdirSync, statSync, realpathSync, openSync, readSync, closeSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { hostname } from 'node:os'
import { readJsonFile } from '../lib/read-json-file'
import { machineIdleSeconds } from '../lib/machine-idle'
import { PRESENT_IDLE_S } from '../lib/owner-presence'
import type { CliEvent, CliSource } from '../app/cli-events'
import { lastAssistantText } from '../domain/cli-transcript'
import type { CliPermissionRequest, CliPermissionStatus } from '../app/cli-permission-relay'
import { readApiInfo } from './hook-api'

export type HookSource = CliSource

export { readApiInfo, shouldSkipHook, DAEMON_CHILD_ENV } from './hook-api'

/** 写进 hook 条目的 statusMessage,和 `hook <source>` 的命令尾巴一起当自家标记。 */
export const HOOK_STATUS_MESSAGE = 'wechat-cc → 微信'
const HOOK_TIMEOUT_SEC = 5
const TOOL_SUMMARY_MAX = 200
/** daemon 收得下的长度(CliPermissionRequest.summary / CliEventRequest.text)。超了整条会被拒:主人收不到请求,做完了也没人说。 */
const COMMAND_SUMMARY_MAX = 2000
const EVENT_TEXT_MAX = 4000
const clip = (s: string, max: number) => s.length > max ? s.slice(0, max - 1) + '…' : s

// ── 1. payload 归一化 ─────────────────────────────────────────────────────────

type Raw = Record<string, unknown>

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined
}

/**
 * harness 自己塞进会话的 prompt:/loop 唤醒(ScheduleWakeup 原样回灌 `/loop …`,或展开成
 * `<command-message>loop</command-message>`)、后台任务 / 监视器通知、system-reminder。
 * 它们会触发 UserPromptSubmit,但主人并没有回到键盘前 —— 2026-09-09 真机上一个自跑的
 * 循环每个 tick 都推了一条,就是因为把它们当成了主人的 prompt。
 */
export function isAutomatedPrompt(prompt: string): boolean {
  const p = prompt.trimStart()
  return /^\/loop\b/.test(p)
    || p.startsWith('<task-notification>')
    || p.startsWith('<system-reminder>')
    || /^<command-message>loop<\/command-message>/.test(p)
}

/** 工具参数摘要:有 command 就用 command(数组拼空格),否则 JSON 截断。 */
function toolSummary(input: unknown): { summary: string; truncated: boolean } {
  if (input === null || input === undefined) return { summary: '', truncated: false }
  if (typeof input === 'object') {
    const cmd = (input as Raw)['command']
    const command = typeof cmd === 'string' ? cmd : Array.isArray(cmd) ? cmd.map(String).join(' ') : undefined
    if (command !== undefined) return { summary: clip(command, COMMAND_SUMMARY_MAX), truncated: command.length > COMMAND_SUMMARY_MAX }
  }
  let s: string
  try { s = typeof input === 'string' ? input : JSON.stringify(input) } catch { s = String(input) }
  const truncated = s.length > TOOL_SUMMARY_MAX
  return { summary: clip(s, TOOL_SUMMARY_MAX), truncated }
}

export function summarizeToolInput(input: unknown): string {
  return toolSummary(input).summary
}

/**
 * 两家的 hook JSON → CliEvent。不认的事件 / 子代理 / 缺关键字段 → null(hook 静默退出)。
 * Claude 与 Codex 的 Stop 都带 last_assistant_message(Claude 文档明说别读 transcript,
 * 它会滞后);Claude 的权限走 Notification(permission_prompt),Codex 走 PermissionRequest。
 */
export function normalizeHookPayload(source: HookSource, raw: unknown): CliEvent | null {
  if (!raw || typeof raw !== 'object') return null
  if (source === 'cursor') return normalizeCursorPayload(raw as Raw)
  const r = raw as Raw
  if (str(r['agent_id'])) return null   // 子代理:主会话的 Stop 才是主人关心的
  const session_id = str(r['session_id'])
  const cwd = str(r['cwd'])
  const event = str(r['hook_event_name'])
  if (!session_id || !cwd || !event) return null
  const transcript = str(r['transcript_path'])
  const base: Omit<CliEvent, 'kind'> = transcript ? { source, session_id, cwd, transcript_path: transcript } : { source, session_id, cwd }
  const withText = (kind: CliEvent['kind'], text: string | undefined): CliEvent =>
    text ? { ...base, kind, text } : { ...base, kind }

  switch (event) {
    case 'Stop':
      return withText('stop', str(r['last_assistant_message']))
    case 'UserPromptSubmit':
      return isAutomatedPrompt(str(r['prompt']) ?? '') ? { ...base, kind: 'prompt', automated: true } : { ...base, kind: 'prompt' }
    case 'SessionEnd':
      return { ...base, kind: 'session_end' }
    // PermissionRequest 不是「事件」,是要答复的问题 —— 走 parsePermissionRequest。
    default:
      return null
  }
}

/**
 * 两家的 PermissionRequest hook JSON(形状相同:tool_name / tool_input)→ 中继请求。
 * 只有 hook 直接调的那一路会用;不是 PermissionRequest / 子代理 / 缺字段 → null。
 */
export function parsePermissionRequest(source: HookSource, raw: unknown): CliPermissionRequest | null {
  if (!raw || typeof raw !== 'object') return null
  if (source === 'cursor') return parseCursorPermission(raw as Raw)
  const r = raw as Raw
  if (r['hook_event_name'] !== 'PermissionRequest') return null
  if (str(r['agent_id'])) return null
  const session_id = str(r['session_id'])
  const cwd = str(r['cwd'])
  const tool_name = str(r['tool_name'])
  if (!session_id || !cwd || !tool_name) return null
  const input = r['tool_input']
  const { summary, truncated } = toolSummary(input)
  const display = toolPermissionDisplay(tool_name, input)
  const toolCwd = isPermissionCommandTool(tool_name) && input && typeof input === 'object'
    ? permissionCwd((input as Raw)['cwd']) : undefined
  const executionCwd = toolCwd ?? permissionCwd(cwd)
  const req: CliPermissionRequest = { source, session_id, cwd, tool_name, truncated,
    ...(summary ? { summary } : {}), ...(display ? { display } : {}), ...(executionCwd ? { execution_cwd: executionCwd } : {}),
  }
  // 放行规则(2026-10-19)要原文:命令不压缩(超过 2000 字不给),文件路径单列。拿不到就不给,daemon 那头不猜。
  const facts = toolInputFacts(r['tool_input'])
  if (facts.command) req.command = facts.command
  if (facts.paths.length) req.paths = facts.paths
  return req
}

// ── 1b. Cursor ────────────────────────────────────────────────────────────────

/** Cursor 的会话 id 与目录:conversation_id(没有再看 session_id)、workspace_roots[0](没有再看 cwd)。 */
function cursorIdent(r: Raw): Omit<CliEvent, 'kind'> | null {
  const session_id = str(r['conversation_id']) ?? str(r['session_id'])
  const roots = Array.isArray(r['workspace_roots']) ? r['workspace_roots'] : []
  const cwd = str(roots[0]) ?? str(r['cwd'])
  if (!session_id || !cwd) return null
  const transcript = str(r['transcript_path'])
  return transcript ? { source: 'cursor', session_id, cwd, transcript_path: transcript } : { source: 'cursor', session_id, cwd }
}

/**
 * Cursor 的 hook JSON → CliEvent。stop 不带最后一句(Cursor 没有 last_assistant_message),
 * 由 withCursorStopText 从 transcript 尾巴补;不认的事件 → null。
 */
export function normalizeCursorPayload(r: Raw): CliEvent | null {
  const base = cursorIdent(r)
  if (!base) return null
  switch (str(r['hook_event_name'])) {
    case 'stop':
      return { ...base, kind: 'stop' }
    case 'beforeSubmitPrompt':
      return isAutomatedPrompt(str(r['prompt']) ?? '') ? { ...base, kind: 'prompt', automated: true } : { ...base, kind: 'prompt' }
    case 'sessionEnd':
      return { ...base, kind: 'session_end' }
    default:
      return null
  }
}

/** beforeShellExecution / beforeMCPExecution → 中继请求;Shell 的摘要就是命令本身,MCP 的工具名带上 server。 */
export function parseCursorPermission(r: Raw): CliPermissionRequest | null {
  const event = str(r['hook_event_name'])
  if (event !== 'beforeShellExecution' && event !== 'beforeMCPExecution') return null
  const base = cursorIdent(r)
  if (!base) return null
  const { session_id, cwd } = base
  if (event === 'beforeShellExecution') {
    const command = str(r['command'])
    if (!command) return null
    const display = toolPermissionDisplay('Shell', command)
    const executionCwd = permissionCwd(r['cwd'])
    return { source: 'cursor', session_id, cwd, tool_name: 'Shell', ...toolSummary(command),
      ...(display ? { display } : {}), ...(executionCwd ? { execution_cwd: executionCwd } : {}),
    }
  }
  const tool = str(r['tool_name'])
  if (!tool) return null
  const server = str(r['mcp_server_name'])
  let input: unknown = r['tool_input']
  if (typeof input === 'string') { try { input = JSON.parse(input) } catch { /* 原样当文字 */ } }
  const { summary, truncated } = toolSummary(input)
  const tool_name = server ? `${server}:${tool}` : tool
  const display = typeof r['tool_input'] === 'object' ? toolPermissionDisplay(tool_name, input) : undefined
  const executionCwd = permissionCwd(r['cwd'])
  return { source: 'cursor', session_id, cwd, tool_name, truncated,
    ...(summary ? { summary } : {}), ...(display ? { display } : {}), ...(executionCwd ? { execution_cwd: executionCwd } : {}),
  }
}

const CURSOR_TRANSCRIPT_READ_MAX = 256 * 1024

function readTranscriptTail(path: string, max = CURSOR_TRANSCRIPT_READ_MAX): string {
  const size = statSync(path).size
  if (size <= max) return readFileSync(path, 'utf8')
  const fd = openSync(path, 'r')
  try {
    const buf = Buffer.alloc(max)
    readSync(fd, buf, 0, max, size - max)
    const s = buf.toString('utf8')
    return s.slice(s.indexOf('\n') + 1)
  } finally { closeSync(fd) }
}

/**
 * Cursor 的 stop:从 transcript 尾巴读最后一句助手的话补进 text。读不到 / 最后一行不是助手 ⇒ 原样
 * (daemon 那头没有最后一句也照样推「完成了」)。只对 cursor 的 stop 动手。永远不抛。
 */
export function withCursorStopText(ev: CliEvent, readFile: (p: string) => string = readTranscriptTail): CliEvent {
  if (ev.source !== 'cursor' || ev.kind !== 'stop' || ev.text || !ev.transcript_path) return ev
  try {
    const text = lastAssistantText(readFile(ev.transcript_path), 'cursor')
    return text ? { ...ev, text } : ev
  } catch { return ev }
}

/**
 * Cursor 权限类 hook 的 stdout。拿到主人的 allow / deny 就照答;其他(主人在场、没答、超时、
 * daemon 没跑……)一律 ask:让 Cursor 在本机问,绝不替主人放行。
 */
export function cursorPermissionOutput(decision: 'allow' | 'deny' | null): string {
  if (decision === 'allow') return JSON.stringify({ permission: 'allow' })
  if (decision === 'deny') return JSON.stringify({ permission: 'deny', user_message: '主人在微信里拒绝了这次操作', agent_message: 'The owner denied this action remotely (via WeChat). Do not retry it; ask the owner how to proceed.' })
  return JSON.stringify({ permission: 'ask' })
}

/** Cursor 非权限类 hook 的 stdout:beforeSubmitPrompt 要明说放行;其余给个空对象。 */
export function cursorEventOutput(raw: unknown): string {
  const event = raw && typeof raw === 'object' ? (raw as Raw)['hook_event_name'] : undefined
  return event === 'beforeSubmitPrompt' ? JSON.stringify({ continue: true }) : '{}'
}

const TTY_PROBE_MS = 35
type ProcessTtyProbe = (pid: number, timeout: number) => Promise<string>

const probeProcessTty: ProcessTtyProbe = (pid, timeout) => new Promise(resolve => {
  execFile('/bin/ps', ['-o', 'ppid=', '-o', 'tty=', '-p', String(pid)], { timeout, killSignal: 'SIGKILL' },
    (error, stdout) => resolve(error ? '' : stdout))
})

export async function hookTerminalLocation(options: {
  env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; ppid?: number; probe?: ProcessTtyProbe
} = {}) {
  const terminal = hookTerminalEnvironment(options.env, options.platform)
  if (!terminal || !needsTerminalTty(terminal)) return terminal
  const deadline = performance.now() + TTY_PROBE_MS
  let pid = options.ppid ?? process.ppid
  let timer: ReturnType<typeof setTimeout> | undefined
  const limit = new Promise<string>(resolve => { timer = setTimeout(() => resolve(''), TTY_PROBE_MS) })
  try {
    for (let depth = 0; depth < 6 && pid > 1; depth++) {
      const remaining = Math.floor(deadline - performance.now())
      if (remaining <= 0) break
      const output = await Promise.race([(options.probe ?? probeProcessTty)(pid, remaining), limit])
      const match = /^(\d+)\s+(\S+)$/.exec(output.trim())
      if (!match) break
      const [, parent, tty] = match
      const name = /^(?:tty)?(s[0-9]{1,8})$/.exec(tty ?? '')?.[1]
      if (name) return terminalLocation({ ...terminal, tty: `/dev/tty${name}` })
      pid = Number(parent)
    }
  } catch { /* An unavailable tty must never block reporting the event. */ }
  finally { if (timer !== undefined) clearTimeout(timer) }
  return terminal
}

/** 记到了终端位置才带上它和主机名;记不到 ⇒ 原样(别的平台、没从终端起的会话照旧不多带字段)。 */
export async function withTerminalLocation<T extends object>(payload: T): Promise<T & { machine?: string; terminal?: NonNullable<Awaited<ReturnType<typeof hookTerminalLocation>>> }> {
  const terminal = await hookTerminalLocation()
  return terminal ? { ...payload, machine: hostname(), terminal } : payload
}

/**
 * 给事件 / 权限请求补上「这台机是谁、有没有人在用」:主机名 + 本机空闲秒数。
 * 空闲探不到就不带(daemon 那头回落到别的信号)。
 */
export async function withMachineContext<T extends object>(payload: T, probe: () => Promise<number | null> = () => machineIdleSeconds()): Promise<T & { machine: string; idle_s?: number }> {
  let idle: number | null = null
  try { idle = await probe() } catch { idle = null }
  return idle === null ? { ...payload, machine: hostname() } : { ...payload, machine: hostname(), idle_s: Math.round(idle) }
}

// ── 2. POST 给 daemon ─────────────────────────────────────────────────────────

export interface PostCliEventOpts {
  fetchImpl?: typeof fetch
  timeoutMs?: number
}

export type PostCliEventResult =
  | { ok: true; action?: string }
  | { ok: false; reason: string }


/**
 * POST /v1/cli/event。永远不抛:daemon 没跑、超时、非 2xx 都只是 ok:false。
 */
export async function postCliEvent(stateDir: string, ev: CliEvent, opts: PostCliEventOpts = {}): Promise<PostCliEventResult> {
  const api = readApiInfo(stateDir)
  if ('reason' in api) return { ok: false, reason: api.reason }
  const f = opts.fetchImpl ?? fetch
  try {
    const res = await f(`${api.baseUrl}/v1/cli/event`, {
      method: 'POST',
      headers: { 'authorization': `Bearer ${api.token}`, 'content-type': 'application/json' },
      body: JSON.stringify(ev.text ? { ...ev, text: clip(ev.text, EVENT_TEXT_MAX) } : ev),
      signal: AbortSignal.timeout(opts.timeoutMs ?? 3000),
    })
    if (!res.ok) return { ok: false, reason: `http_${res.status}` }
    let action: string | undefined
    try { action = (await res.json() as { action?: string }).action } catch { /* body 不重要 */ }
    return action ? { ok: true, action } : { ok: true }
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) }
  }
}

// ── 2b. 权限中继(§6.3):登记 + 轮询,总时限 hook 自己掐 ───────────────────────

/** Codex / Cursor 的 hook 等多久。Codex 改时限要主人重新确认一次;Cursor 等 hook 时自己不问。都不加长。 */
export const RELAY_TOTAL_MS = 125_000
/**
 * Claude Code 等多久(同 daemon 侧上限 CLI_PERMISSION_MAX_WAIT_MS)。能等这么久是因为它不挡终端:选择框一直在、随时能答
 * (2026-12-30 用 2.1.358 实测)。但主人在终端里答了,它**不会**告诉 hook(会话退出时才发 SIGTERM),所以靠 opts.idle 看人回来没有。
 */
export const CLAUDE_RELAY_TOTAL_MS = 12 * 3600_000
/** 问结果时本机 daemon 没回话,隔一会儿再试,连着这么多次才算了。 */
const RELAY_RETRIES = 3
const RELAY_RETRY_MS = 2000
/** 一次 GET 最多挂多久(daemon 封顶 25s)。 */
export const RELAY_POLL_MS = 20_000

export interface RelayPermissionOpts {
  fetchImpl?: typeof fetch
  totalMs?: number
  pollMs?: number
  now?: () => number
  /** 会话退出了 ⇒ 告诉 daemon 收掉卡。 */
  signal?: AbortSignal
  /** 这台电脑空闲了几秒。等着等着有人动了 ⇒ 主人回来了,在终端里答(多半已经答了):收卡,同「人在电脑前就在电脑上问」。 */
  idle?: () => Promise<number | null>
  sleep?: (ms: number) => Promise<void>
}

export interface RelayPermissionResult {
  decision: 'allow' | 'deny' | null
  /** 为什么没拿到决定:owner_present / timeout / undelivered / cancelled / daemon_not_running / http_xxx / deadline … */
  status: string
}

export const relayTotalMs = (source: HookSource): number => source === 'claude' ? CLAUDE_RELAY_TOTAL_MS : RELAY_TOTAL_MS

/**
 * 没拿到决定,终端是不是还在问主人 —— 是才补一条「等你批准」。没到点卡就收了,是因为那条会话已经往前走了
 * (又说了话 / 做完了 / 退出了),再补一条会把它重新挂成「等你」。
 */
export function terminalStillAsks(status: string, source: HookSource, elapsedMs: number): boolean {
  if (status === 'cancelled') return false
  return status !== 'timeout' || elapsedMs >= relayTotalMs(source)
}

/**
 * 把一条 PermissionRequest 送去微信问主人。拿到 allow / deny 才算有决定;其他一律
 * decision:null,让终端自己弹提示(hook 什么都不输出)。永远不抛。
 */
export async function relayPermission(stateDir: string, req: CliPermissionRequest, opts: RelayPermissionOpts = {}): Promise<RelayPermissionResult> {
  const api = readApiInfo(stateDir)
  if ('reason' in api) return { decision: null, status: api.reason }
  const f = opts.fetchImpl ?? fetch
  const now = opts.now ?? (() => Date.now())
  const totalMs = opts.totalMs ?? relayTotalMs(req.source)
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>(r => { setTimeout(r, ms) }))
  const within = (ms: number) => opts.signal ? AbortSignal.any([AbortSignal.timeout(ms), opts.signal]) : AbortSignal.timeout(ms)
  const pollMs = opts.pollMs ?? RELAY_POLL_MS
  const headers = { 'authorization': `Bearer ${api.token}`, 'content-type': 'application/json' }
  const deadline = now() + totalMs
  let hash: string
  try {
    const res = await f(`${api.baseUrl}/v1/cli/permission`, {
      method: 'POST', headers, body: JSON.stringify({ ...req, deadline_at: deadline }),
      signal: AbortSignal.timeout(Math.max(1, Math.min(totalMs, 5000))),
    })
    if (!res.ok) return { decision: null, status: `http_${res.status}` }
    const body = await res.json() as { status?: string; hash?: string }
    if (body.status !== 'pending' || !body.hash) return { decision: null, status: body.status ?? 'bad_response' }
    hash = body.hash
  } catch (err) {
    return { decision: null, status: err instanceof Error ? err.message : String(err) }
  }
  const url = `${api.baseUrl}/v1/cli/permission?hash=${encodeURIComponent(hash)}`
  const abandon = async (status: string): Promise<RelayPermissionResult> => {
    try { await f(`${url}&abandon=1`, { method: 'GET', headers, signal: AbortSignal.timeout(1000) }) }
    catch { /* The server also expires its own copy by the original deadline. */ }
    return { decision: null, status }
  }
  let failures = 0, back = false
  while (now() < deadline) {
    if (opts.signal?.aborted) return abandon('cancelled')
    const budget = Math.max(1, deadline - now())
    // 1 而不是 0:0 只看这台自己的登记,转给家里的那条要真的去问一声
    const waitMs = back ? 1 : Math.min(pollMs, budget)
    let status: CliPermissionStatus
    try {
      const res = await f(`${url}&wait_ms=${waitMs}`, {
        method: 'GET', headers, signal: within(Math.min(budget, waitMs + 5000)),
      })
      if (!res.ok) return abandon(`http_${res.status}`)
      status = (await res.json() as { status?: CliPermissionStatus }).status ?? 'unknown'
      failures = 0
    } catch (err) {
      if (opts.signal?.aborted) return abandon('cancelled')
      if (now() >= deadline) return abandon('deadline')
      if (++failures >= RELAY_RETRIES) return abandon(err instanceof Error ? err.message : String(err))
      await sleep(RELAY_RETRY_MS)
      continue
    }
    if (now() >= deadline) break
    if (status === 'allow' || status === 'deny') return { decision: status, status }
    if (status === 'timeout' || status === 'undelivered') return { decision: null, status }
    if (status !== 'pending') return abandon(status)
    const idle = opts.idle ? await opts.idle().catch(() => null) : null
    if (idle !== null && idle < PRESENT_IDLE_S) {
      // 探的这一会儿里可能已经有了结果(主人刚在手机上批了 / 那一轮做完了):再问一次,以它为准。
      if (back) return abandon('owner_present')
      back = true
    } else back = false
  }
  return abandon('deadline')
}

/**
 * hook 往 stdout 写的答复。两家形状一致(Codex 照抄了 Claude 的):
 * hookSpecificOutput.decision.behavior = allow | deny。
 */
export function permissionDecisionOutput(decision: 'allow' | 'deny'): string {
  const d = decision === 'allow'
    ? { behavior: 'allow' }
    : { behavior: 'deny', message: '主人在微信里拒绝了这次操作' }
  return JSON.stringify({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: d } })
}

// ── 3. 安装 / 卸载 / 状态 ─────────────────────────────────────────────────────

/**
 * hook 的命令行。源码模式 process.execPath 是 bun,要带上 cli.ts;编译包里
 * process.execPath 就是 wechat-cc-cli(与 bootstrap/mcp-specs.ts 同一套判断)。
 * 双引号在 bash 与 PowerShell 里都认。
 */
export function hookCommandLine(o: { execPath: string; compiled: boolean; cliEntry: string; source: HookSource }): string {
  const q = (s: string) => `"${s}"`
  return o.compiled
    ? `${q(o.execPath)} hook ${o.source}`
    : `${q(o.execPath)} ${q(o.cliEntry)} hook ${o.source}`
}

export function claudeSettingsPath(home: string): string {
  return join(home, '.claude', 'settings.json')
}

export function codexHooksPath(home: string, env: Record<string, string | undefined>): string {
  const explicit = env['CODEX_HOME']
  if (!explicit) return join(home, '.codex', 'hooks.json')
  // Codex home-dir canonicalizes only an explicit, existing directory. Discovery
  // then joins hooks.json; resolving the file itself would change its trust key.
  let dir = resolve(explicit)
  try { if (statSync(dir).isDirectory()) dir = realpathSync(dir) } catch { /* Installer may create a missing home; no trust can exist there yet. */ }
  return join(dir, 'hooks.json')
}

/** Cursor 的用户级 hooks(IDE 与 cursor-agent 共用)。 */
export function cursorHooksPath(home: string): string {
  return join(home, '.cursor', 'hooks.json')
}

export interface HookHandler { type: string; command?: string; statusMessage?: string; [k: string]: unknown }
interface MatcherGroup { matcher?: string; hooks: HookHandler[]; [k: string]: unknown }
interface HooksFile { hooks?: Record<string, MatcherGroup[]>; [k: string]: unknown }

/** PermissionRequest 要等答复,所以是同步的;时限要盖过 RELAY_TOTAL_MS / CLAUDE_RELAY_TOTAL_MS。 */
const PERMISSION_HOOK_TIMEOUT_SEC = 150
const CLAUDE_PERMISSION_HOOK_TIMEOUT_SEC = CLAUDE_RELAY_TOTAL_MS / 1000 + 30

/**
 * 两家要挂的事件一样:三个事件 fire-and-forget(async),PermissionRequest 同步等微信。
 * Claude 的 Notification(permission_prompt)不挂 —— PermissionRequest 已经覆盖,再挂会重复提醒。
 */
const EVENTS: Record<Exclude<HookSource, 'cursor'>, { event: string; matcher?: string; sync?: boolean }[]> = {
  claude: [
    { event: 'SessionStart', sync: true },
    { event: 'Stop' },
    { event: 'PermissionRequest', sync: true },
    { event: 'UserPromptSubmit' },
    { event: 'SessionEnd' },
  ],
  codex: [
    { event: 'SessionStart', sync: true },
    { event: 'Stop' },
    { event: 'PermissionRequest', sync: true },
    { event: 'UserPromptSubmit' },
    { event: 'SessionEnd' },
  ],
}

function isOurs(h: HookHandler, source: HookSource): boolean {
  if (h.type !== 'command') return false
  if (h.statusMessage === HOOK_STATUS_MESSAGE) return true
  return typeof h.command === 'string' && new RegExp(`(^|\\s)hook ${source}\\s*$`).test(h.command)
}

/** Includes positions: Codex persists trust by source path + event + group/handler index. */
export function ownedHookDefinitions(file: string, source: HookSource): Array<{ event: string; groupIndex: number; handlerIndex: number; matcher?: string; handler: HookHandler }> {
  const out: ReturnType<typeof ownedHookDefinitions> = []
  for (const [event, groups] of Object.entries(readHooksFile(file).hooks ?? {})) {
    if (!Array.isArray(groups)) continue
    groups.forEach((g, groupIndex) => (g.hooks ?? []).forEach((handler, handlerIndex) => {
      if (isOurs(handler, source)) out.push({ event, groupIndex, handlerIndex, ...(g.matcher === undefined ? {} : { matcher: g.matcher }), handler })
    }))
  }
  return out
}

function readHooksFile(file: string): HooksFile {
  if (!existsSync(file)) return {}
  try {
    const parsed = readJsonFile<unknown>(file)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object')
    return parsed as HooksFile
  } catch (err) {
    // 这个文件里还有主人别的设置;解析不了就别碰,让他自己修。
    throw new Error(`cannot parse ${file}: ${err instanceof Error ? err.message : String(err)}`)
  }
}

function writeHooksFile(file: string, cfg: HooksFile): void {
  mkdirSync(dirname(file), { recursive: true })
  // 主人家目录里的配置:常被 stow / chezmoi 链到 dotfiles,写到链接指向的真文件,别把链接换掉。
  writeFileAtomic(file, JSON.stringify(cfg, null, 2) + '\n', { followSymlink: true })
}

/** 去掉自家条目;返回删掉的 handler 数。空组、空事件键一并收掉。 */
function stripOurs(cfg: HooksFile, source: HookSource): number {
  if (!cfg.hooks) return 0
  let removed = 0
  for (const [event, groups] of Object.entries(cfg.hooks)) {
    if (!Array.isArray(groups)) continue
    const kept: MatcherGroup[] = []
    for (const g of groups) {
      const hooks = Array.isArray(g?.hooks) ? g.hooks : []
      const mine = hooks.filter(h => isOurs(h, source)).length
      removed += mine
      const rest = hooks.filter(h => !isOurs(h, source))
      if (rest.length > 0) kept.push({ ...g, hooks: rest })
      else if (mine === 0) kept.push(g)   // 本来就是空组,不是我们的,别动
    }
    if (kept.length > 0) cfg.hooks[event] = kept
    else delete cfg.hooks[event]
  }
  return removed
}

export function installHooks(file: string, source: HookSource, command: string): { changed: boolean; reconfirmationRequired?: boolean } {
  if (source === 'cursor') return installCursorHooks(file, command)
  const cfg = readHooksFile(file)
  const before = JSON.stringify(cfg)
  const oldDefinitions = source === 'codex' ? ownedHookDefinitions(file, source) : []
  // Freeze Codex's existing trust identities, including their array positions. Unrelated
  // handlers added later must not make an idempotent install strip-and-append ours.
  if (source === 'codex' && oldDefinitions.length === EVENTS.codex.length && EVENTS.codex.every(({ event, sync }) => {
    const defs = oldDefinitions.filter(d => d.event === event)
    const expected = codexHandler(command, event, !!sync), actual = defs[0]?.handler
    return defs.length === 1 && defs[0]!.matcher === undefined && !!actual && Object.keys(actual).length === Object.keys(expected).length && Object.entries(expected).every(([key, value]) => actual[key] === value)
  })) return { changed: false }
  stripOurs(cfg, source)
  cfg.hooks ??= {}
  for (const { event, matcher, sync } of EVENTS[source]) {
    const handler: HookHandler = source === 'codex' ? codexHandler(command, event, !!sync) : sync
      ? { type: 'command', command, timeout: event === 'SessionStart' ? 1 : CLAUDE_PERMISSION_HOOK_TIMEOUT_SEC, async: false, statusMessage: HOOK_STATUS_MESSAGE }
      : { type: 'command', command, timeout: HOOK_TIMEOUT_SEC, async: true, statusMessage: HOOK_STATUS_MESSAGE }
    const group: MatcherGroup = matcher ? { matcher, hooks: [handler] } : { hooks: [handler] }
    ;(cfg.hooks[event] ??= []).push(group)
  }
  const after = JSON.stringify(cfg)
  if (after === before) return { changed: false }
  writeHooksFile(file, cfg)
  return { changed: true, ...(source === 'codex' && oldDefinitions.length > 0 ? { reconfirmationRequired: true } : {}) }
}

/**
 * 早先接上的 Claude Code,权限那一条还写着 150 秒:它到点就把 hook 掐了,等不了更久。只改自家那一条的这个数,
 * 而且只改我们自己写下的旧值;主人改过的、别人的、没装的都不动。返回改没改。
 */
export function extendClaudePermissionTimeout(file: string, dryRun = false): boolean {
  if (!existsSync(file)) return false
  const cfg = readHooksFile(file)
  let changed = false
  for (const group of cfg.hooks?.['PermissionRequest'] ?? []) for (const h of Array.isArray(group?.hooks) ? group.hooks : []) {
    if (!isOurs(h, 'claude') || h['timeout'] !== PERMISSION_HOOK_TIMEOUT_SEC) continue
    h['timeout'] = CLAUDE_PERMISSION_HOOK_TIMEOUT_SEC
    changed = true
  }
  if (changed && !dryRun) writeHooksFile(file, cfg)
  return changed
}

/** Trust contract: keep these bytes independent of Claude timeouts, branding and CC version. */
function codexHandler(command: string, event: string, sync: boolean): HookHandler {
  return { type: 'command', command, timeout: event === 'SessionStart' ? 1 : event === 'PermissionRequest' ? 150 : 5, async: !sync, statusMessage: 'wechat-cc → 微信' }
}

export function uninstallHooks(file: string, source: HookSource): { changed: boolean; removed: number } {
  if (!existsSync(file)) return { changed: false, removed: 0 }
  if (source === 'cursor') return uninstallCursorHooks(file)
  const cfg = readHooksFile(file)
  const removed = stripOurs(cfg, source)
  if (removed === 0) return { changed: false, removed: 0 }
  if (cfg.hooks && Object.keys(cfg.hooks).length === 0) delete cfg.hooks
  writeHooksFile(file, cfg)
  return { changed: true, removed }
}

export function hookStatus(file: string, source: HookSource): { installed: boolean; command: string | null } {
  if (!existsSync(file)) return { installed: false, command: null }
  let cfg: HooksFile
  try { cfg = readHooksFile(file) } catch { return { installed: false, command: null } }
  if (source === 'cursor') {
    for (const entries of Object.values((cfg.hooks ?? {}) as Record<string, unknown>)) {
      for (const h of (Array.isArray(entries) ? entries : [])) if (isOursCursor(h)) return { installed: true, command: h.command ?? null }
    }
    return { installed: false, command: null }
  }
  for (const groups of Object.values(cfg.hooks ?? {})) {
    if (!Array.isArray(groups)) continue
    for (const g of groups) {
      for (const h of (Array.isArray(g?.hooks) ? g.hooks : [])) {
        if (isOurs(h, source)) return { installed: true, command: h.command ?? null }
      }
    }
  }
  return { installed: false, command: null }
}

/** Old installations still count as installed, but need reconciliation to gain SessionStart. */
export function hasSessionStartHook(file: string, source: HookSource): boolean {
  if (source === 'cursor') return true
  try {
    return (readHooksFile(file).hooks?.['SessionStart'] ?? []).some(g =>
      g.hooks?.some(h => isOurs(h, source) && h.async === false && h.timeout === 1))
  } catch { return false }
}

// ── 3b. Cursor 的 hooks.json ─────────────────────────────────────────────────

/** `{ version: 1, hooks: { <event>: [{ command, timeout }] } }`;条目没有 type / statusMessage,只能认命令尾巴。 */
interface CursorHookEntry { command?: string; timeout?: number; [k: string]: unknown }

/**
 * Cursor 先只「看」不「拍」(10-15 定):挂 stop / beforeSubmitPrompt / sessionEnd。
 * beforeShellExecution / beforeMCPExecution 不挂 —— 它们对**每一条**命令都触发(不只 Cursor 本来要问的),
 * 我们拿不到决定时只能回 ask,等于关掉 Cursor 自己的 auto-run / 白名单,离开时连 ls 都会发微信卡片。
 * 转换与回话代码保留(cursorPermissionRequest / 决定映射),真机确认 Cursor 对空输出的行为后再开。
 * beforeReadFile / afterFileEdit 之类也不挂:前者每读一个文件都会触发,后者不是主人关心的节点。
 */
const CURSOR_EVENTS: { event: string; sync?: boolean }[] = [
  { event: 'stop' },
  { event: 'beforeSubmitPrompt' },
  { event: 'sessionEnd' },
]

function isOursCursor(h: unknown): h is CursorHookEntry {
  return !!h && typeof h === 'object' && typeof (h as CursorHookEntry).command === 'string' && /(^|\s)hook cursor\s*$/.test((h as CursorHookEntry).command!)
}

function stripOursCursor(cfg: HooksFile): number {
  if (!cfg.hooks || typeof cfg.hooks !== 'object') return 0
  const hooks = cfg.hooks as Record<string, unknown>
  let removed = 0
  for (const [event, entries] of Object.entries(hooks)) {
    if (!Array.isArray(entries)) continue
    const kept = entries.filter(h => !isOursCursor(h))
    removed += entries.length - kept.length
    if (kept.length === entries.length) continue
    if (kept.length > 0) hooks[event] = kept
    else delete hooks[event]
  }
  return removed
}

function installCursorHooks(file: string, command: string): { changed: boolean } {
  const cfg = readHooksFile(file)
  const before = JSON.stringify(cfg)
  stripOursCursor(cfg)
  cfg['version'] ??= 1
  const hooks = (cfg.hooks ??= {}) as unknown as Record<string, CursorHookEntry[]>
  for (const { event, sync } of CURSOR_EVENTS) {
    ;(hooks[event] ??= []).push({ command, timeout: sync ? PERMISSION_HOOK_TIMEOUT_SEC : HOOK_TIMEOUT_SEC })
  }
  if (JSON.stringify(cfg) === before) return { changed: false }
  writeHooksFile(file, cfg)
  return { changed: true }
}

function uninstallCursorHooks(file: string): { changed: boolean; removed: number } {
  const cfg = readHooksFile(file)
  const removed = stripOursCursor(cfg)
  if (removed === 0) return { changed: false, removed: 0 }
  writeHooksFile(file, cfg)
  return { changed: true, removed }
}
