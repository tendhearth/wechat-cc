import { redactPreviewText, toolApprovalInput } from '../../../domain/workbench/tool-input-preview'
import { toolArgumentEvidence } from '../tool-argument-evidence'
import { boundedPermissionDisplay, permissionCwd, toolPermissionDisplay, type PermissionDisplay } from '@wechat-cc/protocol'
import { taskEnvironment } from '../task-environment'
import { makePausableTimers, type PausableTimer } from '../../../lib/pausable-timers'
import { codexBreakdown, sumTurnUsage, type TurnUsage } from '../../../domain/turn-usage'
import { makeProcessTreeFreezer } from '../../../lib/process-tree-freeze'
import { realpathSync } from 'node:fs'
import type { AgentInputAcceptance, AgentAttachment, AgentEvent, AgentExecutionModel, AgentProject, AgentProvider, AgentSession, AgentWorkbenchRuntime, SpawnContext } from '../../../ports/agent-provider'
import { spawnCodexAppServerProcess, type CodexAppServerSpawn } from './codex-app-server-process'
import { wrapForProcessTree } from '../../../lib/jobspawn'
import { discoverWorkbenchCodexConfig, workbenchCodexArgs, workbenchCodexEnv, workbenchCodexNativeConfig } from './codex-config'
import { validateUserInputAnswers, validateUserInputRequest } from '../../workbench/user-input'
import { needsBoundExecution } from '../../workbench/permission-command'
import { permissionDenialMessage } from '../../../domain/permission-denial'
import { codexActivityEvent, codexItemId } from './codex-activity'
import { codexMcpApproval, supportsCodexMcpApproval } from './codex-mcp-approval'
import { codexNativeCapabilityNotice } from '../../workbench/native-capability-notice'
import { discoverCodexModels } from './codex-model-catalog'
import { executionModel, nativeModelId, readCodexModelCatalog } from '../../../domain/workbench/native-model-catalog'

import { codexErrorEvent, codexRpcError } from './codex-execution-error'
import { CodexChildOccurrence } from './codex-runtime'
import { redactSecrets } from '../../../domain/cli-transcript'
import { codexAppServerErrorCode, codexErrorCode, codexTimeoutsFromEnv, type CodexTimeouts } from './codex-errors'
import { isAuthFail } from '../../../domain/auth-fail'
import { APP_VERSION } from '../../../lib/app-version'
import { codexCallTarget, codexTargetFromConfig, codexTargetToCall, type ResolveCodexTargetOptions } from '../../../lib/codex-target'
import type { CallTarget } from '../../../lib/call-classifier'
import {MATTER_TOOL_NAMES,type MatterMcpFactory} from '../matter-mcp'

type RpcId = string | number
// The JSONL boundary is checked below before any request is routed or action accepted.
type ObjectValue = Record<string, any>
interface Message { id?: RpcId; method?: string; params?: ObjectValue; result?: ObjectValue; error?: { code?: number; message?: string } }
interface Options {
  /**
   * codex 可执行文件。给函数 ⇒ 每次 spawn / 列模型时现取(3c 第 3 步,2026-10-22):CLI 升级换了路径,
   * 下一个会话就用新的;已经起来的会话是自己那个子进程,不受影响,不打断(设计稿 §4.1 ①)。
   */
  codexPathOverride: string | (() => string); model?: string; rpcTimeoutMs?: number; closeTimeoutMs?: number
  /** 守护:按 codex 配置层预测端点时的注入(测试给临时 CODEX_HOME / systemDir;缺省 = 子进程的环境)。 */
  codexTargetOptions?: () => Omit<ResolveCodexTargetOptions, 'cwd' | 'overrides'>
  /** 边界超时(arch backlog #4 第 2 步);缺省读环境变量,见 core/codex-errors。 */
  timeouts?: CodexTimeouts
  /** 测试接缝:起子进程的那一下(缺省 codex-app-server-process.ts)。对话侧的剧本替身从这里接进来。 */
  spawnProcess?: CodexAppServerSpawn
  matterMcp?: MatterMcpFactory
}
export type CodexAppServerOptions = Options
/**
 * 对话侧(微信 / App 的聊天,B1 2026-10-25)起 app-server 的差别。工作台不传 ⇒ 行为一字不变。
 *
 *   - 沙箱 / 审批来自 compilePolicy('codex')(审批永远不问人:never,访客 untrusted 也一律拒),不是工作台钉死的
 *     workspace-write + on-request;起线程后照样核对 codex 报回来的策略,对不上就不开(fail closed)。
 *   - 工具配置是 daemon 给的 wechat / delegate / 插件 MCP(按会话令牌与档位),作为**线程**配置传(不进 argv:
 *     令牌不出现在 ps 里);不读、不关主人自己的 MCP(和以前 SDK 一样继承主人的 codex 配置)。
 *   - 事件按对话的老形状:每条完整的助理消息一个 text(ownSegment),每个工具类条目一个 tool_call
 *     (MCP 带 server / tool),不发逐字增量、不发工作台的活动时间线。
 *   - codex 发来的提问请求一律拒(对话没有界面接它们),不当成协议错误停掉会话。审批请求(命令 / 改文件 / MCP 调用)
 *     只在给了 `approve` 时交给它(主人对话的 on-request,2026-10-26:codex-chat-gate.ts 逐条过 authorize);
 *     没给 ⇒ 一律拒。核实不了 / 显示不全的审批请求在对话里只拒这一条、记一行,不停会话(工作台是停任务)。
 *   - 取消:中断确认后这一轮就以「已停止」收尾,不等 turn/completed。
 */
export interface CodexChatProfile {
  sandbox: 'read-only' | 'workspace-write' | 'danger-full-access'
  approvalPolicy: 'untrusted' | 'on-request' | 'never'
  /** thread/start 与 thread/resume 的 `config` 覆盖(mcp_servers / web_search / model_reasoning_effort …)。 */
  config: Record<string, unknown>
  /** 子进程环境。对话侧和以前的 SDK 一样继承 daemon 的环境(codex 的登录 / 代理从这里来)。 */
  env: NodeJS.ProcessEnv
  /** 非致命的事件(被拒的请求、错误条目)记一行。 */
  log?: (tag: string, line: string) => void
  /**
   * 审批 on-request 时,codex 报上来要批的那一条交给谁答(true ⇒ accept)。只在 approvalPolicy 是 on-request 时给;
   * 不给 ⇒ 审批请求一律拒。signal:这一轮停了 / 会话关了 ⇒ 中止,迟到的答复不再发给 codex。
   */
  approve?: CodexChatApprove
  /** Native default inferred from the configuration and initial thread response. */
  onNativeDefault?: (target: CallTarget, version?: Promise<string | undefined>) => void
  confirmationVersion?: (binary: string) => Promise<string | undefined>
}

/**
 * 对话侧一条审批请求。tool:`commandExecution` / `fileChange` / `mcp__<server>__<tool>`;command / paths / cwd 是
 * 放行规则要的原文(带了额外授权 —— 网络、项目外读写 —— 的请求不给,只能问主人;和工作台同一条规矩);
 * input 是 MCP 调用的参数(按档位分类要用)。
 */
export interface CodexChatApprovalRequest { tool: string; description: string; command?: string; paths?: string[]; cwd?: string; input?: Record<string, unknown>; onDenied?: (reason: string) => void }
export type CodexChatApprove = (request: CodexChatApprovalRequest, signal: AbortSignal) => Promise<boolean>

/** 对话侧多要一样东西:这条 app-server 还活着吗(死了 ⇒ 下一轮换一个新进程续接同一个 thread)。 */
export type CodexAppServerSession = AgentSession & { alive(): boolean; threadId(): string }

/** Codex 线程回报的沙箱类型(app-server v2 的 SandboxPolicy.type)。 */
const SANDBOX_TYPE: Record<CodexChatProfile['sandbox'], string> = { 'read-only': 'readOnly', 'workspace-write': 'workspaceWrite', 'danger-full-access': 'dangerFullAccess' }

/**
 * 对话侧:哪些条目算「调了一次工具」—— 回复交付「最后的话」的分段边界(core/turn-reply.ts 以 tool_call 为界)。
 * **不是助理消息、不是思考、不是用户消息 / 上下文压缩、不是非致命错误的条目都算**,包括还不认识的新类型
 * (主人的 codex CLI 常比我们新,2026-09-09 定案)—— 分段就不依赖「认出每一种工具的形状」。名字只给日志 / 桌宠看。
 */
const CHAT_BUILTIN_TOOL_NAMES: Readonly<Record<string, string>> = {
  commandExecution: 'shell', fileChange: 'apply_patch', webSearch: 'web_search', todoList: 'update_plan', plan: 'update_plan',
}
const CHAT_NOT_A_TOOL: ReadonlySet<string> = new Set(['agentMessage', 'reasoning', 'userMessage', 'error', 'contextCompaction', 'enteredReviewMode', 'exitedReviewMode'])
/** 条目 → 对话的 tool_call;不是工具的条目 ⇒ null。纯函数(单测直接打)。 */
export function codexChatToolCall(item: { type?: unknown; server?: unknown; tool?: unknown }): Extract<AgentEvent, { kind: 'tool_call' }> | null {
  if (typeof item.type !== 'string' || CHAT_NOT_A_TOOL.has(item.type)) return null
  if ((item.type === 'mcpToolCall' || item.type === 'dynamicToolCall') && typeof item.tool === 'string') {
    return typeof item.server === 'string' ? { kind: 'tool_call', server: item.server, tool: item.tool } : { kind: 'tool_call', tool: item.tool }
  }
  return { kind: 'tool_call', tool: CHAT_BUILTIN_TOOL_NAMES[item.type] ?? item.type }
}

const samePath = (a: unknown, b: string): boolean => {
  if (a === b) return true
  if (typeof a !== 'string') return false
  try { return realpathSync(a) === realpathSync(b) } catch { return false }
}

interface Approval { controller: AbortController; turn: Turn; rejection: 'decline' | 'cancel'; mcp?: boolean }
interface UserQuestion { controller: AbortController; turn: Turn }
interface Turn { denialFeedback?: string[]; denialDelivery?: Promise<void>; resumingDenial?: boolean; toolItems?: Set<string>; terminal?: boolean; watchdog?: PausableTimer; watchdogKind?: 'first_event' | 'connect'; lastRetry?: ObjectValue; threadId: string; occurrence?: CodexChildOccurrence; id: string | null; cancelled: boolean; rejectedOperation: boolean; events: EventQueue; early: Message[]; items: Map<string, ObjectValue>; completedItems: Set<string>; questionIds: Set<RpcId>; startedAt: number; usage?: TurnUsage }

function turnInput(text: string, attachments: readonly AgentAttachment[] = []) {
  const input: Array<{ type: 'text'; text: string; text_elements: [] } | { type: 'image'; url: string; detail: 'high' }> = text || !attachments.length ? [{ type: 'text', text, text_elements: [] }] : []
  for (const attachment of attachments) {
    if (attachment.mime.startsWith('image/')) {
      if (!['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(attachment.mime)) throw Error('attachment_image_unsupported')
      if (!attachment.data) throw Error('attachment_data_missing')
      // Use accepted immutable bytes, never reopen a possibly replaced local path.
      input.push({ type: 'image', url: `data:${attachment.mime};base64,${attachment.data}`, detail: 'high' })
    } else {
      const { name, mime, path, sha256 } = attachment
      input.push({ type: 'text', text: 'Attached task file (reference material; read with a file tool if needed):\n' + JSON.stringify({ name, mime, path, sha256 }), text_elements: [] })
    }
  }
  return input
}

class EventQueue {
  private events: Array<{ event: AgentEvent; ready?: Promise<void> }> = []
  private ended = false
  private wake?: () => void
  private consuming = false
  private queuedSize = 0
  private overflowed = false
  constructor(private onOverflow?: () => void) {}
  push(event: AgentEvent, ready?: Promise<void>) {
    if (this.ended || (this.overflowed && event.kind !== 'error')) return
    const size = this.onOverflow ? JSON.stringify(event).length : 0
    if (!this.overflowed && this.onOverflow && (this.events.length >= 2000 || this.queuedSize + size > 8_000_000)) {
      this.overflowed = true; this.events = []; this.queuedSize = 0
      this.onOverflow(); return
    }
    this.events.push({ event, ready }); this.queuedSize += size; this.wake?.()
  }
  end() { this.ended = true; this.wake?.() }
  async *iterate(): AsyncIterable<AgentEvent> {
    if (this.consuming) throw new Error('codex_events_already_consumed')
    this.consuming = true
    for (;;) {
      const entry = this.events.shift()
      if (entry) { if (this.onOverflow) this.queuedSize -= JSON.stringify(entry.event).length; if (entry.ready) await entry.ready; yield entry.event; continue }
      if (this.ended) return
      await new Promise<void>(resolve => { this.wake = resolve })
      this.wake = undefined
    }
  }
}
const object = (value: unknown): value is ObjectValue => value !== null && typeof value === 'object' && !Array.isArray(value)
const rpcId = (value: unknown): value is RpcId => typeof value === 'string' || (typeof value === 'number' && Number.isSafeInteger(value))
const preview = (value: unknown) => typeof value === 'string' ? value : JSON.stringify(value ?? '')
const onlyKeys = (value: ObjectValue, keys: string[]) => Object.keys(value).every(key => keys.includes(key))
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every(item => typeof item === 'string')
const rejectionDecision = (params?: ObjectValue): 'decline' | 'cancel' => Array.isArray(params?.availableDecisions) && !params.availableDecisions.includes('decline') && params.availableDecisions.includes('cancel') ? 'cancel' : 'decline'
const isUserQuestion = (message: Message) => message.method === 'item/tool/requestUserInput'
const isMcpRequest = (message: Message) => message.method === 'mcpServer/elicitation/request'
const trackedRequest = (message: Message) => isUserQuestion(message) || isMcpRequest(message)
const declinedMcp = () => ({ action: 'decline', content: null, _meta: null })
const rejectedRequest = (message: Message) => isMcpRequest(message) ? declinedMcp() : isUserQuestion(message) ? { answers: {} } : { decision: rejectionDecision(message.params) }
const networkAmendment = (value: unknown) => object(value) && onlyKeys(value, ['host', 'action']) && typeof value.host === 'string' && ['allow', 'deny'].includes(value.action)
const approvalDecision = (value: unknown) => {
  if (typeof value === 'string') return ['accept', 'acceptForSession', 'decline', 'cancel'].includes(value)
  if (!object(value) || Object.keys(value).length !== 1) return false
  const exec = value.acceptWithExecpolicyAmendment, network = value.applyNetworkPolicyAmendment
  return (object(exec) && onlyKeys(exec, ['execpolicy_amendment']) && strings(exec.execpolicy_amendment)) ||
    (object(network) && onlyKeys(network, ['network_policy_amendment']) && networkAmendment(network.network_policy_amendment))
}

/** Only known per-command authority can be accepted; proposals never change policy. */
function approvalScope(params: ObjectValue): string | null {
  if (!onlyKeys(params, ['kind', 'threadId', 'turnId', 'itemId', 'startedAtMs', 'approvalId', 'environmentId', 'reason', 'networkApprovalContext', 'command', 'cwd', 'commandActions', 'additionalPermissions', 'availableDecisions', 'proposedExecpolicyAmendment', 'proposedNetworkPolicyAmendments', 'grantRoot'])) return null
  // Native 0.153.4 labels this app-server's local execution environment.
  // Remote/unknown environments are not covered by the selected project policy.
  if ((params.environmentId != null && params.environmentId !== 'local') || params.grantRoot != null) return null
  const decisions = params.availableDecisions
  if (decisions != null && (!Array.isArray(decisions) || !decisions.includes('accept') || !decisions.every(approvalDecision))) return null
  const permissions = params.additionalPermissions, network = params.networkApprovalContext
  if (permissions != null) {
    if (!object(permissions) || !onlyKeys(permissions, ['network', 'fileSystem'])) return null
    const net = permissions.network, fs = permissions.fileSystem
    if (net != null && (!object(net) || !onlyKeys(net, ['enabled']) || (net.enabled != null && typeof net.enabled !== 'boolean'))) return null
    // New filesystem entry/glob forms need an explicit review before support.
    if (fs != null && (!object(fs) || !onlyKeys(fs, ['read', 'write']) || (fs.read != null && !strings(fs.read)) || (fs.write != null && !strings(fs.write)))) return null
  }
  if (network != null && (!object(network) || !onlyKeys(network, ['host', 'protocol']) || typeof network.host !== 'string' || !['http', 'https', 'socks5Tcp', 'socks5Udp'].includes(network.protocol))) return null
  const execProposal = params.proposedExecpolicyAmendment, networkProposals = params.proposedNetworkPolicyAmendments
  if (execProposal != null && !strings(execProposal)) return null
  if (networkProposals != null && (!Array.isArray(networkProposals) || !networkProposals.every(networkAmendment))) return null
  return [
    'Execution environment: local',
    permissions != null && `Additional permissions for this command:\n${JSON.stringify(permissions, null, 2)}`,
    network != null && `Network access for this command:\n${JSON.stringify(network, null, 2)}`,
    execProposal != null && `Suggested future command policy (not applied by this approval):\n${JSON.stringify(execProposal, null, 2)}`,
    networkProposals != null && `Suggested future network policy (not applied by this approval):\n${JSON.stringify(networkProposals, null, 2)}`,
  ].filter(Boolean).join('\n')
}

export function codexPermissionDescription(file: boolean, params: ObjectValue, item?: ObjectValue) {
  const validChanges = Array.isArray(item?.changes) && item.changes.length > 0 && item.changes.every((change: unknown) => object(change) && typeof change.path === 'string' && typeof change.diff === 'string')
  const changes = validChanges ? item!.changes.map((change: ObjectValue) => `${preview(change.path)}\n${preview(change.kind)}\n${preview(change.diff)}`).join('\n\n') : null
  const command = params.command ?? item?.command
  const scope = approvalScope(params)
  const description = (file
    ? [changes, params.reason, scope]
    : [command, params.cwd && `Working directory: ${params.cwd}`, params.reason, scope]
  ).filter(Boolean).join('\n')
  return { validChanges, command, scope, description }
}

function codexApprovalDisplay(file: boolean, params: ObjectValue, item: ObjectValue | undefined, command: unknown, scope: string): PermissionDisplay | undefined {
  return boundedPermissionDisplay(() => {
    if (params.reason != null && typeof params.reason !== 'string') return
    const cwd = permissionCwd(params.cwd)
    const body: PermissionDisplay['body'] = file
      ? { kind: 'patch', files: item!.changes.map((change: ObjectValue) => {
        const kind = change.kind
        const movePath = object(kind) ? kind.move_path ?? kind.movePath : undefined
        const known = object(kind) && Object.keys(kind).length <= 2 && typeof kind.type === 'string' && onlyKeys(kind, ['type', 'move_path', 'movePath']) &&
          (movePath == null || typeof movePath === 'string')
        return { path: change.path, change: known ? kind.type : preview(kind), diff: change.diff,
          ...(known && typeof movePath === 'string' ? { movePath } : {}) }
      }) }
      : { kind: 'command', command: command as string, ...(cwd ? { cwd } : {}) }
    return { body, ...(typeof params.reason === 'string' && params.reason ? { note: params.reason } : {}),
      extra: [{ name: 'Scope', value: scope }] }
  })
}

/** Native app-server protocol adapter: the workbench provider below, and Codex chat (codex-chat-provider.ts) via spawnCodexAppServerSession. */
/** 发完 SIGKILL 之后至少再等多久看它退(关闭期限已经过了也给这一段)。 */
const KILL_GRACE_MS = 250

export function createWorkbenchCodexProvider(options: Options): AgentProvider {
  const codexPath = (): string => typeof options.codexPathOverride === 'function' ? options.codexPathOverride() : options.codexPathOverride
  return {
    modelCatalog: project => discoverCodexModels(codexPath(), project.path, options.rpcTimeoutMs),
    // 守护(评审 #193 P1-1 + 2026-10-03):起会话前的预测 —— 按子进程会拿到的环境(CODEX_HOME)读 codex
    // 自己的配置层(codex 0.153 不认 OPENAI_BASE_URL)。会话起来以后改用 codex 自己 config/read 的结果。
    callTarget: (kind, context) => kind === 'cheapEval' || kind === 'strongEval' ? null
      : codexCallTarget({ model: context?.execution?.model ?? context?.model ?? options.model ?? null }, { env: workbenchCodexEnv(), ...(options.codexTargetOptions?.() ?? {}) }),
    spawn: (project, context) => spawnCodexAppServerSession(options, project, context),
  }
}

/** 一条 app-server 会话(一个子进程、一个 thread)。工作台和对话侧共用这一份协议客户端;`chat` 见 CodexChatProfile。 */
export async function spawnCodexAppServerSession(options: Options, project: AgentProject, context: SpawnContext, chat?: CodexChatProfile, startupSignal?: AbortSignal): Promise<CodexAppServerSession> {
      const codexPath = (): string => typeof options.codexPathOverride === 'function' ? options.codexPathOverride() : options.codexPathOverride
      const execution = context.execution ? {...context.execution} : undefined
      const model = execution ? execution.model ?? (execution.defaults === 'provider' && !context.resumeSessionId ? context.model ?? options.model : undefined) : context.model ?? options.model
      let selectedModel: AgentExecutionModel | undefined
      const validateAttachments = (attachments?: readonly AgentAttachment[]) => {
        if (selectedModel?.inputModalities && !selectedModel.inputModalities.includes('image') && attachments?.some(item => item.mime.startsWith('image/'))) throw new Error('execution_image_unsupported')
      }
      // 对话侧在 Windows 上照常跑(以前的 SDK 也是):子进程套 cc-jobspawn,杀它就收掉整棵树(lib/jobspawn)。
      if (!chat && process.platform === 'win32') throw new Error('Codex 工作台暂不支持 Windows：尚未验证任务进程树清理。')
      // 这个会话从头到尾用同一个路径:发现配置和起 app-server 用的是同一份 codex。
      const binary = codexPath()
      const discovery = chat ? undefined : await discoverWorkbenchCodexConfig(binary, project.path)
      // Startup has no turn. Keep MCPs disabled while reading the native layers,
      // without overwriting the user's web-search mode before config/read.
      // 对话侧启动只钉离线开关:工具与完整策略在线程配置里(令牌不进 argv)。
      // Codex applies shell policy to approved host commands too. Until there
      // is a sandbox-only hook, task preloads and runtime wrappers cannot enter it.
      const {NODE_OPTIONS:_taskPreload,PATH:_taskWrappers,CC_TASK_SYSTEM_BOOT_MS:_taskBoot,...taskEnv} = !chat && context.workbenchTaskId ? await taskEnvironment(project.path, context.workbenchTaskId,{signal:context.preparationSignal}) : {}
      const taskConfig: ObjectValue = context.workbenchTaskId && !chat ? {
        sandbox_workspace_write: { ...discovery!.config.sandbox_workspace_write, writable_roots: [taskEnv.TMPDIR!] },
        shell_environment_policy: { ...discovery!.config.shell_environment_policy, set: taskEnv, include_only: [...discovery!.config.shell_environment_policy.include_only, ...Object.keys(taskEnv)] },
      } : {}
      const { web_search: _startupSearch, ...startupConfig } = { ...discovery?.config, ...taskConfig, ...(chat ? {features:{network_proxy:false},sandbox_workspace_write:{network_access:false}} : {}) }
      const enabledMcp = new Set<string>()
      const childEnv = chat ? chat.env : workbenchCodexEnv()
      let turnModel: string | undefined
      // 守护(评审 #193 P1-1 + 2026-10-03):app-server 是常驻子进程,端点在它起来那一刻按配置定下。
      // 先按配置层预测;initialize 之后问 codex 自己(config/read),用它报的有效配置覆盖。
      let spawnTarget: CallTarget = codexCallTarget({ model: model ?? null }, { env: childEnv, ...(options.codexTargetOptions?.() ?? {}), cwd: project.path, overrides: chat ? chat.config : startupConfig })
      const launchArgs = [...workbenchCodexArgs(startupConfig), 'app-server', '--listen', 'stdio://']
      const launcher = chat ? wrapForProcessTree(binary, launchArgs) : { command: binary, args: launchArgs }
      startupSignal?.throwIfAborted()
      let cliVersion = chat?.confirmationVersion?.(binary)
      if (cliVersion) context.reportStartupTarget?.(undefined, cliVersion)
      const child = (options.spawnProcess ?? spawnCodexAppServerProcess)(launcher.command, launcher.args, { cwd: project.path, env: childEnv, detached: process.platform !== 'win32' })
      const rpcs = new Map<RpcId, { resolve: (value: ObjectValue) => void; reject: (error: Error) => void; clear: () => void }>()
      const rejectedRpcs = new WeakSet<Error>()
      // 网络守护「暂停在跑的任务」(2026-10-03):冻住整棵树时,这个会话自己的计时器(连接 / 首个事件
      // 超时、RPC 请求超时)一起停,放开时按剩下的时间接着走 —— 不然冻住期间到点,会把只是在等网络的
      // 一轮判成失败。收尾路上的 cleanupRequest 用自己的截止时间,不在此列。
      const timers = makePausableTimers()
      const freezer = makeProcessTreeFreezer(() => (!exited && !closing ? child.pid : undefined))
      let terminated = false, freezeIncomplete = false
      let termination: Promise<void> | undefined
      const approvals = new Map<RpcId, Approval>()
      const questions = new Map<RpcId, UserQuestion>()
      let sequence = 0, threadId = '', active: Turn | undefined, buffer = ''
      let closing = false, exited = false, broken: Error | undefined, closePromise: Promise<void> | undefined
      let resolveExit!: () => void
      const exit = new Promise<void>(resolve => { resolveExit = resolve })
      const lifetime = context.workbenchLifecycle ? new EventQueue(() => fatal('codex_runtime_output_limit')) : undefined
      let registrationVerified = false
      let retained = false, runtimeStarted = false, runtimeEnded = false, stopped = false
      let writerRevision = 0, backgroundObserved = false
      const pendingStarts = new Set<Turn>()
      const rootTurns = new Map<string, Turn>(), descendants = new Map<string, string>(), childJobs = new Map<string, string>(), childModels = new Map<string, string>()
      const childTurns = new Map<string, Turn>(), occurrences = new Map<string, Turn>()
      const candidates = new Map<string, Message[]>(), unknownBackground = new Set<string>()
      const current = (turn: Turn) => !stopped && !closing && !turn.cancelled && (turn.occurrence ? childTurns.get(turn.threadId) === turn && turn.occurrence.running : active === turn)
      const makeTurn = (owner = threadId, id: string | null = null): Turn => ({ threadId: owner, id, cancelled: false, rejectedOperation: false, events: lifetime ?? new EventQueue(), early: [], items: new Map(), completedItems: new Set(), questionIds: new Set(), startedAt: Date.now() })
      const rememberRequest = (turn: Turn, id: RpcId) => {
        if (lifetime && !turn.questionIds.has(id) && turn.questionIds.size >= 1000) { fatal('codex_runtime_request_limit'); return false }
        turn.questionIds.add(id); return true
      }
      const requestCapacity = () => {
        if (lifetime && approvals.size + questions.size >= 1000) { fatal('codex_runtime_request_limit'); return false }
        return true
      }
      const cacheItem = (turn: Turn, item: ObjectValue) => {
        if (lifetime) {
          if (!turn.items.has(item.id) && turn.items.size >= 1000) { fatal('codex_runtime_item_limit'); return false }
          let size = JSON.stringify(item).length
          for (const [id, value] of turn.items) if (id !== item.id) size += JSON.stringify(value).length
          if (size > 8_000_000) { fatal('codex_runtime_item_limit'); return false }
        }
        turn.items.set(item.id, item); return true
      }
      const endRuntime = () => { runtimeEnded = true; lifetime?.end() }
      const runtimeCapacity = () => {
        if (rootTurns.size + descendants.size + childTurns.size + occurrences.size + candidates.size + unknownBackground.size >= 10_000) { fatal('codex_runtime_record_limit'); return false }
        return true
      }
      const retainUnknown = (key: string) => { if (!unknownBackground.has(key) && runtimeCapacity()) { unknownBackground.add(key); writerRevision++ } }
      let bufferCompacted = false
      let omittedPreviews = 0, omittedPreviewBytes = 0
      const previews = new Set(['item/commandExecution/outputDelta', 'item/fileChange/outputDelta', 'item/agentMessage/delta', 'item/reasoning/textDelta', 'item/reasoning/summaryTextDelta', 'item/reasoning/summaryPartAdded', 'item/plan/delta'])
      const reconstructible = (message: Message) => message.id === undefined && previews.has(message.method ?? '')
      const bufferCapacity = (incoming: Message) => {
        // Quarantined previews have no visible consumer until lineage/start is
        // verified. Drop them immediately instead of repeatedly serializing MB
        // of output just to discover it will never be rendered.
        if (reconstructible(incoming)) {
          omittedPreviews++; omittedPreviewBytes += JSON.stringify(incoming).length
          if (!bufferCompacted && (omittedPreviews >= 1000 || omittedPreviewBytes >= 4_000_000)) {
            bufferCompacted = true
            context.reportNotice?.('输出较多，已省略部分实时预览；任务继续，最终结果仍会保留。')
          }
          return false
        }
        const queues = [...candidates.values(), ...(active ? [active.early] : [])]
        const fits = () => {
          let count = 1, bytes = JSON.stringify(incoming).length
          for (const queue of queues) for (const message of queue) { count++; bytes += JSON.stringify(message).length }
          return count <= 1000 && bytes <= 4_000_000
        }
        if (fits()) return true
        fatal('codex_protocol_buffer_limit'); return false
      }
      const pruneFinishedTurn = (turn: Turn) => {
        for (const [id, item] of turn.items) if (item.type !== 'commandExecution' || (turn.completedItems.has(id) && item.status !== 'inProgress')) turn.items.delete(id)
        turn.completedItems.clear(); turn.questionIds.clear()
      }

      const send = (message: Message, onWritten?: () => void) => {
        if (exited || child.stdin.destroyed || child.stdin.writableEnded) { fatal('codex_protocol_write_failed'); return }
        try {
          child.stdin.write(JSON.stringify(message) + '\n', error => {
            if (error) fatal('codex_protocol_write_failed')
            else onWritten?.()
          })
        } catch { fatal('codex_protocol_write_failed') }
      }
      const dropPendingRequests = (turn?: Turn, reply = true) => {
        const queuedTurn = turn ?? active
        if (queuedTurn) queuedTurn.early = queuedTurn.early.filter(message => {
          if (!rpcId(message.id)) return true
          if (trackedRequest(message)) {
            if (queuedTurn.questionIds.has(message.id)) return false
            if (!stopped && !rememberRequest(queuedTurn, message.id)) return false
          }
          if (reply) send({ id: message.id, result: rejectedRequest(message) })
          return false
        })
        for (const [id, entry] of approvals) {
          if (turn && entry.turn !== turn) continue
          approvals.delete(id); entry.controller.abort()
          if (reply) send({ id, result: entry.mcp ? declinedMcp() : { decision: entry.rejection } })
        }
        for (const [id, entry] of questions) {
          if (turn && entry.turn !== turn) continue
          questions.delete(id); entry.controller.abort()
          if (reply) send({ id, result: { answers: {} } })
        }
      }
      const rejectRpcs = (error: Error) => {
        for (const rpc of rpcs.values()) { rpc.clear(); rpc.reject(error) }
        rpcs.clear()
      }
      const retainUnfinishedCommands = (turn: Turn) => {
        if (!lifetime) return
        for (const item of turn.items.values()) if (item.type === 'commandExecution' && !turn.completedItems.has(item.id)) { retained = true; retainUnknown(`command:${turn.id}:${item.id}`) }
      }
      /**
       * Approval can publish a synthetic command start before spawning it. If
       * native spawn fails after acceptance, no canonical completion follows.
       * A completed producer plus an empty native terminal registry is evidence
       * that these process-less entries are not live writers. Never infer this
       * from silence, the reply text, or app-server process-group exit alone.
       */
      const reconcileUnstartedCommands = (): Promise<void> | undefined => {
        if (!lifetime) return
        const owners = new Map<string, Array<{ producer: Turn; item: ObjectValue; key: string }>>()
        // Recheck older terminal producers too: a followup can invalidate the
        // first probe, and its eventual completion must not strand that entry.
        for (const producer of [...rootTurns.values(), ...occurrences.values()]) {
          if (!producer.terminal) continue
          for (const item of producer.items.values()) {
            const key = `command:${producer.id}:${item.id}`
            if (item.type !== 'commandExecution' || item.processId || !unknownBackground.has(key)) continue
            const commands = owners.get(producer.threadId) ?? []
            commands.push({ producer, item, key }); owners.set(producer.threadId, commands)
          }
        }
        if (!owners.size) return
        const revision = writerRevision
        const deadline = Date.now() + Math.min(options.closeTimeoutMs ?? 2_000, 2_500)
        return Promise.all([...owners].map(([owner, commands]) => cleanupRequest('thread/backgroundTerminals/list', { threadId: owner, limit: 100 }, deadline, 'cc-check').then(response => {
          if (stopped || closing || exited || broken || writerRevision !== revision || !Array.isArray(response.data) || response.data.length || response.nextCursor != null) return
          for (const { producer, item, key } of commands) { unknownBackground.delete(key); producer.items.delete(item.id) }
        }).catch(() => { /* Without native evidence the writer remains unconfirmed. */ }))).then(() => {})
      }
      /**
       * 主回合的边界超时(arch backlog #4 第 2 步;对话侧与工作台同一个看门狗,B1 起)。
       * 连不上时 app-server 不停发 `error{willRetry:true}`,本轮永远不结束 —— 工作台以前只能等
       * 10 分钟空闲上限。first_event:起轮后一条有进展的消息都没有;connect:开始重试后再没有进展。
       * 到点 ⇒ 带码(`network`,或最后一条重试里 codexErrorInfo 认出的码)收掉这一轮,并请 codex 中断。
       */
      const timeouts = options.timeouts ?? codexTimeoutsFromEnv()
      const clearWatchdog = (turn: Turn) => { if (turn.watchdog) timers.clear(turn.watchdog); turn.watchdog = undefined; turn.watchdogKind = undefined }
      const armWatchdog = (turn: Turn, kind: 'first_event' | 'connect') => {
        if (turn.occurrence || turn.watchdogKind === kind || (kind === 'first_event' && turn.watchdog)) return
        clearWatchdog(turn)
        const ms = kind === 'connect' ? timeouts.connectTimeoutMs : timeouts.firstEventTimeoutMs
        turn.watchdogKind = kind
        turn.watchdog = timers.set(() => {
          turn.watchdog = undefined
          if (active !== turn || turn.cancelled) return
          const last = turn.lastRetry
          const code = (last && codexAppServerErrorCode(last)) || 'network'
          const lastText = typeof last?.message === 'string' ? `(最后一条:${last.message.slice(0, 200)})` : ''
          const message = kind === 'connect' ? `Codex 连不上服务,${Math.round(ms / 1000)}s 内没有恢复${lastText}` : `Codex ${Math.round(ms / 1000)}s 内没有任何回应${lastText}`
          if (turn.id) void request('turn/interrupt', { threadId, turnId: turn.id }).catch(() => {})
          finish(turn, { kind: 'error', message, code })
        }, ms, { unref: true })
      }
      // 对话侧的终态:result 带这条会话第几轮(和以前 SDK 一样逐轮加一);没带码的错误按 codex 自己的固定措辞
      // 补码,再兜底认「凭证失效」(auth-fail 的 sdk-error 宽集合 —— 以前 makeTurnEmitter().errorText 做的事)。
      let chatTurns = 0
      const chatTerminalEvent = (event: AgentEvent): AgentEvent => {
        if (event.kind === 'result') return { ...event, numTurns: ++chatTurns }
        if (event.kind !== 'error') return event
        const code = event.code ?? codexErrorCode(event.message) ?? (isAuthFail('sdk-error', event.message) ? 'auth_failed' : undefined)
        chat?.log?.('SESSION_RESULT', `alias=${project.alias} provider=codex error${code ? ` code=${code}` : ''}`)
        return { kind: 'error', message: event.message, ...(code ? { code } : {}) }
      }
      const finish = (turn: Turn, event: AgentEvent) => {
        clearWatchdog(turn)
        if (turn.occurrence) {
          if (!turn.occurrence.running) return
          dropPendingRequests(turn); retainUnfinishedCommands(turn)
          turn.occurrence.finish(event.kind === 'result' ? 'completed' : turn.cancelled ? 'interrupted' : 'failed')
          turn.events.push(turn.occurrence.event(), event.kind === 'result' ? reconcileUnstartedCommands() : undefined); childTurns.delete(turn.threadId); pruneFinishedTurn(turn)
          return
        }
        if (active !== turn) return
        if (chat) event = chatTerminalEvent(event)
        dropPendingRequests(turn)
        if (lifetime) {
          retainUnfinishedCommands(turn)
          // Keep stream order, and deliver the result with the reconciled
          // snapshot so the service arms idle-close rather than turn_timeout.
          const ready = event.kind === 'result' ? reconcileUnstartedCommands() : undefined
          turn.events.push(event, ready); active = undefined; pruneFinishedTurn(turn)
          if (event.kind === 'error' || !retained) endRuntime()
        } else { turn.events.push(event); turn.events.end(); active = undefined }

      }
      const signalOwned = (signal: NodeJS.Signals) => {
        try {
          if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, signal)
          else if (!exited) child.kill(signal)
        } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error }
      }
      const groupAlive = () => {
        if (process.platform === 'win32' || !child.pid) return !exited
        try { process.kill(-child.pid, 0); return true }
        catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH' }
      }
      // Cleanup RPCs remain readable after new input/authority has been blocked.
      // They use the single close deadline and never create a fresh turn.
      const cleanupRequest = (method: string, params: ObjectValue, deadline: number, prefix = 'cc-close'): Promise<ObjectValue> => {
        if (exited || Date.now() >= deadline) return Promise.reject(new Error('codex_terminal_cleanup_unverified'))
        const id = `${prefix}-${++sequence}`
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => { rpcs.delete(id); reject(new Error('codex_terminal_cleanup_unverified')) }, Math.max(1, deadline - Date.now()))
          rpcs.set(id, {resolve,reject,clear:()=>clearTimeout(timer)}); send({id,method,params})
        })
      }
      const terminateFrozen = () => {
        if (termination || !freezer.frozen) return termination
        terminated = true
        termination = freezer.kill().then(complete => {
          freezeIncomplete = !complete
          timers.resume()
        })
        return termination
      }
      const close = (): Promise<void> => {
        if (closePromise) return closePromise
        const frozenCleanup = terminateFrozen()
        stopped = true
        const unverifiedChildren = [...unknownBackground].filter(key => key.startsWith('child:')).map(key => key.slice(6))
        for (const waiting of candidates.values()) for (const message of waiting) if (rpcId(message.id)) send({id:message.id,result:rejectedRequest(message)})
        dropPendingRequests()
        const stoppingTurns = [...new Set([...(active ? [active] : []), ...rootTurns.values(), ...childTurns.values(), ...pendingStarts])].filter(turn => !turn.terminal)
        const interruptTargets = stoppingTurns.filter(turn => !turn.cancelled && turn.id)
        for (const turn of stoppingTurns) turn.cancelled = true
        const timeout = Math.min(options.closeTimeoutMs ?? 2_000, 2_500), deadline = Date.now() + timeout
        closePromise = Promise.resolve().then(async () => {
          if (frozenCleanup) await frozenCleanup
          let cleanupFailure = freezeIncomplete ? new Error('codex_terminal_cleanup_unverified') : undefined
          // The verified registration barrier and completed producers establish
          // that there is nothing detached to clean. Retention alone (e.g. an
          // accepted followup or a reconciled synthetic start) is not a writer.
          const commandUnconfirmed = [...rootTurns.values()].some(turn => [...turn.items.values()].some(item => item.type === 'commandExecution'))
          const noBackgroundWriters = registrationVerified && !backgroundObserved && !commandUnconfirmed && !stoppingTurns.length && !pendingStarts.size && !descendants.size && !childTurns.size && !candidates.size && !unknownBackground.size
          // 冻住期间被整棵杀掉(terminate):进程已经不在了,收尾 RPC 没人接;后台终端是它的后代,
          // 冻住时一起登记、一起 SIGKILL 了 —— 不再当成「清理没核实」。
          if (lifetime && threadId && !exited && !terminated && !noBackgroundWriters) {
            const cleanupDeadline = Date.now() + Math.max(50, Math.floor((deadline - Date.now()) * .55))
            const fence = async (turn: Turn) => {
              if (!turn.id || turn.terminal) return
              turn.cancelled = true
              try {
                await cleanupRequest('turn/interrupt', {threadId:turn.threadId,turnId:turn.id}, cleanupDeadline)
                // Fixed 0.153.4 replies only upon TurnAborted (not submission).
                if (registrationVerified) turn.terminal = true
              } catch { if (!turn.terminal) cleanupFailure = new Error('codex_terminal_cleanup_unverified') }
            }
            await Promise.all(interruptTargets.map(fence))
            for (;;) {
              const producers = [...new Set([...rootTurns.values(), ...occurrences.values(), ...pendingStarts, ...(active ? [active] : [])])].filter(turn => !turn.terminal)
              const late = producers.filter(turn => !turn.cancelled && turn.id)
              if (late.length) await Promise.all(late.map(fence))
              const observedThreads = new Set([...occurrences.values()].map(turn => turn.threadId))
              const firstTurnPending = [...descendants.keys()].some(id => !observedThreads.has(id))
              if (!producers.some(turn => !turn.terminal) && !candidates.size && !firstTurnPending) break
              if (Date.now() >= cleanupDeadline) { cleanupFailure = new Error('codex_terminal_cleanup_unverified'); break }
              await new Promise<void>(resolve => setTimeout(resolve, 10))
            }

            const cleanupOwner = async (owner: string) => {
              try {
                await cleanupRequest('thread/backgroundTerminals/clean', {threadId:owner}, cleanupDeadline)
                for (;;) {
                  const response = await cleanupRequest('thread/backgroundTerminals/list', {threadId:owner,limit:100}, cleanupDeadline)
                  if (!Array.isArray(response.data)) throw new Error('codex_terminal_cleanup_unverified')
                  if (!response.data.length && response.nextCursor == null) return
                  await new Promise<void>(resolve => setTimeout(resolve, 10))
                }
              } catch { throw new Error('codex_terminal_cleanup_unverified') }
            }
            const cleanupOwners = new Set([threadId, ...descendants.keys()])
            const cleanupResults = await Promise.allSettled([
              ...[...cleanupOwners].map(cleanupOwner),
              ...unverifiedChildren.map(async id => {
                const response = await cleanupRequest('thread/read', {threadId:id,includeTurns:false}, cleanupDeadline)
                const parent = response.thread?.source?.subAgent?.thread_spawn?.parent_thread_id
                if (response.thread?.id !== id || !codexItemId(parent)) throw new Error('codex_terminal_cleanup_unverified')
                // Lineage permits stopping our child; cwd also gates its authority.
                if (cleanupOwners.has(parent)) await cleanupOwner(id)
              }),
            ])
            const uncoveredChild = [...unknownBackground].some(key => key.startsWith('child:') && !cleanupOwners.has(key.slice(6)) && !unverifiedChildren.includes(key.slice(6)))
            if (uncoveredChild || [...descendants.keys()].some(id => !cleanupOwners.has(id)) || candidates.size || [...childTurns.values()].some(turn => !turn.terminal)) cleanupFailure = new Error('codex_terminal_cleanup_unverified')
            if (cleanupResults.some(result => result.status === 'rejected')) cleanupFailure = new Error('codex_terminal_cleanup_unverified')
          } else if (lifetime && !terminated && !noBackgroundWriters && (retained || unknownBackground.size || stoppingTurns.some(turn => [...turn.items.values()].some(item => item.type === 'commandExecution')))) cleanupFailure = new Error('codex_terminal_cleanup_unverified')
          closing = true; rejectRpcs(new Error('codex_session_closed'))
          if (active) { if (!lifetime) active.events.end(); active = undefined }
          for (const turn of childTurns.values()) { turn.occurrence!.finish('interrupted'); lifetime?.push(turn.occurrence!.event()) }
          childTurns.clear(); unknownBackground.clear(); endRuntime()
          child.stdin.end()
          // 冻住时已经整棵 SIGKILL 过:只等它们全退(僵尸组上 kill(-组) 在 macOS 报 EPERM,别再发信号)。
          let killed = terminated
          if (!terminated) signalOwned('SIGTERM')
          // 放弃之前一定先发过 SIGKILL,并且发完至少再看 KILL_GRACE_MS 有没有退:以前先查期限再发 SIGKILL ——
          // 收尾阶段在满载下把预算用光时,第一圈就抛 codex_process_not_exited,一次 SIGKILL 都没发,进程留在机器上(10-21)。
          let giveUpAt = terminated ? Math.max(deadline, Date.now() + KILL_GRACE_MS) : deadline
          while (!exited || (terminated ? freezer.alive() : groupAlive())) {
            if (!killed && Date.now() >= deadline - Math.max(50, timeout / 4)) { signalOwned('SIGKILL'); killed = true; giveUpAt = Math.max(deadline, Date.now() + KILL_GRACE_MS) }
            if (Date.now() >= giveUpAt) throw new Error('codex_process_not_exited')
            const pause = new Promise<void>(resolve => setTimeout(resolve, 15))
            await (exited ? pause : Promise.race([exit, pause]))
          }
          if (cleanupFailure) throw cleanupFailure
        })
        return closePromise
      }
      const fatal = (message: string) => {
        if (broken || closing) return
        broken = new Error(message)
        if (lifetime && !active) { lifetime.push({kind:'error',message}); endRuntime() }
        dropPendingRequests(undefined, false)
        if (active) finish(active, { kind: 'error', message })
        rejectRpcs(broken)
        void close().catch(() => {})
      }
      const request = (method: string, params: ObjectValue): Promise<ObjectValue> => {
        if (broken || closing || exited) return Promise.reject(broken ?? new Error('codex_session_closed'))
        const id = `cc-${++sequence}`
        return new Promise((resolve, reject) => {
          const timer = timers.set(() => { fatal(`codex_rpc_timeout: ${method}`) }, options.rpcTimeoutMs ?? 30_000)
          rpcs.set(id, { resolve, reject, clear: () => timers.clear(timer) })
          try { send({ id, method, params }) } catch { fatal('codex_protocol_write_failed') }
        })
      }
      const onApproval = (message: Message, turn: Turn) => {
        const id = message.id!, params = message.params!
        if (approvals.has(id)) { fatal('codex_duplicate_approval_request'); return }
        if (!requestCapacity()) return
        const controller = new AbortController(), entry = { controller, turn, rejection: rejectionDecision(params) }
        approvals.set(id, entry)
        const file = message.method === 'item/fileChange/requestApproval'
        const item = turn.items.get(params.itemId)
        const { validChanges, command, scope, description } = codexPermissionDescription(file, params, item)
        // Stdin grants and unknown approval variants lack a reviewed command;
        // do not turn them into blanket/session policy grants.
        const supported = scope !== null && description.length <= 20_000 && (file ? validChanges : (typeof command === 'string' && !!command.trim() && (!params.kind || params.kind === 'command')))
        // 放行规则(2026-10-19)要的原文。带了额外授权(网络 / 项目外读写)的请求不给:否则一条放行「ls」的规则
        // 会顺手把那些授权也批掉 —— 没有原文,allow 规则与初审都放不了它,只能问主人。
        const extraGrant = params.additionalPermissions != null || params.networkApprovalContext != null
        const ruleFacts: { command?: string; paths?: string[]; cwd?: string } = extraGrant ? {} : file
          ? (validChanges ? { paths: item!.changes.flatMap((change: ObjectValue) => {
              // 改名 / 挪走:目的地也算它碰的路径(终审 10-19:只看源路径会把挪到项目外的写当成项目内)。
              const to = object(change.kind) ? (change.kind.move_path ?? change.kind.movePath) : undefined
              return typeof to === 'string' && to ? [String(change.path), to] : [String(change.path)]
            }) } : {})
          : (typeof command === 'string' && command.trim() ? { command: chat ? command.slice(0, 2000) : command, ...(typeof params.cwd === 'string' && params.cwd ? { cwd: params.cwd } : {}) } : {})
        if (!supported) {
          send({ id, result: { decision: entry.rejection } })
          // 对话:只拒这一条(codex 会把它记成失败,模型看得到),会话照常 —— 和以前「一律拒」同一个落点。
          if (chat) { approvals.delete(id); chat.log?.('CODEX_REQUEST_DECLINED', `alias=${project.alias} method=${message.method} unverifiable`); return }
          fatal('无法核实或完整显示本次 Codex 权限请求，工作台已停止任务。')
          return
        }
        let feedback: string | undefined
        const onDenied = (reason: string) => { feedback = permissionDenialMessage(description, reason); (turn.denialFeedback ??= []).push(feedback) }
        const ask = chat ? chat.approve : context.requestPermission
        const display = chat ? undefined : codexApprovalDisplay(file, params, item, command, scope)
        const cwd = chat ? undefined : permissionCwd(params.cwd)
        const itemCwd = !chat && !file && item?.type === 'commandExecution' ? item.cwd : undefined
        const cwdEvidence = chat ? undefined : params.cwd ?? itemCwd
        const verifiedCwd = permissionCwd(cwdEvidence)
        const mismatched = !chat && !file && item?.type === 'commandExecution' &&
          ((item.command != null && item.command !== command) || (params.cwd != null && itemCwd != null && itemCwd !== params.cwd))
        const incomplete = !chat && (!display || mismatched ||
          (!file && params.command == null && item?.type !== 'commandExecution') || (cwdEvidence != null && !verifiedCwd))
        const reviewDescription = file && cwd ? `${description}\nWorking directory: ${cwd}` : undefined
        void Promise.resolve().then(() => !controller.signal.aborted && current(turn) && supported && ask
          ? ask({ tool: file ? 'fileChange' : 'commandExecution', description, ...ruleFacts, ...(!chat ? { onDenied } : {}),
              ...(display ? { display } : {}),
              ...(!ruleFacts.cwd && verifiedCwd ? { displayCwd: verifiedCwd } : {}),
              ...(incomplete ? { wechatReview: { incomplete: true, ...(typeof cwdEvidence === 'string' ? { cwd: cwdEvidence } : {}) } } : {}),
              ...(reviewDescription ? { reviewDescription } : {}),
              ...(!chat && !file && typeof command === 'string' && needsBoundExecution(command) ? { requiresBoundExecution: true as const } : {}),
            }, controller.signal)
          : false,
        ).catch(() => false).then(allow => {
          if (approvals.get(id) !== entry || controller.signal.aborted || !current(turn)) return
          if (allow !== true && entry.rejection === 'cancel') turn.rejectedOperation = true
          send({ id, result: { decision: allow === true ? 'accept' : entry.rejection } }, () => {
            if (approvals.get(id) === entry) approvals.delete(id)
            if (allow !== true && feedback && entry.rejection === 'decline') steerDenial(turn, feedback)
          })
        })
      }
      // Approval replies have no reason field. Append feedback to the exact
      // native turn; a terminal-turn race is handled by the continuation below.
      const steerDenial = (turn: Turn, feedback: string) => {
        turn.denialDelivery = (turn.denialDelivery ?? Promise.resolve()).then(async () => {
          if (!current(turn) || turn.cancelled || turn.terminal || !turn.id) return
          const response = await request('turn/steer', { threadId: turn.threadId, expectedTurnId: turn.id, input: turnInput(feedback) })
          if (response.turnId !== turn.id) throw Error('codex_steer_turn_mismatch')
          turn.denialFeedback = turn.denialFeedback?.filter(text => text !== feedback)
        }).catch(error => {
          if (!current(turn)) return
          if (error instanceof Error && rejectedRpcs.has(error)) {
            if (!turn.terminal && turn.id) void request('turn/interrupt', { threadId: turn.threadId, turnId: turn.id }).catch(() => {})
          } else finish(turn, codexErrorEvent(error instanceof Error ? error.message : String(error)))
        })
      }
      const onQuestion = (message: Message, turn: Turn) => {
        const id = message.id!, params = message.params!
        if (turn.questionIds.has(id)) return
        if (!rememberRequest(turn, id)) return
        if (Array.isArray(params.questions) && params.questions.some((q: unknown) => object(q) && q.isSecret === true)) {
          send({ id, result: { answers: {} } })
          fatal('工作台暂不支持密码等敏感问题，请在原生 Codex 中处理。')
          return
        }
        let request
        try {
          if (typeof params.itemId !== 'string' || !params.itemId || !Array.isArray(params.questions) ||
              (params.isBlocking !== undefined && typeof params.isBlocking !== 'boolean')) throw new Error('invalid_question')
          request = validateUserInputRequest({ questions: params.questions.map((q: unknown) => {
            if (!object(q) || typeof q.isOther !== 'boolean' || q.isSecret !== false || (q.options !== null && !Array.isArray(q.options))) throw new Error('invalid_question')
            return { id: q.id, header: q.header, question: q.question, options: q.options ?? [], multiSelect: false, allowOther: q.options === null || q.isOther }
          }) })
        } catch {
          send({ id, result: { answers: {} } })
          fatal('无法完整显示本次 Codex 问题，工作台已停止任务。')
          return
        }
        if (!requestCapacity()) return
        const controller = new AbortController(), entry = { controller, turn }
        questions.set(id, entry)
        void Promise.resolve().then(() => !controller.signal.aborted && current(turn) && context.requestUserInput
          ? context.requestUserInput(request, controller.signal) : null,
        ).then(answer => answer === null ? null : validateUserInputAnswers(request, answer)).catch(() => null).then(answer => {
          if (questions.get(id) !== entry || controller.signal.aborted || !current(turn)) return
          questions.delete(id)
          send({ id, result: { answers: answer === null ? {} : Object.fromEntries(Object.entries(answer).map(([key, values]) => [key, { answers: values }])) } })
        })
      }
      const onMcpApproval = (message: Message, turn: Turn) => {
        const id = message.id!, params = message.params!
        if (turn.questionIds.has(id)) return
        if (!rememberRequest(turn, id)) return
        const permission = codexMcpApproval(params, turn.items.values(), turn.completedItems, enabledMcp)
        if (!permission) {
          send({ id, result: declinedMcp() })
          // 对话没有活动时间线:只记一行(一个 tool_call 事件会变成回复的分段边界)。
          if (chat) { chat.log?.('CODEX_REQUEST_DECLINED', `alias=${project.alias} method=${message.method} unverifiable`); return }
          turn.events.push({ kind: 'tool_call', tool: 'mcpElicitation', activity: {
            id: `mcp-request-${String(id).slice(0, 100)}`, type: 'tool', status: 'failed', label: '工具请求未能处理',
            detail: '此工具需要尚未支持的表单、外部认证，或无法唯一核实的调用；已拒绝本次请求。',
          } })
          return
        }
        if (!requestCapacity()) return
        const controller = new AbortController(), entry: Approval = { controller, turn, rejection: 'decline', mcp: true }
        approvals.set(id, entry)
        const { input, inputOmitted, target, ...request } = permission
        const preview = chat ? undefined : toolApprovalInput(input)
        let noteRedacted = false
        const note = typeof params.message === 'string'
          ? redactPreviewText(params.message, () => { noteRedacted = true }) : undefined
        const argumentsDisplay = chat ? undefined : toolPermissionDisplay(request.tool, preview?.input, note)
        const display = boundedPermissionDisplay(() => argumentsDisplay && {
          ...argumentsDisplay,
          extra: [{ name: 'MCP server', value: target.server }, { name: 'MCP tool', value: target.tool }],
        })
        const incomplete = inputOmitted || !display || noteRedacted || (params.message != null && note === undefined) ||
          preview?.incomplete
        const wechatReview = incomplete ? { incomplete: true as const } : toolArgumentEvidence(input)
        let feedback: string | undefined
        const onDenied = (reason: string) => { feedback = permissionDenialMessage(request.description, reason); (turn.denialFeedback ??= []).push(feedback) }
        void Promise.resolve().then(() => !controller.signal.aborted && current(turn) && (chat ? chat.approve : context.requestPermission)
          ? chat ? chat.approve!({ ...request, input, ...(request.tool==='mcp__wechat__matter_plan'?{onDenied}:{}) }, controller.signal) : context.requestPermission!({ ...request, mcp: target, ...(display ? { display } : {}),
              ...(Object.keys(wechatReview).length ? { wechatReview } : {}), onDenied }, controller.signal) : false,
        ).catch(() => false).then(allow => {
          if (approvals.get(id) !== entry || controller.signal.aborted || !current(turn)) return
          // The native turn can complete while the decline is being written.
          if (chat && feedback && allow !== true) approvals.delete(id)
          send({ id, result: { action: allow === true ? 'accept' : 'decline', content: null, _meta: null } }, () => {
            if (approvals.get(id) === entry) approvals.delete(id)
            if (allow !== true && feedback) steerDenial(turn, feedback)
          })
        })
      }
      const verifyChild = (metadata: ObjectValue): boolean => {
        const id = metadata.id, parent = metadata.source?.subAgent?.thread_spawn?.parent_thread_id
        if (!codexItemId(id) || id === threadId || !codexItemId(parent) || (parent !== threadId && !descendants.has(parent)) || metadata.cwd !== project.path) return false
        if (!descendants.has(id) && !runtimeCapacity()) return false
        // agent_path 的最后一段就是派活时起的名字(/root/review_auth)
        const path = metadata.source.subAgent.thread_spawn.agent_path, job = typeof path === 'string' ? redactSecrets(path.split('/').at(-1)!).replaceAll('_', ' ').trim().slice(0, 200) : ''
        if (job) childJobs.set(id, job)
        // 哪个模型在做:codex 随 thread 报(可能是 null;老版本没有这一项)
        if (typeof metadata.model === 'string' && /^[\w.:\/-]{1,100}$/.test(metadata.model)) childModels.set(id, metadata.model)
        descendants.set(id, parent); retained = true; unknownBackground.delete(`child:${id}`)
        const waiting = candidates.get(id); candidates.delete(id)
        for (const message of waiting ?? []) route(message)
        return true
      }
      const discoverChild = (id: string) => {
        if (descendants.has(id) || candidates.has(id) || id === threadId) return
        if (!runtimeCapacity()) return
        candidates.set(id, []); retainUnknown(`child:${id}`)
        void request('thread/read', { threadId: id, includeTurns: false }).then(response => {
          if (closing) return
          if (!object(response.thread) || response.thread.id !== id || !verifyChild(response.thread)) {
            const waiting = candidates.get(id); candidates.delete(id)
            for (const message of waiting ?? []) if (rpcId(message.id)) send({id:message.id,result:rejectedRequest(message)})
          }
        }).catch(() => {})
      }
      const registerBackground = (message: Message) => {
        const params = message.params!, item = params.item
        if (!object(item) || !['item/started', 'item/completed'].includes(message.method!)) return
        if (['collabAgentToolCall', 'collabToolCall', 'subAgentActivity'].includes(item.type)) {
          backgroundObserved = true
          retained = true
          const ids: unknown[] = item.type === 'subAgentActivity' ? [item.agentThreadId] : [...(Array.isArray(item.receiverThreadIds) ? item.receiverThreadIds : []), item.receiverThreadId, item.newThreadId]
          for (const id of ids) if (codexItemId(id)) discoverChild(id)
          // An unknown launch remains retained even when it cannot be counted.
        }
        // New writers invalidate an in-flight empty-registry observation.
        // A final completion only removes a writer, so it cannot stale that
        // evidence or strand another orphan from the same terminal producer.
        if (item.type === 'commandExecution' && message.method === 'item/started') {
          const producer = params.threadId === threadId ? rootTurns.get(params.turnId) : occurrences.get(`${params.threadId}:${params.turnId}`)
          const previous = producer?.items.get(item.id)
          if (!previous || (item.processId && item.processId !== previous.processId)) writerRevision++
        }
        if (item.type === 'commandExecution' && message.method === 'item/completed') {
          const key = `command:${params.turnId}:${item.id}`
          if (item.processId && item.exitCode == null && item.status === 'inProgress') { writerRevision++; backgroundObserved = true; retained = true; retainUnknown(key) }
          else unknownBackground.delete(key)
        }
      }
      const route = (message: Message) => {
        if (message.method) {
          const params = message.params ?? {}
          const isRequest = rpcId(message.id)
          const approval = message.method === 'item/commandExecution/requestApproval' || message.method === 'item/fileChange/requestApproval'
          // 主人对话的 on-request(2026-10-26):命令 / 改文件 / MCP 调用的审批交给 chat.approve,走下面和工作台同一条路。
          if (chat && isRequest && !(chat.approve && (approval || isMcpRequest(message)))) {
            // 对话没有界面接提问 / 其余请求;没给 approve 的会话审批也一律拒(= 审批 never;访客的 untrusted 也是拒),会话照常往下跑。
            // codex 收到拒绝会把这次调用记成失败,模型看得到、可以改用别的说法 —— 和以前 SDK 下 codex exec 自己拒掉一样。
            chat.log?.('CODEX_REQUEST_DECLINED', `alias=${project.alias} method=${message.method}`)
            if (message.method === 'item/permissions/requestApproval') send({ id: message.id, result: { permissions: {}, scope: 'turn' } })
            else if (approval || trackedRequest(message)) send({ id: message.id, result: rejectedRequest(message) })
            else send({ id: message.id, error: { code: -32601, message: 'This request is not supported in Tendhearth CC chat.' } })
            if (active?.id && params.turnId === active.id) clearWatchdog(active)
            return
          }
          if (isRequest && !approval && !trackedRequest(message)) {
            if (message.method === 'item/permissions/requestApproval') send({ id: message.id, result: { permissions: {}, scope: 'turn' } })
            else { send({ id: message.id, error: { code: -32601, message: 'This request is not supported in CC Workbench.' } }); fatal('codex_unsupported_server_request') }
            return
          }
          if (lifetime && !closing) {
            if (stopped && message.method === 'turn/started' && params.threadId === threadId && codexItemId(params.turn?.id)) {
              const pending = active && !active.id ? active : [...pendingStarts].find(turn => !turn.id)
              if (pending) { pending.id = params.turn.id; pending.cancelled = false; pendingStarts.delete(pending); rootTurns.set(pending.id!, pending); for (const early of pending.early.splice(0)) route(early) }
              return
            }
            // Native notifications can precede turn/start's response. Keep their
            // wire order until the acknowledged root turn can establish lineage.
            if (active && !active.id && params.threadId !== threadId && params.threadId && !descendants.has(params.threadId) && !candidates.has(params.threadId)) {
              if (!bufferCapacity(message)) return
              active.early.push(message); return
            }
            if (message.method === 'thread/started' && object(params.thread)) { verifyChild(params.thread); return }
            const senderOwned = params.threadId === threadId ? rootTurns.has(params.turnId) || active?.id === params.turnId : occurrences.has(`${params.threadId}:${params.turnId}`)
            if (senderOwned) registerBackground(message)
            if (params.threadId !== threadId && candidates.has(params.threadId)) {
              const waiting = candidates.get(params.threadId)!
              if (!bufferCapacity(message)) return
              waiting.push(message); return
            }
            if (message.method === 'turn/started' && descendants.has(params.threadId) && codexItemId(params.turn?.id)) {
              const key = `${params.threadId}:${params.turn.id}`
              if (occurrences.has(key)) return
              const previous = childTurns.get(params.threadId)
              if (previous?.occurrence?.running) { fatal('codex_overlapping_child_turn'); return }
              if (!runtimeCapacity()) return
              const owned = makeTurn(params.threadId, params.turn.id)
              owned.occurrence = new CodexChildOccurrence(params.threadId, params.turn.id, descendants.get(params.threadId)!, childJobs.get(params.threadId), childModels.get(params.threadId))
              writerRevision++; childTurns.set(params.threadId, owned); occurrences.set(key, owned)
              owned.events.push(owned.occurrence.event()); return
            }
          }
          if (lifetime && stopped && message.method === 'turn/completed') {
            const known = params.threadId === threadId ? rootTurns.get(params.turn?.id) : occurrences.get(`${params.threadId}:${params.turn?.id}`)
            if (known) { known.terminal = true; dropPendingRequests(known) }
          }
          if (message.method === 'serverRequest/resolved') {
            const pending = approvals.get(params.requestId), question = questions.get(params.requestId)
            const owner = pending?.turn ?? question?.turn
            if (owner && (owner.threadId !== params.threadId || (params.turnId != null && params.turnId !== owner.id))) return
            const matching = params.threadId === threadId ? active : childTurns.get(params.threadId)
            if (!owner && !matching?.early.some(queued => queued.id === params.requestId)) return
            if (matching) {
              matching.early = matching.early.filter(queued => queued.id !== params.requestId)
              if (rpcId(params.requestId) && !rememberRequest(matching, params.requestId)) return
            }
            if (pending) { approvals.delete(params.requestId); pending.controller.abort() }
            if (question) { questions.delete(params.requestId); question.controller.abort() }
            return
          }
          if (lifetime && !isRequest && message.method === 'item/completed' && params.item?.type === 'commandExecution') {
            const previous = params.threadId === threadId ? rootTurns.get(params.turnId) : occurrences.get(`${params.threadId}:${params.turnId}`)
            if (previous && !current(previous) && previous.items.has(params.item.id)) {
              const item = {...previous.items.get(params.item.id), ...params.item}, event = codexActivityEvent(item, true)
              if (item.status !== 'inProgress') previous.items.delete(item.id)
              if (event?.kind === 'tool_call' && event.activity) lifetime.push(previous.occurrence ? {...event,activity:{...event.activity,id:`${previous.occurrence.id}:${event.activity.id}`,parentId:previous.occurrence.id}} : event, reconcileUnstartedCommands())
              return
            }
          }
          const turn = params.threadId === threadId ? active : lifetime ? childTurns.get(params.threadId) : undefined
          if (isRequest && trackedRequest(message) && turn?.questionIds.has(message.id!)) return
          if (!turn || (turn.cancelled && message.method !== 'turn/completed') || closing || stopped) {
            if (isRequest) send({ id: message.id, result: rejectedRequest(message) })
            return
          }
          if (!turn.id) {
            if (!bufferCapacity(message)) return
            if (turn.early.length > 1_000) { fatal('codex_protocol_buffer_limit'); return }
            turn.early.push(message); return
          }
          const eventTurn = message.method.startsWith('turn/') ? params.turn?.id : params.turnId
          if (eventTurn !== turn.id) { if (isRequest) send({ id: message.id, result: rejectedRequest(message) }); return }
          // 有进展(条目、增量、审批/提问请求、回合结束)⇒ 撤掉边界超时;重试通知不算进展。
          if (!turn.occurrence && (isRequest || message.method.startsWith('item/') || message.method === 'turn/completed')) clearWatchdog(turn)
          if (isRequest && (approvals.get(message.id!)?.turn ?? questions.get(message.id!)?.turn) && (approvals.get(message.id!)?.turn ?? questions.get(message.id!)?.turn) !== turn) {
            send({id:message.id,result:rejectedRequest(message)}); fatal('codex_duplicate_server_request'); return
          }
          if (isRequest) { if (isMcpRequest(message)) onMcpApproval(message, turn); else if (isUserQuestion(message)) onQuestion(message, turn); else onApproval(message, turn); return }
          // 用量(每件事花了多少,2026-10-20):一轮里每次模型调用的 `last` 加起来;total 是整条线程累计的(续接后含历史),不用。
          if (!turn.occurrence && message.method === 'thread/tokenUsage/updated') {
            const last = codexBreakdown(params.tokenUsage?.last)
            if (last) turn.usage = sumTurnUsage(turn.usage, last)
            return
          }
          if (!turn.occurrence && message.method === 'model/rerouted' && nativeModelId(params.toModel)) {
            if (chat) turnModel = params.toModel
            context.reportExecution?.({model:params.toModel,sessionId:threadId,source:'native_reroute'})
          }
          if (chat) {
            if ((message.method === 'item/started' || message.method === 'item/completed') && object(params.item)) {
              const item = params.item, done = message.method === 'item/completed'
              if (done && codexItemId(item.id)) { if (turn.completedItems.has(item.id)) return; turn.completedItems.add(item.id) }
              if (item.type === 'agentMessage') {
                // 每条助理消息是一条完整消息、自成一段(spec §4.2:最后的话 = 回合结束前最后一条)。
                if (done && typeof item.text === 'string') turn.events.push({ kind: 'text', text: item.text, ownSegment: true })
                return
              }
              if (item.type === 'error') {
                // 非致命的错误条目(比如某个 MCP 起不来):只记日志,**永远不当回复**(#190 / #197)。
                if (done) chat.log?.('CODEX_ITEM_ERROR', `alias=${project.alias} ${String(item.message ?? '').slice(0, 300)}`)
                return
              }
              // 审批要对上条目(改文件的 diff、MCP 调用的参数):有人答审批时,进行中的工具条目留一份,完成就丢。
              if (chat.approve && codexItemId(item.id)) {
                if (done) turn.items.delete(item.id)
                else cacheItem(turn, { ...turn.items.get(item.id), ...item })
              }
              // 工具类条目:每个只产一次 tool_call,在第一次见到它时(通常是 item/started —— 分段边界落在命令开跑之前)。
              const key = codexItemId(item.id) ? item.id : undefined
              const seen = (turn.toolItems ??= new Set())
              if (key ? seen.has(key) : !done) return
              if (key) seen.add(key)
              const call = codexChatToolCall(item)
              if (call) turn.events.push(call)
              return
            }
            // 逐字增量 / 补丁增量:对话只要整条消息与每个工具一次,工作台的时间线不发。补丁增量更新留着的条目(审批看 diff)。
            if (message.method === 'item/fileChange/patchUpdated' && chat.approve && codexItemId(params.itemId) && Array.isArray(params.changes) && turn.items.has(params.itemId)) {
              cacheItem(turn, { ...turn.items.get(params.itemId), id: params.itemId, type: 'fileChange', changes: params.changes })
            }
            if (message.method === 'item/agentMessage/delta' || message.method === 'item/fileChange/patchUpdated') return
          }
          if (message.method === 'item/started' && object(params.item)) {
            const item = params.item
            if (codexItemId(item.id) && turn.completedItems.has(item.id)) return
            if (typeof item.id === 'string' && !cacheItem(turn, item)) return
            const event = codexActivityEvent(item, false)
            if (event) turn.events.push(turn.occurrence && event.kind === 'tool_call' && event.activity ? { ...event, activity: { ...event.activity, id: `${turn.occurrence.id}:${event.activity.id}`, parentId: turn.occurrence.id } } : event)
          } else if (message.method === 'item/fileChange/patchUpdated' && typeof params.itemId === 'string' && Array.isArray(params.changes)) {
            if (turn.completedItems.has(params.itemId)) return
            const item = { ...turn.items.get(params.itemId), id: params.itemId, type: 'fileChange', changes: params.changes }
            if (!cacheItem(turn, item)) return
            const event = codexActivityEvent(item, false)
            if (event) turn.events.push(turn.occurrence && event.kind === 'tool_call' && event.activity ? { ...event, activity: { ...event.activity, id: `${turn.occurrence.id}:${event.activity.id}`, parentId: turn.occurrence.id } } : event)
          } else if (message.method === 'item/agentMessage/delta' && codexItemId(params.itemId) && typeof params.delta === 'string' && params.delta && !turn.completedItems.has(params.itemId)) {
            if (turn.occurrence) { turn.occurrence.text(params.itemId, params.delta, false); turn.events.push(turn.occurrence.event()) }
            else turn.events.push({ kind: 'text', itemId: params.itemId, textMode: 'append', text: params.delta })
          } else if (message.method === 'item/completed' && object(params.item)) {
            const item = { ...turn.items.get(params.item.id), ...params.item }
            if (codexItemId(item.id)) {
              if (turn.completedItems.has(item.id)) return
              turn.completedItems.add(item.id)
              if (!cacheItem(turn, item)) return
            }
            if (item.type === 'agentMessage' && typeof item.text === 'string') {
              if (turn.occurrence) { turn.occurrence.text(item.id, item.text, true); turn.events.push(turn.occurrence.event()) }
              else turn.events.push({ kind: 'text', text: item.text, ...(codexItemId(item.id) ? { itemId: item.id, textMode: 'replace' as const } : {}) })
            } else {
              const event = codexActivityEvent(item, true)
              if (event) turn.events.push(turn.occurrence && event.kind === 'tool_call' && event.activity ? { ...event, activity: { ...event.activity, id: `${turn.occurrence.id}:${event.activity.id}`, parentId: turn.occurrence.id } } : event)
            }
          } else if (message.method === 'error' && params.willRetry) {
            // 非终止:codex 自己在重试(连不上 / 流断了)。记下最后一条,起 connect 上限。
            if (!turn.occurrence) { turn.lastRetry = object(params.error) ? params.error : undefined; armWatchdog(turn, 'connect') }
          } else if (message.method === 'error' && !params.willRetry) {
            const message=typeof params.error?.message==='string'?params.error.message:'codex_turn_failed'
            const event=codexErrorEvent(message)
            const providerCode=codexAppServerErrorCode(params.error)
            // Precise model rejection refines bad-request; other native classes stay authoritative.
            const code=providerCode&&providerCode!=='invalid_request'?providerCode:event.code??providerCode
            finish(turn,{...event,...(code?{code}:{})})
          } else if (message.method === 'turn/completed') {
            turn.terminal = true
            if (turn.occurrence) {
              if (!chat && !turn.cancelled && turn.denialFeedback?.length && ['completed','interrupted'].includes(params.turn?.status)) {
                if (turn.resumingDenial) return
                turn.resumingDenial = true
                void (async()=>{
                  await turn.denialDelivery
                  if (!current(turn) || stopped || closing || runtimeEnded || broken) return
                  const feedback=turn.denialFeedback?.splice(0).join('\n\n')
                  if (feedback) {
                    const text=`子执行者 ${turn.threadId} 的操作被拒绝。请在拥有此任务的原会话中继续处理：\n\n${feedback}`
                    if (active) {
                      (active.denialFeedback??=[]).push(text)
                      steerDenial(active,text)
                    } else {
                      const next=launch(text)
                      void next.accepted.catch(error=>{if(active===next.turn)finish(next.turn,codexErrorEvent(error instanceof Error?error.message:String(error)))})
                    }
                  }
                  // Finalize the child only after the owning parent holds the
                  // feedback; duplicate terminal notifications cannot redeliver it.
                  turn.resumingDenial=false
                  route(message)
                })().catch(error=>{if(current(turn))finish(turn,codexErrorEvent(error instanceof Error?error.message:String(error)))})
                return
              }
              for (const item of Array.isArray(params.turn?.items) ? params.turn.items : []) if (item.type === 'agentMessage' && codexItemId(item.id) && typeof item.text === 'string') turn.occurrence.text(item.id, item.text, true)
              dropPendingRequests(turn); retainUnfinishedCommands(turn); turn.occurrence.finish(params.turn?.status)
              turn.events.push(turn.occurrence.event(), reconcileUnstartedCommands()); childTurns.delete(turn.threadId); pruneFinishedTurn(turn); return
            }
            // Chat only queues denial feedback for matter_plan validation failures.
            if (!turn.cancelled && turn.denialFeedback?.length && ['completed', 'interrupted'].includes(params.turn?.status)) {
              if (turn.resumingDenial) return
              turn.resumingDenial = true; clearWatchdog(turn)
              void (async () => {
                await turn.denialDelivery
                if (!current(turn) || turn.cancelled || closing || stopped) return
                if (!turn.denialFeedback?.length) { turn.resumingDenial = false; route(message); return }
                const feedback = turn.denialFeedback.join('\n\n')
                turn.denialFeedback = []
                dropPendingRequests(turn); retainUnfinishedCommands(turn); pruneFinishedTurn(turn)
                active = undefined
                if (!chat) context.reportNotice?.('这一步已拒绝，正在同一会话中换一种做法继续。')
                const next = launch(feedback, undefined, turn.events)
                if (turn.usage) next.turn.usage = sumTurnUsage(next.turn.usage, turn.usage)
                await next.accepted
              })().catch(error => { if (active) finish(active, codexErrorEvent(error instanceof Error ? error.message : String(error))) })
              return
            }
            if (params.turn?.status === 'completed' && !turn.cancelled) finish(turn, { kind: 'result', sessionId: threadId, numTurns: 1, durationMs: typeof params.turn.durationMs === 'number' ? params.turn.durationMs : Date.now() - turn.startedAt, ...(turn.usage ? { usage: turn.usage } : {}) })
            else if (params.turn?.status === 'interrupted') finish(turn, { kind: 'error', message: turn.cancelled ? 'Codex 本轮已停止。' : turn.rejectedOperation ? '这次操作已被拒绝，Codex 已结束本轮。可以补充要求后继续。' : 'Codex 本轮已中断，未能确认完成。可以补充要求后继续。' })
            else { const message=typeof params.turn?.error?.message==='string'?params.turn?.error.message:'Codex 本轮未能完成，可以补充要求后重试。'
            const event=codexErrorEvent(message)
            const providerCode=codexAppServerErrorCode(params.turn?.error)
            // Precise model rejection refines bad-request; other native classes stay authoritative.
            const code=providerCode&&providerCode!=='invalid_request'?providerCode:event.code??providerCode
            finish(turn,{...event,...(code?{code}:{})})
            }
          }
        } else if (rpcId(message.id)) {
          const rpc = rpcs.get(message.id)
          if (!rpc) return // A timed-out or cancelled client's late response.
          rpcs.delete(message.id); rpc.clear()
          if (message.error) {
            const detail = chat && message.error.code === -32601 ? 'codex_rpc_method_not_found'
              : typeof message.error.message === 'string' ? message.error.message : 'codex_rpc_failed'
            const error = codexRpcError(detail)
            rejectedRpcs.add(error)
            rpc.reject(error)
          }
          else if (object(message.result)) rpc.resolve(message.result)
          else { rpc.reject(new Error('codex_invalid_rpc_response')); fatal('codex_invalid_rpc_response') }
        } else fatal('codex_invalid_protocol_message')
      }
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', chunk => {
        if (closing) return
        buffer += String(chunk)
        while (buffer.includes('\n') && !closing) {
          const end = buffer.indexOf('\n'), line = buffer.slice(0, end); buffer = buffer.slice(end + 1)
          if (line.length > 4_000_000) { fatal('codex_protocol_buffer_limit'); return }
          if (!line.trim()) continue
          try {
            const message: unknown = JSON.parse(line)
            if (!object(message) || (message.method !== undefined && typeof message.method !== 'string') || (message.params !== undefined && !object(message.params))) throw new Error('invalid message')
            route(message)
          } catch { fatal('codex_invalid_protocol_message') }
        }
        if (buffer.length > 4_000_000) fatal('codex_protocol_buffer_limit')
      })
      // 对话侧留住 stderr 的最后一段:app-server 自己退出时(登录失效、配置坏了)真因常在这里,用来给错误补码。
      let stderrTail = ''
      if (chat) { child.stderr.setEncoding('utf8'); child.stderr.on('data', chunk => { stderrTail = (stderrTail + String(chunk)).slice(-4000) }) }
      else child.stderr.resume()
      child.stdin.on('error', () => fatal('codex_protocol_write_failed'))
      child.stdin.on('close', () => fatal('codex_protocol_write_failed'))
      child.on('error', () => { exited = true; resolveExit(); fatal('codex_process_start_failed') })
      child.on('exit', (code, signal) => {
        exited = true; resolveExit()
        if (!closing) fatal(`codex_process_exited: ${signal ?? code ?? 'unknown'}${chat && stderrTail.trim() ? `\n${stderrTail.trim().slice(-1000)}` : ''}`)
      })
      const abortStartup = () => { void close().catch(() => {}) }
      startupSignal?.addEventListener('abort', abortStartup, { once: true })
      try {
        startupSignal?.throwIfAborted()
        const initialized = await request('initialize', { clientInfo: chat ? { name: 'tendhearth_cc', title: 'Tendhearth CC', version: APP_VERSION } : { name: 'cc_workbench', title: 'CC Workbench', version: APP_VERSION }, capabilities: { experimentalApi: !!lifetime, requestAttestation: false } })
        if (chat && typeof initialized.userAgent === 'string') {
          // Only the version token before the platform details identifies the running CLI.
          const reportedVersion = /^[^/\r\n]+\/(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?:\+[0-9A-Za-z.-]+)?(?:\s|$)/.exec(initialized.userAgent)?.[1]
          if (reportedVersion) {
            cliVersion = Promise.resolve(reportedVersion)
            context.reportStartupTarget?.(undefined, cliVersion)
          }
        }
        // Registration-before-parent-result was verified with this exact native
        // protocol version. New/unknown versions retain instead of claiming EOF.
        registrationVerified = typeof initialized.userAgent === 'string' && /^[^/\r\n]+\/0\.153\.4(?:\s|$)/.test(initialized.userAgent)
        if (lifetime && !registrationVerified) retained = true
        send({ method: 'initialized' })
        const native = await request('config/read', { cwd: project.path, includeLayers: false })
        // codex 自己报的有效配置(含 MDM / 云端托管层、项目信任、-c 覆盖)才是这个会话真正的端点。
        const configuredModel = native.config?.model
        const route = codexTargetFromConfig(native.config, childEnv)
        spawnTarget = codexTargetToCall(route, model ?? (nativeModelId(configuredModel) ? configuredModel : null))
        chat && context.reportStartupTarget?.(context.resumeSessionId && !model ? undefined : spawnTarget, cliVersion)
        const proxy = native.config?.features?.network_proxy
        if (proxy != null && proxy !== false) throw Error('codex_unverified_thread_policy')
        const resumeParams = context.resumeSessionId ? { threadId: context.resumeSessionId, excludeTurns: true } : {}
        let response: ObjectValue
        if (chat) {
          // 对话侧:系统指令走 codex 的开发者指令槽(以前 SDK 没有这个槽,只能前置到第一条消息里)。
          // 有人答审批:审批交给客户端(不让主人配置里的自动审阅代答),daemon 给的 MCP 才认它的审批请求
          // (主人自己 codex 配置里的 MCP 不认,照旧拒);版本太旧核实不了 MCP 审批 ⇒ MCP 审批照旧拒。
          if (chat.approve && object(chat.config.mcp_servers) && supportsCodexMcpApproval(initialized.userAgent)) for (const name of Object.keys(chat.config.mcp_servers)) enabledMcp.add(name)
          response = await request(context.resumeSessionId ? 'thread/resume' : 'thread/start', {
            ...resumeParams, ...(context.ephemeral?{ephemeral:true}:{}), cwd: project.path, approvalPolicy: chat.approvalPolicy, sandbox: chat.sandbox,
            ...(chat.approve ? { approvalsReviewer: 'user' } : {}),
            ...(context.appendInstructions ? { developerInstructions: context.appendInstructions } : {}),
            config: chat.config, ...(model ? { model } : {}),
          })
        } else {
          const config = workbenchCodexNativeConfig(discovery!.servers, native.config)
          const matter=options.matterMcp?.(context)
          context.reportMatterTools?.(!!matter)
          const mcpServers:Record<string,unknown>={...config.mcp_servers,...(matter?{'wechat-cc-matter':{...matter,enabled:true,enabled_tools:[...MATTER_TOOL_NAMES],default_tools_approval_mode:'approve'}}:{})}
          const catalog = execution && (execution.model || execution.reasoningEffort) ? await readCodexModelCatalog(request, project.path) : undefined
          if (catalog && execution?.model) selectedModel = executionModel(catalog, execution)
          for (const [name, server] of Object.entries(config.mcp_servers)) if (server.enabled) enabledMcp.add(name)
          const capabilityNotice = codexNativeCapabilityNotice(discovery!.servers, enabledMcp)
          if (capabilityNotice) context.reportNotice?.(capabilityNotice)
          if (enabledMcp.size && !supportsCodexMcpApproval(initialized.userAgent)) throw new Error('原生工具逐次批准需要 Codex 0.153.4 或更新版本，请先更新 Codex。')
          response = await request(context.resumeSessionId ? 'thread/resume' : 'thread/start', {
            ...resumeParams,
            cwd: project.path, approvalPolicy: 'on-request', approvalsReviewer: 'user', sandbox: 'workspace-write',
            developerInstructions: context.appendInstructions ?? '', config: {...config,...taskConfig,mcp_servers:mcpServers,features:{...config.features,...taskConfig.features},...(execution?.reasoningEffort ? {model_reasoning_effort:execution.reasoningEffort} : {})},
            ...(model ? {model} : {}),
          })
          if (catalog && execution) selectedModel = executionModel(catalog, execution, response.model)
        }
        if (chat) {
          const providerMatches = !('unresolved' in route) && (response.modelProvider == null || response.modelProvider === route.providerId)
          if (!providerMatches) spawnTarget = { provider: 'codex', model: spawnTarget.model, unresolved: true }
          if (nativeModelId(response.model)) spawnTarget = { ...spawnTarget, model: response.model }
          context.reportStartupTarget?.(context.resumeSessionId && !model && !nativeModelId(response.model) ? undefined : spawnTarget, cliVersion)
        }
        if (typeof response.thread?.id !== 'string' || !response.thread.id) throw new Error('codex_missing_thread_id')
        if (context.resumeSessionId && response.thread.id !== context.resumeSessionId) throw new Error('codex_resume_thread_mismatch')
        if (chat ? !samePath(response.cwd, project.path) : response.cwd !== project.path) throw new Error('codex_unverified_thread_cwd')
        const sandbox = response.sandbox
        if (chat) {
          // 起出来的线程必须就是 compilePolicy 要的那一档;codex 报回来的对不上(配置层盖掉了、版本不认)⇒ 不开。
          if (response.approvalPolicy !== chat.approvalPolicy || sandbox?.type !== SANDBOX_TYPE[chat.sandbox] ||
              (chat.approve && response.approvalsReviewer !== 'user') ||
              (chat.sandbox !== 'danger-full-access' && sandbox.networkAccess !== false)) throw new Error('codex_unverified_thread_policy')
        } else if (response.approvalPolicy !== 'on-request' || response.approvalsReviewer !== 'user' ||
            sandbox?.type !== 'workspaceWrite' || sandbox.networkAccess !== false ||
            sandbox.excludeTmpdirEnvVar !== true || sandbox.excludeSlashTmp !== true ||
            !Array.isArray(sandbox.writableRoots) || sandbox.writableRoots.some((root: unknown) => root !== project.path && root !== taskEnv.TMPDIR) ||
            (taskEnv.TMPDIR && !sandbox.writableRoots.includes(taskEnv.TMPDIR))) {
          throw new Error('codex_unverified_thread_policy')
        }
        threadId = response.thread.id
        if (nativeModelId(response.model)) {
          spawnTarget = { ...spawnTarget, model: response.model }
          context.reportExecution?.({model:response.model,...(nativeModelId(response.reasoningEffort) ? {reasoningEffort:response.reasoningEffort} : {}),sessionId:threadId,source:'native_response'})
        }
        if (!model && configuredModel == null && !context.resumeSessionId) chat?.onNativeDefault?.(spawnTarget, cliVersion)
      } catch (error) { await close(); throw error }
      finally { startupSignal?.removeEventListener('abort', abortStartup) }
      const launch = (text: string, attachments?: readonly AgentAttachment[], sharedEvents?: EventQueue) => {
        if (active) throw new Error('codex_turn_already_running')
        if (closing || exited || broken || stopped || runtimeEnded) throw broken ?? new Error('codex_session_closed')
        validateAttachments(attachments)
        const input = turnInput(text, attachments), turn = makeTurn()
        if (sharedEvents) turn.events = sharedEvents
        turnModel = undefined
        writerRevision++; active = turn; if (lifetime) pendingStarts.add(turn); turn.events.push({ kind: 'init', sessionId: threadId })
        armWatchdog(turn, 'first_event')
        const accepted = request('turn/start', { threadId, input }).then(response => {
          if (closing) throw new Error('codex_session_closed')
          if (typeof response.turn?.id !== 'string' || !response.turn.id) { fatal('codex_missing_turn_id'); throw new Error('codex_missing_turn_id') }
          if (lifetime && !runtimeCapacity()) throw new Error('codex_runtime_record_limit')
          if (turn.id && turn.id !== response.turn.id) { fatal('codex_turn_start_mismatch'); throw new Error('codex_turn_start_mismatch') }
          const hadId = !!turn.id
          turn.id = response.turn.id; if (lifetime) { pendingStarts.delete(turn); rootTurns.set(turn.id!, turn) }
          if (lifetime && stopped) { if (!hadId) turn.cancelled = false; for (const message of turn.early.splice(0)) route(message); throw new Error('codex_session_closed') }
          if (turn.cancelled) { void request('turn/interrupt', { threadId, turnId: turn.id }).catch(() => {}); throw new Error('codex_turn_cancelled') }
          for (const message of turn.early.splice(0)) route(message)
        }).catch(error => {
          if (!broken && !stopped) pendingStarts.delete(turn)
          if (active === turn) finish(turn, codexErrorEvent(error instanceof Error ? error.message : 'codex_turn_start_failed'))
          throw error
        })
        return { turn, accepted }
      }
      const submitted = new Map<string, { fingerprint: string; accepted: Promise<AgentInputAcceptance> }>()
      let initialAcceptance: Promise<void> = Promise.resolve(), submitTail: Promise<void> = Promise.resolve()
      const runtime: AgentWorkbenchRuntime | undefined = lifetime ? {
        events: { [Symbol.asyncIterator]: () => lifetime.iterate()[Symbol.asyncIterator]() },
        start(text, attachments) {
          if (runtimeStarted) throw new Error('codex_runtime_already_started')
          const launched = launch(text, attachments); runtimeStarted = true
          initialAcceptance = launched.accepted
          void initialAcceptance.catch(error => { if (active === launched.turn) finish(launched.turn, codexErrorEvent(String(error.message ?? error))) })
        },
        submit(requestId, text, attachments) {
          attachments = attachments?.map(item => ({...item}))
          if (!runtimeStarted || runtimeEnded || closing || stopped || broken) return Promise.reject(new Error('codex_session_closed'))
          try {
            if (!codexItemId(requestId) || typeof text !== 'string' || (!text.trim() && !attachments?.length)) throw new Error('codex_empty_input')
            validateAttachments(attachments); turnInput(text, attachments)
          } catch (error) { return Promise.reject(error) }
          const fingerprint = JSON.stringify([text, attachments?.map(item => [item.name, item.mime, item.sha256])])
          const prior = submitted.get(requestId)
          if (prior) return prior.fingerprint === fingerprint ? prior.accepted : Promise.reject(new Error('codex_input_id_conflict'))
          if (submitted.size >= 1000) return Promise.reject(new Error('codex_input_limit'))
          // Keep the epoch while an accepted native input can produce additional turns.
          // RPC uncertainty also retains ownership; it must never trigger an automatic retry.
          retained = true
          const accepted = submitTail.then(async () => {
            await initialAcceptance
            if (closing || stopped || runtimeEnded || broken) throw new Error('codex_session_closed')
            if (!active) { const launched=launch(text, attachments); await launched.accepted; return {mode:'send' as const,turnId:launched.turn.id!} }
            const turn = active, expectedTurnId = turn.id
            if (!expectedTurnId || turn.cancelled) throw new Error('codex_no_active_turn')
            const response = await request('turn/steer', { threadId, expectedTurnId, input: turnInput(text, attachments) })
            if (response.turnId !== expectedTurnId) throw new Error('codex_steer_turn_mismatch')
            if (closing || stopped || broken || turn.cancelled) throw new Error('codex_session_closed')
            return {mode:'steer' as const,turnId:expectedTurnId}
          })
          submitted.set(requestId, { fingerprint, accepted }); submitTail = accepted.then(() => {},() => {})
          return accepted
        },
        snapshot() { return { retained, foreground: stopped || closing ? 'idle' : active ? 'running' : 'idle', backgroundCount: childTurns.size + unknownBackground.size, input: stopped || closing || runtimeEnded ? 'queue' : active ? active.id ? 'steer' : 'queue' : 'send' } },
      } : undefined
      return {
        ...(runtime ? { workbenchRuntime: runtime } : {}),
        callTarget: () => spawnTarget,
        ...(chat ? { confirmationTarget: () => turnModel ? { ...spawnTarget, model: turnModel } : spawnTarget } : {}),
        ...(cliVersion ? { confirmationVersion: () => cliVersion } : {}),
        processGroups: () => (!terminated && !freezer.frozen && process.platform !== 'win32' && child.pid ? [child.pid] : []),
        // 沙盒验证过(src/adapters/executors/suspend-resume.sandbox.test.ts):冻住期间被掐断的流,放开后 codex 自己
        // 「Reconnecting… 1/5」重试接上;放开后再收到的 willRetry 由 connect 看门狗照常管。
        suspension: {
          async suspend() {
            if (closing || stopped || exited || broken || terminated) return false
            const freezing = freezer.freeze()
            if (freezer.frozen) timers.pause()
            return freezing
          },
          resume() { if (terminated) return; freezer.thaw(); timers.resume() },
          terminate: terminateFrozen,
        },
        dispatch(text, attachments) {
          if (runtime) throw new Error('codex_runtime_requires_lifetime_stream')
          const { turn, accepted } = launch(text, attachments)
          void accepted.catch(error => { if (active === turn) finish(turn, codexErrorEvent(error instanceof Error ? error.message : 'codex_turn_start_failed')) })
          return turn.events.iterate()
        },
        async steer(text, attachments) {
          const turn = active
          if (!turn?.id || turn.cancelled || closing || exited || broken) throw new Error('codex_no_active_turn')
          validateAttachments(attachments)
          if (typeof text !== 'string' || (!text.trim() && !attachments?.length)) throw new Error('codex_empty_input')
          const expectedTurnId = turn.id
          const response = await request('turn/steer', { threadId, expectedTurnId, input: turnInput(text, attachments) })
          if (response.turnId !== expectedTurnId) throw new Error('codex_steer_turn_mismatch')
          if (!current(turn) || exited || broken) throw new Error('codex_steer_no_longer_active')
        },
        async cancel() {
          if (lifetime) {
            if (stopped) return
            stopped = true; dropPendingRequests()
            const turns = [...(active ? [active] : []), ...childTurns.values()]
            await Promise.allSettled(turns.map(turn => { turn.cancelled = true; return turn.id ? request('turn/interrupt', { threadId: turn.threadId, turnId: turn.id }).then(() => { if (registrationVerified) turn.terminal = true }) : Promise.resolve() }))
            return
          }
          const turn = active
          if (!turn || closing) return
          turn.cancelled = true; dropPendingRequests(turn)
          if (chat) {
            // 对话侧:codex 确认中断了(0.153.4 只在 TurnAborted 之后才回)就以「已停止」收掉这一轮,下一轮马上能发。
            // 还没拿到回合号的:turn/start 的应答到了会自己发中断并收尾(launch)。
            if (!turn.id) return
            try { await request('turn/interrupt', { threadId, turnId: turn.id }) }
            finally { if (active === turn) finish(turn, { kind: 'error', message: 'Codex 本轮已停止。' }) }
            return
          }
          if (turn.id) await request('turn/interrupt', { threadId, turnId: turn.id })
          // The acknowledgement means interruption was requested. close()
          // still owns process termination and must confirm actual exit.
        },
        close,
        alive: () => !broken && !closing && !exited && !stopped && !closePromise,
        threadId: () => threadId,
      }
}
