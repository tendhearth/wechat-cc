import { parseVersion } from '../../../domain/cli-upgrade/version'
import { CLI_SPECS } from '../../../domain/cli-upgrade/specs'
import { toolApprovalInput } from '../../../domain/workbench/tool-input-preview'
import { toolArgumentEvidence } from '../tool-argument-evidence'
import { permissionCwd, toolPermissionDisplay } from '@wechat-cc/protocol'
import type { ChatApprovalLifecycle } from '../chat-approval'
import { claudeResultUsage } from '../../../domain/turn-usage'
import { query, type CanUseTool, type Options, type PermissionResult, type SDKMessage, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { toolInputFacts } from '../../../domain/permission-rules/facts'
import { permissionDenialMessage } from '../../../domain/permission-denial'
import type { AgentAttachment, AgentEvent, AgentProject, AgentProvider, AgentSession, PermissionMode, SpawnContext } from '../../../ports/agent-provider'
import { classifyToolUse, TIER_PROFILES, type TierProfile, type ToolKind } from '../../../domain/user-tier'
import { WORKBENCH_PERMISSION_DESCRIPTION_MAX, WORKBENCH_PERMISSION_TOOL_MAX } from '../../workbench/permissions'
import { validateUserInputAnswers, validateUserInputRequest } from '../../workbench/user-input'
import { isCompanionMcp, nativeMcpInputPreview } from './claude-native-config'
import { isMatterMcpTool } from '../matter-mcp'
import type { CallTarget } from '../../../lib/network-gate'
import { log } from '../../../lib/log'
import { AsyncQueue } from '../../../lib/async-queue'
import { isAuthFail } from '../../../domain/auth-fail'
import { codeForHttpStatus, isContextOverflow, errorWithProviderCode, providerErrorCodeOf } from '../../../lib/provider-error-code'
import { claudeApiErrorCode } from './claude-api-error-code'
import { classifyProviderError } from '../../../domain/provider-quota'
import { discoverClaudeModels } from './claude-model-catalog'
import { executionModel, nativeModelId } from '../../../domain/workbench/native-model-catalog'
import { createClaudeWorkbenchSession } from './claude-workbench-runtime'
import { claudeApiFailure, claudeAssistantFailure, claudeResultFailure, parseToolUseToEvent, userContent } from './claude-sdk-messages'
import { authorize, type AuthSubject } from '../../../domain/authorize'
import { lookup } from '../../../domain/capability-matrix'
import { sessionSubprocessEnv } from '../subprocess-env'
import { makeCheckupProxy, checkupTransportSafe, usesCheckupProxy } from './checkup-proxy'

export { CLAUDE_CAPABILITIES } from '../../../domain/provider-capabilities'

// 档位 × 模式 → SDK 选项的翻译挪到 core/policy.ts(3c Policy 编译器第 1 步);旧名字从那里转出,调用方不变。
export { tierProfileToClaudeSdkOpts, type ClaudeTierSdkOpts } from '../../../domain/policy'

export interface ClaudeAgentProviderOptions {
  /**
   * Build the Options bag for this spawn. `chatId` is required so the
   * builder can construct a canUseTool whose resolveTier/mode closures
   * are bound to THIS session's chatId — not the process-wide
   * `lastActiveChatId` ref, which under concurrent dispatch could read
   * another chat's id mid-call and cross-resolve the tier.
   */
  sdkOptionsForProject: (alias: string, path: string, tierProfile: TierProfile, chatId: string, mcpEnv?: Record<string, string>, appendInstructions?: string, spawnContext?: SpawnContext & { conversationMcp?: boolean }) => Options | Promise<Options>
  /**
   * Path to the `claude` binary, threaded into cheapEval's query() call.
   * Optional — when omitted the SDK's bundled discovery runs. Used in
   * production to bypass the bun-compile findClaudePath() trap that
   * affected the chatroom moderator's haiku eval (see haiku-eval.ts
   * history before its deletion in PR F).
   */
  claudeBin?: string
  confirmationVersion?: (binary: string | undefined) => Promise<string | undefined>
  /**
   * Resolve the STRONG model id for `strongEval` (the /chat verdict). Reads
   * live so a model hot-reload is picked up per call — bootstrap passes
   * `currentClaudeModel`. Omitted → strongEval is not offered.
   */
  strongModel?: () => string | undefined
  /**
   * Test / experiment only: replace the SDK's `query()` (src/test-support/executors/claude-scripted.ts plays scripted SDK message
   * streams through it — the reply-once harness can't `vi.mock` a module). Production omits this.
   */
  queryImpl?: typeof query
  /** Offline transport seam for the run-owned checkup boundary. */
  checkupFetch?: typeof fetch
}

function taskInputPreview(input: Record<string, unknown>): string | null {
  if (typeof input.command === 'string') return `command=${input.command}`
  try {
    const json=JSON.stringify(input)
    return json === '{}' ? '' : `input=${json}`
  } catch {
    return null
  }
}

function claudePermissionNote(options: { title?: string; description?: string; decisionReason?: string }): string {
  return options.title?.trim() || options.description?.trim() || options.decisionReason?.trim() || ''
}

export function claudeTaskPermissionDescription(toolName: string, input: Record<string, unknown>, options: { title?: string; description?: string; decisionReason?: string }): string | null {
  const inputPreview = taskInputPreview(input)
  const context = claudePermissionNote(options)
  const description = [context, inputPreview].filter(Boolean).join('\n') || `Run ${toolName}`
  return inputPreview === null ? null : description
}

export function claudeMcpPermissionDescription(toolName: string, input: unknown): string | null {
  const inputPreview = nativeMcpInputPreview(input)
  if (!inputPreview || inputPreview.length > WORKBENCH_PERMISSION_DESCRIPTION_MAX - 256) return null
  return `${toolName}\n${inputPreview}`
}

/** Claude's task-only permission gate. Workbench has no CC-private messaging
 * or personal-memory MCP surface; local built-ins retain trusted/solo/strict
 * allow/relay/deny policy, with relay decisions owned by the active task run.
 *
 * 判定只在 domain/authorize.ts(架构终态 C2,面 = workbench):MCP 工具按这件事的登记表(没登记 / 登记了但不放进来
 * ⇒ 拒,登记且放进来 ⇒ 问),内置工具按 trusted × solo × strict 的档位 × 类别。这里剩下的只是「问」的那条通道
 * (requestPermission、AskUserQuestion 的结构化提问)和调用被取消 / 细节太大装不下这些通道上的事。
 *
 * `registeredMcpServers`:这件事登记过的原生 MCP(features/workbench/wire.ts 读出来的 native.servers)。给了 ⇒ 任何前缀都对不上
 * 的 MCP 工具在最前面就拒(原来是工作台接线(wire-workbench,现 features/workbench/wire.ts)的 workbenchClaudeOptions 外面手包的一层,同一句话、同一个先后)。
 * 必填:漏传会悄悄少掉这一层拒(评审 10-25)。`null` = 明说不做这一层,只有直接测内层判定的测试这样用。 */
const WORKBENCH_SUBJECT: AuthSubject = { surface: 'workbench', tier: TIER_PROFILES.trusted, permissionMode: 'strict', executor: 'claude' }
/** 一起做里的 MCP 工具不看档位、只看登记表(descriptor.mcp);类别填第三方插件那一类,不参与判定。 */
const WORKBENCH_MCP_KIND: ToolKind = 'plugin_tool'

export function makeWorkbenchClaudeCanUseTool(
  requestPermission: SpawnContext['requestPermission'] | undefined,
  requestUserInput: SpawnContext['requestUserInput'] | undefined,
  admittedMcpServers: readonly string[],
  registeredMcpServers: readonly string[] | null,
  matterTools=false,
): CanUseTool {
  return async (toolName, input, options) => {
    if(matterTools&&isMatterMcpTool(toolName))return options.signal.aborted
      ? {behavior:'deny',message:'This task tool call was cancelled.'}
      : {behavior:'allow',updatedInput:input}
    if (registeredMcpServers !== null && toolName.startsWith('mcp__') && !registeredMcpServers.some(name => toolName.startsWith(`mcp__${name}__`))) {
      const auth = authorize(WORKBENCH_SUBJECT, { name: toolName, kind: WORKBENCH_MCP_KIND, mcp: 'unregistered' })
      if (auth.verdict === 'deny') return { behavior:'deny', message:'This tool is not registered for the task.' } satisfies PermissionResult
    }
    if (options.signal.aborted) {
      return { behavior:'deny', message:'This task tool call was cancelled.' } satisfies PermissionResult
    }
    if (toolName === 'AskUserQuestion') {
      // Native answers are supplied through updatedInput, keyed by the exact
      // question text. This is a question callback, never an execution grant.
      const denied = { behavior: 'deny', message: 'The task question was declined, invalid, or is no longer active.' } satisfies PermissionResult
      if (!requestUserInput) return denied
      try {
        if (typeof options.toolUseID !== 'string' || !options.toolUseID || !Array.isArray(input.questions)) return denied
        const texts = new Set<string>()
        const request = validateUserInputRequest({ questions: input.questions.map((value: unknown, index: number) => {
          if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid_question')
          const q = value as Record<string, unknown>
          if (typeof q.question !== 'string' || texts.has(q.question) || typeof q.multiSelect !== 'boolean' || !Array.isArray(q.options) || q.options.length < 2 || q.options.length > 4) throw new Error('invalid_question')
          texts.add(q.question)
          return {
            id: `${options.toolUseID}:${index}`, header: q.header, question: q.question, multiSelect: q.multiSelect, allowOther: true,
            options: q.options.map((value: unknown) => {
              if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid_question')
              const option = value as Record<string, unknown>
              if (option.preview !== undefined && typeof option.preview !== 'string') throw new Error('invalid_question')
              return { label: option.label, description: option.preview && typeof option.description === 'string' ? `${option.description}\n${option.preview}` : option.description }
            }),
          }
        }) })
        const response = await requestUserInput(request, options.signal)
        if (response === null || options.signal.aborted) return denied
        const answers = validateUserInputAnswers(request, response)
        return { behavior: 'allow', updatedInput: { ...input, answers: Object.fromEntries(request.questions.map(question => [question.question, answers[question.id]!.join(', ')])) } } satisfies PermissionResult
      } catch { return denied }
    }
    const reasonParts = [options.title, options.description, options.decisionReason].filter((part): part is string => part !== undefined)
    const reason = claudePermissionNote(options)
    // The desktop keeps its legacy primary reason. WeChat must withhold
    // approval if that projection dropped any other supplied reason bytes.
    const incompleteReason = reasonParts.some(part => part !== reason)
    if (toolName.startsWith('mcp__')) {
      const denied = { behavior:'deny',message:'The task tool was not admitted, or approval was denied or expired.' } satisfies PermissionResult
      const servers = admittedMcpServers.filter(name => !isCompanionMcp(name) && toolName.startsWith(`mcp__${name}__`) && toolName.length > name.length + 7)
      const auth = authorize(WORKBENCH_SUBJECT, { name: toolName, kind: WORKBENCH_MCP_KIND, mcp: servers.length ? 'admitted' : 'not_admitted' })
      if (auth.verdict === 'deny') return denied
      // 问:没有问的通道 / 名字太长装不下 ⇒ 拒(通道上的事,不是策略)。
      if (!requestPermission || toolName.length > WORKBENCH_PERMISSION_TOOL_MAX) return denied
      const description = claudeMcpPermissionDescription(toolName, input)
      if (description === null) return denied
      try {
        let feedback: string | undefined
        const note = reason
        const reviewDescription = note && note.length + description.length + 1 <= WORKBENCH_PERMISSION_DESCRIPTION_MAX
          ? `${note}\n${description}` : undefined
        const { input: previewInput, incomplete: redacted } = toolApprovalInput(input)
        const display = toolPermissionDisplay(toolName, previewInput, reviewDescription ? note : undefined)
        const server = servers.length === 1 ? servers[0] : undefined
        const mcp = server ? { server, tool: toolName.slice(`mcp__${server}__`.length) } : undefined
        const wechatReview = !display || !mcp || incompleteReason || (note && !reviewDescription) || redacted
          ? { incomplete: true as const } : toolArgumentEvidence(input)
        const allowed = await requestPermission({tool:toolName,description,...(display ? { display } : {}), ...(mcp ? { mcp } : {}),
          ...(Object.keys(wechatReview).length ? { wechatReview } : {}),
          ...(display && reviewDescription ? { reviewDescription } : {}),onDenied:reason=>{feedback=permissionDenialMessage(description,reason)}}, options.signal)
        return allowed && !options.signal.aborted ? {behavior:'allow'} : feedback ? {behavior:'deny',message:feedback} : denied
      } catch { return denied }
    }
    const kind = classifyToolUse(toolName, input)
    if (options.signal.aborted) {
      return { behavior:'deny', message:'This task tool call was cancelled.' } satisfies PermissionResult
    }
    const decision = authorize(WORKBENCH_SUBJECT, { name: toolName, kind, askUser: lookup('solo','claude','strict').askUser }).verdict
    if (decision === 'allow') return { behavior: 'allow' } satisfies PermissionResult
    if (decision === 'deny') {
      return { behavior: 'deny', message: `Tool '${toolName}' (${kind}) is unavailable in this task.` } satisfies PermissionResult
    }
    if (!requestPermission || options.signal.aborted) {
      return { behavior: 'deny', message: 'This task permission request is no longer active.' } satisfies PermissionResult
    }
    const description = claudeTaskPermissionDescription(toolName, input, options)
    if (toolName.length > WORKBENCH_PERMISSION_TOOL_MAX || description === null || description.length > WORKBENCH_PERMISSION_DESCRIPTION_MAX) {
      return { behavior:'deny', message:'The complete permission detail is too large to review safely.' } satisfies PermissionResult
    }
    let allowed = false
    let feedback: string | undefined
    try {
      // 放行规则(2026-10-19)要原文:命令、文件路径(拿不到就不给)。
      const facts = toolInputFacts(input, true)
      const note = claudePermissionNote(options)
      const hasCommandExtras = typeof input.command === 'string' && Object.keys(input).some(key => key !== 'command')
      const fullDisplay = hasCommandExtras ? toolPermissionDisplay(toolName, input, note) : undefined
      const display = fullDisplay ?? toolPermissionDisplay(toolName, typeof input.command === 'string' ? input.command : input, note)
      const cwd = display?.body.kind === 'command' ? permissionCwd(input.cwd) : undefined
      const evidence = toolArgumentEvidence(input)
      const incomplete = incompleteReason || !display || (hasCommandExtras && !fullDisplay)
      allowed = await requestPermission({
        tool: toolName.slice(0, WORKBENCH_PERMISSION_TOOL_MAX),
        description,
        ...(display ? { display } : {}),
        ...(incomplete || Object.keys(evidence).length ? { wechatReview: {
          ...evidence,
          ...(typeof input.cwd === 'string' && !cwd ? { cwd: input.cwd } : {}),
          ...(incomplete ? { incomplete: true as const } : {}),
        } } : {}),
        ...(cwd ? { displayCwd: cwd, reviewDescription: `${description}\nWorking directory: ${cwd}` } : {}),
        onDenied: reason => { feedback = permissionDenialMessage(`${toolName}\n${description}`, reason) },
        ...(facts.command ? { command: facts.command } : {}),
        ...(facts.paths.length ? { paths: facts.paths } : {}),
      }, options.signal)
    } catch {
      allowed = false
    }
    return allowed && !options.signal.aborted
      ? { behavior: 'allow' } satisfies PermissionResult
      : { behavior: 'deny', message: feedback ?? 'The task permission request was denied or expired.' } satisfies PermissionResult
  }
}

const CLAUDE_CHEAP_MODEL_DEFAULT = 'claude-haiku-4-5'

// Local mirror of the SDK message variants this provider actually reads.
// The SDK's full union (`SDKMessage`) covers many more variants but our
// streaming loop only branches on these variants. Defining a narrow local
// type means every reach into the message shape goes through one cast
// (`narrow` below) — when the SDK changes shape, that's the only place
// to update.
type AssistantBlock = { type?: string; text?: string; name?: string; id?: string }
type AssistantContent = string | Array<AssistantBlock>
// `error`: the SDK's own label for a synthetic "this API call failed" assistant
// message (SDKAssistantMessageError). See ./claude-api-error-code.
type AssistantMsg = { type: 'assistant'; uuid?: string; parent_tool_use_id?: string | null; error?: string; api_error_params?: {cut?:string}; message?: { id?: string; model?: string; stop_reason?:string|null; content?: AssistantContent; usage?: {input_tokens?:number;output_tokens?:number;cache_read_input_tokens?:number;cache_creation_input_tokens?:number} } }
// SDKUserMessage.message is the Anthropic MessageParam. Its tool_result
// blocks correlate to tool_use.id through tool_use_id; result content can
// contain private file or command output and is deliberately not read here.
type UserMsg = { type: 'user'; parent_tool_use_id?: string | null; message?: { content?: string | Array<{ type?: string; tool_use_id?: string; is_error?: boolean }> } }
type ResultMsg = {
  usage?: unknown
  stop_reason?: string|null
  modelUsage?: Record<string,{contextWindow:number}>
  type: 'result'
  subtype?: string
  session_id?: string
  num_turns?: number
  duration_ms?: number
  errors?: string[]
  result?: unknown
  is_error?: boolean
  /** HTTP status of the failed API call; null = no HTTP response (refused / reset / timeout). */
  api_error_status?: number | null
}
type SystemMsg = { type: 'system'; subtype?: string; session_id?: string; model?: string; claude_code_version?: unknown }
type NarrowedMsg = AssistantMsg | UserMsg | ResultMsg | SystemMsg

// Returns null for SDK message types we don't branch on (rate_limit_event,
// stream_event, partial_assistant, etc.). The caller's for-await loop
// simply skips these.
function narrow(msg: SDKMessage): NarrowedMsg | null {
  const t = (msg as { type?: string }).type
  if (t === 'assistant' || t === 'user' || t === 'result' || t === 'system') {
    return msg as unknown as NarrowedMsg
  }
  return null
}

function extractText(content: AssistantContent | undefined): string {
  if (!content) return ''
  if (typeof content === 'string') return content
  return content.map(b => (b?.type === 'text' ? b.text ?? '' : '')).join('')
}

// The claude binary prints these literal phrases as assistant text when it
// has no usable credentials (verified by inspecting the binary's string
// table). Two distinct markers because the SDK can split a single message
// across multiple `assistant` events — matching only "/login" would leak
// the first chunk ("Not logged in") to the user before the second arrives.
// Without interception the phrase leaks to the user as if it were the AI's
// reply. We tag it with a structured error code so the coordinator can
// suppress the fallback path and respond with a controlled notification
// instead. Detection goes through auth-fail.ts's dedicated claude-sentinel
// profile (spec §1b) — NOT the broader assistant-text set. That widening
// was tried and reverted post-dogfood: assistant-text's wider phrases
// (e.g. "401 unauthorized", "auth...expired") deterministically
// false-positive on legitimate assistant text that merely quotes or
// discusses an auth error (e.g. relaying a curl 401 to the user), which
// falsely releases the session and sends a "login expired" notice — for
// zero true-positive gain, since the claude binary itself only ever
// emits these two sentinel phrases.

// claudeApiErrorCode 搬到 ./claude-api-error-code(工作台运行时也要用,放这里会成环);这里再导出。
export { claudeApiErrorCode }

/**
 * Fire-and-forget invoker that survives both sync throws and async
 * rejections from SDK lifecycle methods (`interrupt`, `close`). When the
 * underlying claude subprocess has already exited (crash, OOM, abnormal
 * end), the SDK's ProcessTransport rejects with "ProcessTransport is
 * not ready for writing" — unhandled, Bun terminates the daemon.
 * Crashed sessions caught the daemon down in 2026-05-28 PDT incident
 * (sweepIdle → release → close → interrupt path).
 */
function swallowSdkLifecycleError(fn: (() => unknown) | undefined): void {
  if (!fn) return
  try {
    const r = fn()
    if (r && typeof (r as Promise<unknown>).then === 'function') {
      ;(r as Promise<unknown>).catch(() => {})
    }
  } catch {
    /* SDK transport already torn down — nothing to do */
  }
}

/** Claude Code 子进程会连的端点:给了 env 就看它(那就是子进程的整份环境),否则看 daemon 自己的 process.env。null = 官方。 */
export function claudeBaseUrl(env?: Record<string, string | undefined>): string | null {
  return (env ?? process.env).ANTHROPIC_BASE_URL || null
}

export function createClaudeAgentProvider(opts: ClaudeAgentProviderOptions): AgentProvider {
  const windows=new Map<string,number>()
  const normalized=(model:string)=>model.replace(/\[[^\]]+\]$/,'').toLowerCase()
  const family=(model:string)=>/^(?:claude-)?(opus|sonnet|haiku)(?:-|$)/.exec(normalized(model))?.[1]
  const windowKey=(base:string|null,model:string)=>JSON.stringify([base,normalized(model)])
  const remember=(base:string|null,model:string,capacity:number)=>{
    // Suffix normalization must never promote an ordinary session into the 1M variant.
    const safe=/\[1m\]$/i.test(model)?Math.min(capacity,200000):capacity,key=windowKey(base,model)
    windows.set(key,Math.min(windows.get(key)??safe,safe))
  }
  // One-shot eval with no tools, no MCP, no session continuation — shared by
  // cheapEval (haiku-class) and strongEval (the verdict's main model). Both
  // use the chosen model, with the native default available to strongEval.
  const runQuery: typeof query = input => (opts.queryImpl ?? query)({ ...input, options: {
    ...input.options, env: sessionSubprocessEnv(input.options?.env),
  } })
  const oneShot = async (prompt: string, model: string | undefined, signal?: AbortSignal): Promise<string> => {
    signal?.throwIfAborted()
    const controller = signal ? new AbortController() : undefined
    const abort = () => controller?.abort(signal?.reason)
    signal?.addEventListener('abort', abort, { once: true })
    try {
      return await collectOneShot(prompt, model, controller)
    } finally {
      signal?.removeEventListener('abort', abort)
    }
  }
  const collectOneShot = async (prompt: string, model: string | undefined, abortController?: AbortController): Promise<string> => {
    const q = runQuery({
      prompt,
      options: {
        ...(model ? { model } : {}),
        maxTurns: 1,
        ...(abortController ? { abortController } : {}),
        // Background evaluators must not inherit interactive Claude Code
        // hooks, plugins, skills, MCP servers, or project instructions. Those
        // can alter a strict JSON reply (and add a large cached-token bill).
        settingSources: [],
        tools: [],
        persistSession: false,
        ...(opts.claudeBin ? { pathToClaudeCodeExecutable: opts.claudeBin } : {}),
      } as Options,
    })
    let text = ''
    let resultText = ''
    // SDK 对一次 API 失败的结构化标注(与会话路径同一套,见 claudeApiErrorCode)。以前这里
    // 什么都不看:SDK 抛 `Claude Code returned an error result: …` 时结构全丢(§4.1 末),
    // 不抛时(标注了但 result 正常)错误原文还会被当成评估答案返回。
    let apiError: { sdkError: string; text: string } | null = null
    let apiErrorStatus: number | null | undefined
    let resultFailure: ReturnType<typeof claudeResultFailure> = null
    const coded = (message: string): Error => {
      const sentinelText = apiError?.text ?? resultFailure?.message ?? message
      const code = isAuthFail('claude-sentinel', sentinelText) ? 'auth_failed'
        : resultFailure && !apiError ? codeForHttpStatus(apiErrorStatus, sentinelText) ?? resultFailure.code
        : isContextOverflow(sentinelText) ? 'context_overflow'
        : apiError ? claudeApiErrorCode(apiError.sdkError, apiErrorStatus) ?? 'provider_error'
        : undefined
      const error = errorWithProviderCode(message, code)
      return apiErrorStatus === undefined ? error : Object.assign(error, { status: apiErrorStatus })
    }
    try {
      for await (const raw of q as AsyncGenerator<SDKMessage>) {
        const msg = narrow(raw)
        if (msg?.type === 'assistant') {
          if (claudeApiErrorCode(msg.error) !== null) { apiError = { sdkError: msg.error!, text: extractText(msg.message?.content) }; continue }
          text += extractText(msg.message?.content)
        } else if (msg?.type === 'result') {
          apiErrorStatus = msg.api_error_status
          if (msg.is_error === true) {
            resultFailure ??= claudeResultFailure(msg) ?? {
              code: 'provider_error',
              message: msg.errors?.join('\n') || (typeof msg.result === 'string' && msg.result.trim()) || 'claude result is_error',
            }
            continue
          }
          // Recent Claude CLI/SDK combinations can emit the final answer only
          // on the result event for one-shot, maxTurns=1 calls. Prefer streamed
          // assistant text when present, but retain this provider-level fallback
          // so every CheapEval consumer receives the promised string.
          if (typeof msg.result === 'string') resultText = msg.result
        }
      }
    } catch (err) {
      throw coded(err instanceof Error ? err.message : String(err))
    }
    if (apiError) throw coded(apiError.text.trim() || `claude api error: ${apiError.sdkError}`)
    if (resultFailure) throw coded(resultFailure.message)
    return text.trim().length > 0 ? text : resultText
  }
  return {
    async modelCatalog(project) {
      const deadline=Date.now()+15_000
      const chatId = 'workbench:catalog'
      const options = await opts.sdkOptionsForProject(project.alias, project.path, TIER_PROFILES.trusted, chatId, undefined, undefined, {
        chatId, tierProfile: TIER_PROFILES.trusted, permissionMode: 'strict', conversationMcp: false,
      })
      try { return await discoverClaudeModels(options,Math.max(0,deadline-Date.now())) }
      finally { options.abortController?.abort() }
    },
    supportsEphemeralSessions:true,
    fallbackContextWindowTokens:200000,
    contextWindowTokens:model=>windows.get(windowKey(claudeBaseUrl(),model)),
    supportsIsolatedEvaluation: true,
    isolatedEvaluationBudgetMode:()=>usesCheckupProxy(sessionSubprocessEnv())?'request':'question',
    // One-shot haiku-class eval. Used by chatroom convergence check +
    // companion introspect via ProviderRegistry.getCheapEval(). Env override
    // lets users pin to a newer haiku without a code change.
    cheapEval: (prompt, options) =>
      oneShot(prompt, process.env['WECHAT_CLAUDE_CHEAP_MODEL'] || CLAUDE_CHEAP_MODEL_DEFAULT, options?.signal),
    // 守护(评审 #193 P1-1):一次性评估每次都起新子进程,继承此刻的 process.env;会话的目标在
    // spawn 里捕获(见下面 spawnTarget),这里的 'session' 只是还没起来时的预测。
    callTarget(kind, ctx) {
      if (kind === 'cheapEval') return { provider: 'claude', model: process.env['WECHAT_CLAUDE_CHEAP_MODEL'] || CLAUDE_CHEAP_MODEL_DEFAULT, baseUrl: claudeBaseUrl() }
      if (kind === 'strongEval') return opts.strongModel ? { provider: 'claude', model: opts.strongModel() ?? null, baseUrl: claudeBaseUrl() } : null
      return { provider: 'claude', model: ctx?.execution?.model ?? ctx?.model ?? null, baseUrl: claudeBaseUrl() }
    },
    // One-shot on the STRONG/main model — only offered when bootstrap wires a
    // strongModel resolver. Powers the /chat verdict (deps.verdictEval).
    ...(opts.strongModel ? { strongEval: (prompt: string) => oneShot(prompt, opts.strongModel!()) } : {}),
    async spawn(
      project: AgentProject,
      spawnOpts: SpawnContext,
    ): Promise<AgentSession> {
      const sdkQueue = new AsyncQueue<SDKUserMessage>()
      // chatId is threaded into sdkOptionsForProject so the builder can
      // produce a canUseTool whose tier/mode closures are bound to THIS
      // session — see bootstrap/index.ts:buildCanUseTool().
      // A checkup never opens the production tool bridge or instruction builder.
      // Match oneShot's isolation, with only the run-owned fake MCP server admitted.
      const evaluation = spawnOpts.evaluation
      const evaluationModel = evaluation ? spawnOpts.model ?? opts.strongModel?.() : undefined
      const options: Options = evaluation ? {
        cwd: project.path,
        ...(evaluationModel ? { model: evaluationModel } : {}),
        settingSources: [], tools: [], persistSession: false,
        hooks: {}, plugins: [], settings: { disableAllHooks: true, disableSkillShellExecution: true, autoMemoryEnabled: false },
        includePartialMessages: true,
        strictMcpConfig: true,
        mcpServers: { wechat: { type: 'http', url: evaluation.mcpServer.url } },
        allowedTools: evaluation.tools.tools.map(tool => `mcp__wechat__${tool.name}`),
        permissionMode: 'default',
        systemPrompt: spawnOpts.appendInstructions ?? '',
        maxTurns: evaluation.maxSteps,
        // The SDK exposes its output cap through the documented subprocess env.
        // Internal retries are disabled: an isolated sample must stay bounded even
        // if the owner's interactive CLI normally enables an indefinite watchdog.
        env: { ...sessionSubprocessEnv(), CLAUDE_CODE_DISABLE_AUTO_MEMORY:'1', CLAUDE_CODE_DISABLE_CLAUDE_MDS:'1', CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST:'1', DISABLE_COMPACT:'1', DISABLE_AUTO_COMPACT:'1', CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(evaluation.maxOutputTokens), CLAUDE_CODE_MAX_RETRIES: '0', CLAUDE_CODE_RETRY_WATCHDOG: '0' },
        canUseTool: async (name, input) => evaluation.tools.tools.some(tool => name === `mcp__wechat__${tool.name}`)
          ? { behavior: 'allow', updatedInput: input }
          : { behavior: 'deny', message: 'Only the current conversation tools are available.' },
        ...(opts.claudeBin ? { pathToClaudeCodeExecutable: opts.claudeBin } : {}),
      } : {...await opts.sdkOptionsForProject(project.alias, project.path, spawnOpts.tierProfile, spawnOpts.chatId, spawnOpts.mcpEnv, spawnOpts.appendInstructions, spawnOpts)}
      try {
        if (spawnOpts.model) options.model = spawnOpts.model
        const execution = spawnOpts.execution ? {...spawnOpts.execution} : undefined
        if (execution) {
          if (execution.model) options.model=execution.model
          else if (execution.defaults === 'native' || spawnOpts.resumeSessionId) delete options.model
          if (execution.reasoningEffort) {
            // Validated below against this native model's advertised effort levels.
            options.effort=execution.reasoningEffort as Options['effort']
          } else if (execution.defaults === 'native' || spawnOpts.resumeSessionId) {
            delete options.effort; delete options.thinking; delete options.maxThinkingTokens
          }
          if (execution.model || execution.reasoningEffort) {
            const catalog=await discoverClaudeModels(options)
            executionModel(catalog,execution,options.model)
          }
        }
        if (spawnOpts.resumeSessionId) {
          ;(options as Options & { resume?: string }).resume = spawnOpts.resumeSessionId
        }
      } catch (error) { options.abortController?.abort(); throw error }

      // Wire an AbortController so close() can tell the SDK to stop and tear
      // down the underlying claude subprocess. Per sdk.d.ts: "When aborted,
      // the query will stop and clean up resources." Without it, teardown
      // relied solely on best-effort interrupt()/close() which no-op against
      // an already-dead/wedged ProcessTransport — leaving the child running
      // (the TN-zombie source). The per-turn watchdog's release→close path
      // now actually reaps the subprocess through this.
      if(spawnOpts.ephemeral)options.persistSession=false
      if(spawnOpts.oneoff)options.settings={...(typeof options.settings==='object'?options.settings:{}),autoMemoryEnabled:false}
      const approvalLifecycle = options.canUseTool as Partial<ChatApprovalLifecycle> | undefined
      const aborter = options.abortController ?? new AbortController()
      options.abortController = aborter
      // 守护(评审 #193 P1-1):子进程在这一刻拿到的端点 + 模型就是这条会话以后每一轮连的地方。
      // options.env 给了就是子进程的整份环境(工作台);没给 SDK 继承 process.env。
      const spawnTarget = { provider: 'claude', model: typeof options.model === 'string' ? options.model : null, baseUrl: claudeBaseUrl(options.env) }
      let activeEventQueue: AsyncQueue<AgentEvent> | null = null
      let usageLimited=false
      let evaluationProxy:Awaited<ReturnType<typeof makeCheckupProxy>>|undefined
      const proxyEnabled=!!evaluation?.budget&&usesCheckupProxy(options.env!)
      // Reserve every possible step before opening the native SDK session.
      // SDK usage settles the soft gate; no HTTP interception is involved.
      const questionReservation=evaluation?.budget&&!proxyEnabled
        ?evaluation.budget.reserve(evaluation.maxOutputTokens,evaluation.maxSteps,true):undefined
      const assistantUsage=new Map<string,number|undefined>()
      let unidentifiedUsage=false
      const validCount=(n:unknown):n is number=>typeof n==='number'&&Number.isSafeInteger(n)&&n>=0
      const settleQuestion=(result?:ResultMsg)=>{
        const reported=claudeResultUsage(result?.usage)?.output
        const complete=!!result&&assistantUsage.size>0&&!unidentifiedUsage
          &&(!validCount(result.num_turns)||result.num_turns<=assistantUsage.size)
          &&[...assistantUsage.values()].every(validCount)
        const outputTokens=reported??(complete?[...assistantUsage.values()].reduce<number>((sum,n)=>sum+n!,0):undefined)
        // num_turns is SDK steps, not an assertion about HTTP recovery calls.
        const requests=outputTokens===undefined?undefined:Math.max(validCount(result?.num_turns)?result.num_turns:0,assistantUsage.size)||undefined
        questionReservation?.settle({outputTokens,requests})
      }
      if(proxyEnabled&&evaluation?.budget){
        const env=options.env!
        evaluationProxy=await makeCheckupProxy({upstream:spawnTarget.baseUrl!,budget:evaluation.budget,maxOutputTokens:evaluation.maxOutputTokens,signal:aborter.signal,fetch:opts.checkupFetch,onLimit(){
          usageLimited=true
          activeEventQueue?.push({kind:'error',code:'checkup_usage_limit',message:'checkup_usage_limit'})
          activeEventQueue?.end();activeEventQueue=null
          aborter.abort()
        }})
        options.settings={...options.settings as object,env:{ANTHROPIC_UNIX_SOCKET:''}}
        env.ANTHROPIC_UNIX_SOCKET=''
        env.ANTHROPIC_BASE_URL=evaluationProxy.url
        env.NO_PROXY=[env.NO_PROXY,'127.0.0.1','localhost'].filter(Boolean).join(',');env.no_proxy=env.NO_PROXY
      }

      // 同一个 SDK、同一份 options(上面的执行选择 / 续接 / abort / 端点都已经定了),分两种会话:
      // 一起做 = 一整段一个事件流 + 自己拥有进程组(claude-workbench-runtime.ts);对话 = 下面一轮一个事件流。
      // 一起做的时间线(itemId / activity)只有那一边有 —— 对话侧原来那份按 workbenchTimeline 开的抄本已删(B1b)。
      if (spawnOpts.workbenchLifecycle) {
        try {
          const workbenchSession = createClaudeWorkbenchSession(options, spawnOpts)
          workbenchSession.callTarget = () => spawnTarget
          return workbenchSession
        } catch (error) { aborter.abort(); throw error }
      }

      const launchVersion = !evaluation && opts.confirmationVersion?.(options.pathToClaudeCodeExecutable)
      let reportedVersion: string | undefined
      let q: ReturnType<typeof query>
      try { q = runQuery({ prompt: sdkQueue.iterable(), options }) }
      catch (error) { settleQuestion();aborter.abort();await evaluationProxy?.close();throw error }
      if(evaluationProxy){
        let timer:ReturnType<typeof setTimeout>|undefined
        try{
          // SDK 0.2.116 implements this control query; its public Query type
          // omits it. Unknown settings/SDK shapes fail closed before a prompt.
          const control=q as unknown as {getSettings?:()=>Promise<unknown>}
          if(!control.getSettings||!checkupTransportSafe(await Promise.race([control.getSettings(),new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(Error('Native settings could not be verified.')),10_000)})])))throw Error('Native settings could not be verified.')
        }catch{
          sdkQueue.end();aborter.abort()
          const lifecycle=q as unknown as {close?:()=>unknown}
          swallowSdkLifecycleError(lifecycle.close?.bind(lifecycle))
          await evaluationProxy.close()
          throw Object.assign(Error('This Claude transport cannot enforce the checkup allowance.'),{code:'isolated_evaluation_unavailable'})
        }finally{clearTimeout(timer)}
      }
      const baseTransportEnv = options.env ?? sessionSubprocessEnv()
      let confirmedTransport: Pick<CallTarget, 'baseUrl'> | null = null
      let readingTransport = false
      const readTransport = async () => {
        const control = q as unknown as { getSettings?: () => Promise<unknown> }
        try {
          const value = await control.getSettings?.()
          if (value && typeof value === 'object' && 'effective' in value) {
            const settings = value as { effective?: { env?: Record<string, unknown> }; errors?: unknown }
            if (!settings.effective || typeof settings.effective !== 'object' || Array.isArray(settings.effective) ||
                (settings.errors !== undefined && (!Array.isArray(settings.errors) || settings.errors.length))) return
            const effectiveEnv = settings.effective.env
            if (effectiveEnv !== undefined && (!effectiveEnv || typeof effectiveEnv !== 'object' || Array.isArray(effectiveEnv))) return
            const env = (key: string) => effectiveEnv?.[key] ?? baseTransportEnv[key]
            if (env('ANTHROPIC_UNIX_SOCKET') || [
              'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY',
              'CLAUDE_CODE_USE_ANTHROPIC_AWS', 'CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD', 'CLAUDE_CODE_USE_MANTLE',
            ].some(key => /^(1|true|yes|on)$/i.test(String(env(key) ?? '')))) return
            const baseUrl = env('ANTHROPIC_BASE_URL')
            if (typeof baseUrl === 'string' || baseUrl === undefined) confirmedTransport = { baseUrl: baseUrl || null }
          }
        } catch { /* Without native metadata there is no durable endpoint confirmation. */ }
        finally { readingTransport = false }
      }
      let lastInputTokens:number|undefined, firstInputTokens:number|undefined, contextModel:string|undefined,firstRequestSeen=false,lastRequestId:string|undefined,firstRequestId:string|undefined
      let observedSessionId=spawnOpts.resumeSessionId
      let turnModel: string | undefined

      let closed = false
      let transportEnded = false
      let droppedAssistantChunks = 0
      // A synthetic API-error assistant message (SDK `error` label) is held
      // until the turn's `result` arrives, because the HTTP status that
      // separates `network` from `server_error` only rides on the result.
      let pendingApiError: { sdkError: string; text: string } | null = null
      // 这一轮已经发过带码的 error(没登录哨兵):result 不再补第二个 error,也不带 finalText。
      let turnErrored = false
      let evaluationHasPartialText = false
      let evaluationHasVisibleText = false
      // Claude 的 429 同时用于短期限流和额度耗尽，发出对话错误前按明确的额度文字区分。
      const chatErrorCode = (code: string, message: string): string =>
        !evaluation && code === 'rate_limited' && classifyProviderError(message) === 'quota' ? 'quota' : code
      const flushApiError = (aq: AsyncQueue<AgentEvent>, apiErrorStatus?: number | null): void => {
        if (!pendingApiError) return
        const { sdkError, text } = pendingApiError
        pendingApiError = null
        const { code: apiCode, message } = claudeApiFailure(sdkError, text, apiErrorStatus)
        const code = chatErrorCode(apiCode, message)
        log('CLAUDE_API_ERROR', `alias=${project.alias} sdk_error=${sdkError} status=${apiErrorStatus ?? 'none'} code=${code}`)
        aq.push({ kind: 'error', code, message, ...(apiErrorStatus == null ? {} : { httpStatusCode: apiErrorStatus }) })
      }
      let drainResolve: (() => void) | undefined
      const drainPromise = new Promise<void>(resolve => { drainResolve = resolve })

      // Background SDK message consumer — runs for the lifetime of the
      // session, translating SDK messages to AgentEvents on the in-flight
      // dispatch's queue. When no dispatch is in flight, drops with a warn.
      ;(async () => {
        try {
          for await (const raw of q as AsyncGenerator<SDKMessage>) {
            if (evaluation && activeEventQueue) {
              const partial = raw as unknown as { type?: string; event?: { type?: string; delta?: { type?: string; text?: string } } }
              if (partial.type === 'stream_event' && partial.event?.type === 'content_block_delta' && partial.event.delta?.type === 'text_delta' && partial.event.delta.text) {
                evaluationHasPartialText = true
                evaluationHasVisibleText ||= !!partial.event.delta.text.trim()
                ;(activeEventQueue as AsyncQueue<AgentEvent>).push({ kind: 'text', text: partial.event.delta.text })
                continue
              }
            }
            const msg = narrow(raw)
            if (!msg) continue
            if (msg.type === 'system' && msg.subtype === 'init' && typeof msg.claude_code_version === 'string') {
              reportedVersion ??= parseVersion(CLI_SPECS.claude, msg.claude_code_version) ?? undefined
            }

            if (!activeEventQueue) {
              // No in-flight dispatch — preserves [STREAM_DROP] behavior.
              // Trailing chunks after a result, or assistant text from an SDK
              // quirk, get logged but not attributed to a future turn.
              if (msg.type === 'assistant') {
                const text = extractText(msg.message?.content)
                if (text) {
                  droppedAssistantChunks++
                  log('STREAM_DROP', `alias=${project.alias} count=${droppedAssistantChunks} len=${text.length}`)
                }
              }
              continue
            }

            // Use a type-cast reference to work around TS6's exhaustive-narrowing
            // of the discriminated-union if/else chain, which otherwise infers
            // 'never' for activeEventQueue within individual branches.
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const aq = activeEventQueue as AsyncQueue<AgentEvent>

            if (msg.type === 'system' && msg.subtype === 'init') {
              if (nativeModelId(msg.session_id)) observedSessionId=msg.session_id
              if (nativeModelId(msg.model)&&msg.model!=='<synthetic>') turnModel=contextModel=msg.model
              if (nativeModelId(msg.model) && msg.model !== '<synthetic>') spawnOpts.reportExecution?.({model:msg.model,...(observedSessionId ? {sessionId:observedSessionId} : {}),source:'native_message'})
              // Routed via log() (info-level) so the line lands in
              // channel.log + dashboard, not just stderr.
              log('SESSION_INIT', `alias=${project.alias} session_id=${msg.session_id ?? ''}`)
              aq.push({ kind: 'init', sessionId: msg.session_id ?? '' })
            } else if (msg.type === 'assistant') {
              if(questionReservation&&!msg.parent_tool_use_id&&msg.message?.model!=='<synthetic>'){
                const id=msg.message?.id??msg.uuid,value=msg.message?.usage?.output_tokens
                if(!id)unidentifiedUsage=true
                else if(validCount(value))assistantUsage.set(id,Math.max(assistantUsage.get(id)??0,value))
                else if(!assistantUsage.has(id))assistantUsage.set(id,undefined)
              }
              if (!msg.parent_tool_use_id && (!msg.error||msg.error==='max_output_tokens') && msg.message?.model!=='<synthetic>') {
                const u=msg.message?.usage,id=msg.message?.id??msg.uuid
                const same=!!id&&id===lastRequestId
                if(!same||u){
                  lastInputTokens=typeof u?.input_tokens==='number'?u.input_tokens+(u.cache_read_input_tokens??0)+(u.cache_creation_input_tokens??0):undefined
                }
                if(!firstRequestSeen){firstRequestSeen=true;firstRequestId=id;firstInputTokens=lastInputTokens}else if(id&&id===firstRequestId)firstInputTokens??=lastInputTokens
                lastRequestId=id
                if(nativeModelId(msg.message?.model))turnModel=contextModel=msg.message.model
              }
              if (!msg.parent_tool_use_id && !msg.error && msg.message?.model!=='<synthetic>' && nativeModelId(msg.message?.model)) spawnOpts.reportExecution?.({model:msg.message.model,...(observedSessionId ? {sessionId:observedSessionId} : {}),source:'native_message'})
              const content = msg.message?.content
              if(evaluation && !evaluationHasVisibleText && (msg.error==='max_output_tokens' && msg.api_error_params?.cut==='output_limit' || msg.message?.stop_reason==='max_tokens' && !extractText(content).trim() && !(Array.isArray(content)&&content.some(block=>block.type==='tool_use')))){
                turnErrored=true
                aq.push({kind:'error',code:'checkup_output_exhausted',message:'Output allowance exhausted without a visible answer.'})
                continue
              }
              // 对话路径。回复交付第 5 步(2026-10-03):事件**按块的顺序**发 —— 以前同一条消息里先发所有
              // tool_call、再发拼起来的文字,「我查一下」+ tool_use 的那条消息就把开场算进了工具**之后**的段,
              // 和下一条消息的结论粘成「最后的话」,旁白跟着交付(spec §4.2 Claude 行 ①)。现在相邻的文字块
              // 攒成一条 text,遇到 tool_use 先冲出去再发 tool_call。
              const text = extractText(content)
              // 子 agent(Task)的消息带 parent_tool_use_id:那是子 agent 自己的过程,**不是**对主人说的话,
              // 不进任何一段(spec §5.6「子 agent / 后台任务的文字不混进最后的话」)。它的工具调用照常发(桌宠信号、
              // [TURN] tools=),Task 本身那次 tool_use 已经是父消息里的分段边界。
              const subagent = typeof msg.parent_tool_use_id === 'string' && msg.parent_tool_use_id !== ''
              // 失败的两种(和一起做同一个判法,claude-sdk-messages.ts):SDK 标了 error 的 API 失败,留到 result 拿
              // HTTP 状态再带码收;「没登录」哨兵(binary 把它当助理文字吐出来,可能跨块,整条消息先判)⇒ 只发一个带码的
              // error、不发任何文字 —— coordinator 发受控通知,原文绝不外发。
              const failure = claudeAssistantFailure(msg.error, text, subagent)
              if (failure?.kind === 'api_error') { pendingApiError = { sdkError: failure.sdkError, text }; continue }
              if (failure?.kind === 'auth_failed') {
                turnErrored = true
                aq.push({ kind: 'error', code: 'auth_failed', message: `claude reports not logged in: ${text.slice(0, 160)}` })
                continue
              }
              if(evaluation && !subagent && !msg.error && msg.message?.model!=='<synthetic>')evaluationHasVisibleText ||= !!text.trim()
              if (subagent && text.trim()) log('CLAUDE_SUBAGENT_TEXT', `alias=${project.alias} len=${text.length} (not part of the reply)`)
              const blocks: AssistantBlock[] = typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : []
              let pending = ''
              const flushText = (): void => {
                if (pending && !subagent) aq.push({ kind: 'text', text: pending })
                pending = ''
              }
              for (const block of blocks) {
                if (block?.type === 'text' && !(evaluation && evaluationHasPartialText)) pending += block.text ?? ''
                else if (block?.type === 'tool_use') { flushText(); aq.push(parseToolUseToEvent(block)) }
              }
              flushText()
            } else if (msg.type === 'result') {
              settleQuestion(msg)
              firstRequestSeen=true
              if(evaluation && !turnErrored && !evaluationHasVisibleText && msg.stop_reason==='max_tokens'){
                pendingApiError=null
                turnErrored=true
                aq.push({kind:'error',code:'checkup_output_exhausted',message:'Output allowance exhausted without a visible answer.'})
              }
              const apiErrored = pendingApiError !== null
              flushApiError(aq, msg.api_error_status)
              const failed = !!msg.subtype && msg.subtype !== 'success'
              if (failed) {
                log('SESSION_RESULT', `alias=${project.alias} subtype=${msg.subtype}`)
                if (!apiErrored && !turnErrored) {
                  const message = msg.errors?.join('\n') || `subtype=${msg.subtype}`
                  const code = isContextOverflow(msg.errors) ? 'context_overflow'
                    : evaluation && msg.subtype === 'error_max_turns' ? (usageLimited ? 'checkup_usage_limit' : 'checkup_step_budget')
                    : codeForHttpStatus(msg.api_error_status, message)
                  aq.push({ kind: 'error', message, ...(code ? { code: chatErrorCode(code, message) } : {}), ...(msg.api_error_status == null ? {} : { httpStatusCode: msg.api_error_status }) })
                }
              } else if (!apiErrored && !turnErrored) {
                // SDK 说这一轮是失败的(is_error),却没有带 error 标注的助理消息(上面那条路没接住):
                // result.result 就是错误原文。带码收尾,coordinator 只发通知 —— 一个字都不进回复(#190 红线)。
                // 判法和一起做同一个(claude-sdk-messages.ts 的 claudeResultFailure)。
                const resultFailure = claudeResultFailure(msg)
                if (resultFailure) {
                  const code = chatErrorCode(codeForHttpStatus(msg.api_error_status, resultFailure.message) ?? resultFailure.code, resultFailure.message)
                  log('CLAUDE_API_ERROR', `alias=${project.alias} sdk_error=none is_error=true status=${msg.api_error_status ?? 'none'} code=${code}`)
                  aq.push({ kind: 'error', ...resultFailure, code,
                    ...(msg.api_error_status == null ? {} : { httpStatusCode: msg.api_error_status }) })
                }
              }
              // SDK 自己的「最后的话」(result.result = 最后一条助理消息的文字):只在成功轮带,只用于核对
              // 分段的结果(回复交付第 5 步:交付用分段,见 AgentEvent.result 的注释)。
              const usedModels = Object.keys(msg.modelUsage ?? {})
              const [resultModel] = usedModels
              if (usedModels.length === 1 && nativeModelId(resultModel) && resultModel !== '<synthetic>') {
                if (!turnModel && msg.is_error !== true && !apiErrored && !turnErrored) {
                  spawnOpts.reportExecution?.({model:resultModel,...(observedSessionId ? {sessionId:observedSessionId} : {}),source:'native_message'})
                }
                turnModel ??= resultModel
              }
              contextModel ??= turnModel
              const capacities=Object.entries(msg.modelUsage??{}).filter(([,u])=>Number.isSafeInteger(u?.contextWindow)&&u.contextWindow>=1024&&u.contextWindow<=10_000_000)
              for(const [model,usage] of capacities)remember(spawnTarget.baseUrl,model,usage.contextWindow)
              if(contextModel){
                const matches=capacities.filter(([model])=>normalized(model)===normalized(contextModel!)||(/^(opus|sonnet|haiku)$/.test(normalized(model))&&family(model)===family(contextModel!)))
                if(matches.length)remember(spawnTarget.baseUrl,contextModel,Math.min(...matches.map(([,u])=>u.contextWindow),...matches.filter(([m])=>/\[1m\]$/i.test(m)).map(()=>200000)))
                if(matches.length&&family(contextModel))remember(spawnTarget.baseUrl,family(contextModel)!,Math.min(...matches.map(([,u])=>u.contextWindow),200000))
              }
              const usage = claudeResultUsage(msg.usage)
              const clean = !failed && msg.is_error !== true && !apiErrored && !turnErrored && typeof msg.result === 'string'
              aq.push({
                kind: 'result',
                sessionId: msg.session_id ?? '',
                numTurns: msg.num_turns ?? 0,
                durationMs: msg.duration_ms ?? 0,
                ...(usage ? { usage } : {}),
                ...(clean ? { finalText: msg.result as string } : {}),
              })
              approvalLifecycle?.endTurn?.()
              aq.end()
              activeEventQueue = null
            }
          }
        } catch (e) {
          transportEnded = true
          approvalLifecycle?.endTurn?.()
          log('SESSION_ERROR', `alias=${project.alias} ${e instanceof Error ? e.name : 'unknown SDK error'}`)
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const catchQueue = activeEventQueue as AsyncQueue<AgentEvent> | null
          if (catchQueue) {
            flushApiError(catchQueue)
            const message = e instanceof Error ? e.message : String(e)
            const envelope = e && typeof e === 'object' ? e as { status?: unknown; statusCode?: unknown; httpStatusCode?: unknown } : undefined
            const status = envelope?.status ?? envelope?.statusCode ?? envelope?.httpStatusCode
            const code = providerErrorCodeOf(e) ?? (isContextOverflow(e) ? 'context_overflow' : undefined)
            catchQueue.push({ kind: 'error', message, ...(code ? { code } : {}), ...(typeof status === 'number' ? { httpStatusCode: status } : {}) })
            catchQueue.end()
            activeEventQueue = null
          }
        } finally {
          transportEnded = true
          const queue = activeEventQueue as AsyncQueue<AgentEvent> | null
          if (queue) {
            if (pendingApiError) flushApiError(queue)
            else queue.push({ kind: 'error', code: 'network', message: 'Claude SDK transport closed' })
            queue.end()
            activeEventQueue = null
          }
          settleQuestion()
          approvalLifecycle?.endTurn?.()
          drainResolve?.()
        }
      })()

      return {
        resumedHistory: !!spawnOpts.resumeSessionId, resumedHistoryOwnerOnly:true,
        contextUsage: () => ({...(lastInputTokens!==undefined?{tokens:lastInputTokens}:{}),...(firstRequestSeen?{firstInputTokens:firstInputTokens??null}:{}),...(contextModel?{model:contextModel}:{})}),
        callTarget: () => ({...spawnTarget,...(contextModel?{model:contextModel}:{})}),
        isAlive: () => !closed && !transportEnded,
        confirmationTarget: () => confirmedTransport && { provider: 'claude', model: turnModel ?? spawnTarget.model, ...confirmedTransport },
        ...(launchVersion ? { confirmationVersion: () => reportedVersion ? Promise.resolve(reportedVersion) : launchVersion } : {}),
        dispatch(text: string, attachments?: readonly AgentAttachment[]): AsyncIterable<AgentEvent> {
          if (closed) {
            // Already closed — return an iterable that yields nothing.
            return { async *[Symbol.asyncIterator]() {} }
          }
          if (activeEventQueue) {
            throw new Error(`claude provider: previous dispatch still in flight (alias=${project.alias})`)
          }
          approvalLifecycle?.beginTurn?.()
          lastInputTokens=undefined;lastRequestId=undefined;turnModel=undefined
          const content = userContent(text, attachments)
          const queue = new AsyncQueue<AgentEvent>()
          pendingApiError = null
          turnErrored = false
          evaluationHasPartialText = false
          evaluationHasVisibleText = false
          activeEventQueue = queue
          sdkQueue.push({
            type: 'user',
            parent_tool_use_id: null,
            message: { role: 'user', content },
          } as SDKUserMessage)
          if (!evaluation && !confirmedTransport && !readingTransport) {
            readingTransport = true
            void readTransport()
          }
          return queue.iterable()
        },
        async cancel() {
          if (closed) return
          approvalLifecycle?.endTurn?.()
          // Signal the SDK to interrupt the in-flight dispatch (if any).
          // Don't close, don't end the queue — we rely on the SDK to emit
          // a final `result` (or `error`) message in response to interrupt,
          // which the background consumer translates into a queue end and
          // clears `activeEventQueue`. Future dispatches on this same
          // session keep working.
          //
          // SDK assumption: this contract is observed by
          // @anthropic-ai/claude-agent-sdk's binary harness but is NOT
          // documented in the SDK's public types. If a future SDK version
          // silently drops interrupts (or the underlying claude process
          // exits without flushing), the symptom would be a `collectTurn`
          // call hanging until close() is invoked. Caller mitigates by
          // also wiring the abort signal at the coordinator level so the
          // next round-entry check still terminates the loop.
          //
          // SDK lifecycle methods can synchronously throw OR return a
          // rejected promise when the underlying claude subprocess is
          // dead (ProcessTransport gone). `swallowSdkLifecycleError`
          // shields the daemon from those — see helper doc for context.
          const qIface = q as unknown as { interrupt?: () => unknown }
          swallowSdkLifecycleError(qIface.interrupt?.bind(q))
        },
        async close() {
          approvalLifecycle?.endTurn?.()
          closed = true
          sdkQueue.end()
          const qIface = q as unknown as { close?: () => unknown; interrupt?: () => unknown }
          swallowSdkLifecycleError(qIface.close?.bind(q))
          swallowSdkLifecycleError(qIface.interrupt?.bind(q))
          // Abort last — the SDK's documented teardown. Reaps the claude
          // subprocess even when interrupt()/close() above no-op'd against a
          // dead transport. abort() itself never throws, but guard anyway.
          try { aborter.abort() } catch { /* never throws */ }
          await evaluationProxy?.close()
          if (activeEventQueue) {
            activeEventQueue.end()
            activeEventQueue = null
          }
          drainResolve?.()
          await drainPromise
        },
      }
    },
  }
}
