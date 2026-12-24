// 真实形状沙盒的场景测试(real-shaped.ts;为什么有它见那个文件的开头和 README)。
//
// 一台「照主人真机配置」的 daemon 从开机走到重启:开机没有模块坏、主人说话有回、拍板卡能来回、记忆和 facts.db 导进主库并进了
// 提示词、正常关机再开机不重复导入。中间走几条跨模块的「主人的一天」:在记忆页删一句、放行规则、在微信里派活给执行者、
// 陌生人加进来、拍板卡还挂着时重启、开机时一个可选子系统起不来。断言的都是看得见的行为(外发的微信、HTTP 应答、
// /v1/health、日志、主库里的行、磁盘上的文件),不看内部调用。
//
// 这些 it 是**一条时间线**,按顺序跑、共用一台 daemon(中途重启几次):后面的场景接着前面留下的状态(对话已经切到 Codex、
// 记忆里已经收回了一句)。单独跑某一条(-t)不保证成立。
//
// 红 / 绿的证据(PR 描述里有原文):把 boot-api(当时在 daemon-modules.ts,现在 bootstrap/module.ts)的 `lazy: ['wired'],` 删掉,这个文件在 beforeAll 就红 ——
// `boot-api failed at init (required): … called ctx.late('wired') but 'wired' is not in its lazy`,就是 #729 在真机上的样子。
// 后加的几条各自的红 / 绿写在 README 的场景表下面。
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { makeDaemonClient } from '../../cli/self-change/daemon-client'
import { readApiInfo } from '../../lib/api-info'
import { readJsonFile } from '../../lib/read-json-file'
import { readJsonObject } from '../../lib/json-file'
import { parsePermissionRequest } from '../../cli/hook'
import { derivePushKey, openPush, PhoneJoinsSnapshot, PushPlaintext, type PendingPhoneJoin, type SealedPush } from '@wechat-cc/protocol'
import { approvalLookupReply, parseApprovalLookupReply, b64uEncode, makePhoneJoinChannel, PhoneJoinReply, verifyPhoneJoinHello, x25519KeyPair, type JoinHello, type PhoneJoinRequest, CliSessionRow, makeProtocolClient, MatterDetail, PERMISSION_SNAPSHOT_NOTICE, PlacesResponse, type CliSessionRowT, type NotebookPageResponseT } from '@wechat-cc/protocol'
import { PhoneJoinClient } from '../../../apps/app/src/account/join-client'
import { authenticateJoinedDevice } from '../../../apps/app/src/account/join-auth'
import { makeJoinStorage } from '../../../apps/app/src/account/join-storage'
import { makeLiveBackend } from '../../../apps/app/src/backend/live'
import { makeComputerPairings } from '../../../apps/app/src/net/computer-pairings'
import { WECHAT_PERMISSION_INCOMPLETE } from '../../ports/wechat'
import { routesForToken } from '../internal-api/route-tiers'
import { REQUEST_SCHEMAS } from '../internal-api/schema'
import { encodeNativeHistoryKey } from '../../adapters/workbench/native-history'
import { DEFAULT_AGY_MODEL } from '../../adapters/executors/agy/agy-agent-provider'
import { removeTempDir } from '../../lib/test-temp'
import { deviceIdOf } from '../../features/phone/device-store'
import { SANDBOX_OWNER, startRealShapedDaemon, type RealShapedDaemon, type RealShapedOpts } from './real-shaped'
import { makeThreadsStore } from '../../lib/threads-store'
import { makeMatterStore } from '../../adapters/store/matters-store'
import { makeNotebookStore } from '../../adapters/store/notebook-store'
import { DEFAULT_OPENING } from '../../domain/notebook'
import { makeMatterLog } from '../../adapters/store/matter-log'
import { makeFileStateStore } from '../../adapters/cli-upgrade/state'
import type { Db } from '../../lib/db'
import { serve } from '../../lib/runtime/http'
import { openSqlite } from '../../lib/runtime/sqlite'
import type { OutboundMsg } from './fake-ilink-server'
import type { FakeSdkScript } from './fake-sdk'
import { FAKE_ACCOUNT_EMAIL, FAKE_ACCOUNT_ID, FAKE_DEVICE_CODE, FAKE_REFRESH, FAKE_USER_CODE, fakeAccountAccessToken } from '../../test-support/fake-account-service'
import { loadOrCreateRelayIdentity } from '../../features/phone'
import type { ConnectionsSnapshot } from '../connections'
import { makeClaudeGoalTransport } from '../../features/standing-goals/claude'

/**
 * 沙盒里允许不是 ok 的子系统(名字 → 为什么)。空 = 全部 ok。
 * 新加的可选子系统缺省是 off 的话,这里会红:要么在 real-shaped.ts 里把它照真机那样开上,要么在这里写清为什么沙盒开不了。
 */
const ALLOWED_NOT_OK: Record<string, string> = {
  continuity: '多机/离机加密热备同步(opt-in, 默认关;单机用户不配 continuity_sync;全链路在 pai-cluster.e2e.test.ts 验)',
  'hub-ha': '多机 Hub 主备世代仲裁(opt-in, 默认关;单机用户不配 hub_ha;全链路在 pai-cluster.e2e.test.ts 验)',
}

/** 沙盒专门开上的那几样 —— 它们 ok 才说明沙盒还是「真实形状」(配置漂了、开关改名了,这里先红)。 */
const MUST_BE_ON = ['knowledge', 'social', 'mailbox-poller', 'pairing', 'a2a-server', 'yi', 'self-restart', 'phone', 'letters', 'companion', 'guard', 'cli-upgrade', 'notebook', 'account', 'stall-watchdog']

/**
 * 真机上本来就会往外打、沙盒的网络围栏(fake-boundaries.ts 的 fenceNetwork)当场拦下的请求。不在这张表里的往外请求 = 红:
 * 新代码想出网,要么走注入的缝让测试换成替身,要么在这里写清它在真机上是干什么的。
 */
// 沙盒里允许出现的外连(目前没有):本机凭据由 fake-credentials 换成「没有」,订阅额度不会再拿开发者的真凭据连 api.anthropic.com。
const KNOWN_OUTBOUND: Array<{ url: RegExp; why: string }> = []
const unexpectedOutbound = (blocked: readonly string[]) => blocked.filter(u => !KNOWN_OUTBOUND.some(k => k.url.test(u)))

const texts = (msgs: readonly OutboundMsg[], chatId: string) => msgs.filter(m => m.chatId === chatId && m.endpoint === 'sendmessage').map(m => m.text ?? '')
const isCard = (t: string) => t.includes('Codex 想执行命令')

/** 主人放行规则(permission-rules.json,开机前就在):列目录不用问;git 随便跑 —— 但推送是红线,照旧问。 */
const RULES = JSON.stringify({
  version: 1, enabled: true, review: 'off', starter: 1,
  rules: [
    { id: 'ls', when: { command: '^ls$' }, then: 'allow', note: '列目录不用问' },
    { id: 'git', when: { surface: 'chat', command: '^git ' }, then: 'allow', note: 'git 随便跑' },
  ],
})

/** 主人在桌面上登记过的一个项目(projects.json):一个干净的 git 仓库,工作台的「改动」靠 git 比对。 */
// 仓库本身也可能检出在「地方」排除的系统临时目录。夹具留在用户主目录下，afterAll 会收掉。
const project = realpathSync(mkdtempSync(join(homedir(), 'wechat-cc-sandbox-project-')))
const git = (...args: string[]) => execFileSync('git', ['-c', 'user.email=sandbox@example.invalid', '-c', 'user.name=sandbox', ...args], { cwd: project, stdio: 'pipe' })
git('init', '-q'); writeFileSync(join(project, 'README.md'), 'sandbox project\n'); git('add', '.'); git('commit', '-qm', 'init')
// Chat and delegated work must have separate directories even when TMPDIR is
// nested inside this checkout; otherwise the real session conflict gate is right to refuse.
const chatProject = realpathSync(mkdtempSync(join(tmpdir(), 'wechat-cc-sandbox-chat-')))
const PROJECTS = JSON.stringify({ projects: { demo: { path: project, last_active: '2026-10-27T00:00:00.000Z' }, chat: { path: chatProject, last_active: '2026-10-27T00:00:00.000Z' } }, current: 'chat' })

/** 这一句主人在记忆页上删掉(记忆夹具 memory.md 里「关于你」那一栏生成的一行)。 */
const RETRACTED = '每天早上七点起床跑步'
const STRANGER = 'o9fixture-stranger@im.wechat'

/** 入站给执行者的是 `<wechat …>原话</wechat>`(前面可能还有交接说明、近况);剧本按主人这一句的原话分路。 */
const said = (text: string): string => [...text.matchAll(/<wechat [^>]*>\n([\s\S]*?)\n<\/wechat>/g)].at(-1)?.[1]?.replace(/<matters>[\s\S]*?<\/matters>\n?/g, '').trim() ?? text.trim()

/** S2 那几条:配对过的一台手机、免打扰里压着的那一句、那件事的编号。 */
const PHONE_TOKEN = 'd-sandbox-phone-device-token-0001'
const PHONE_ID = deviceIdOf(PHONE_TOKEN)
const NOTEBOOK_PHONE_TOKEN = 'd-sandbox-notebook-device-token'
const QUIET_NOTE = '自改进展:免打扰里做完的那一步'
/** 主人时区(Asia/Shanghai)的 HH:MM,给「/set 免打扰」用。 */
const shanghaiHHMM = (ms: number): string => new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(ms))
const FIXED_BRIEF_REPLY = 'S4 fixed brief delivered'
/** 配合固定的 Date 使用:任务就在当前本地分钟到期,不把昨天的 23:59 误写成今天的定时。 */
const fixedBriefJobs = (now: number): string => JSON.stringify({ version: 1, jobs: [{ id: 'j991', schedule: { kind: 'daily', at: shanghaiHHMM(now) }, text: 'S4 fixed brief', brief: true, paused: false, createdAt: new Date(now).toISOString() }] })
/** 中继收到的、给那件事的 App 推送(collapseId = 任务编号)。 */
const pushesFor = (taskId: string) => d.phoneRelay.controls().filter(c => (c.push as { collapseId?: string } | undefined)?.collapseId === taskId)

const spawnOptions: Array<Record<string, unknown>> = []
const codexThreads: Array<Record<string, unknown>> = []
/** codex 收到的审批应答,按命令记。 */
const decisions = new Map<string, unknown>()
const privateApprovalEvidence = 'sandboxapprovalhistoryproof'
const scopedApprovalCommand = 'rm -rf build ' + privateApprovalEvidence
const longApprovalCommand = "printf '%s' '" + 'SANDBOX_INLINE_APPROVAL '.repeat(200) + "'"
const patchFile = 'SANDBOX_APPROVAL_FILE.txt'
const patchDiff = '@@ -1 +1 @@\n-old\n+SANDBOX_PRIVATE_DIFF'
const approvalFollowUps = new Map<string, string>([
  ['引用完整卡想问，这条是干嘛的？', ''],
  ['引用改过的卡想问，这条是干嘛的？', ''],
  ['引用已了结的卡想问，这条是干嘛的？', ''],
  ['引用另一段命令想问，这条是干嘛的？', ''],
  ['引用去掉标记的卡，我想问一下。', ''],
  ['引用坏标记的卡，我想问一下。', ''],
  ['只引用卡的头两行，我想问一下。', ''],
  ['只引用命令块，我想问一下。', ''],
  ['引用夹着其他请求号的卡，我想问一下。', ''],
  ['引用去掉标记的提醒，我想问一下。', ''],
])
const privateCardFollowUps = new Map<string, string>([
  ['引用终端命令审批，请解释一下。', ''],
  ['引用终端改动审批，请解释一下。', ''],
  ['引用自改审批，请解释一下。', ''],
])
function captureApprovalFollowUp(text: string): void {
  for (const followUps of [approvalFollowUps, privateCardFollowUps]) {
    for (const [question, prompt] of followUps) {
      if (!prompt && text.includes(question)) followUps.set(question, text)
    }
  }
}
let codexDecision: unknown
let lastCodexEnvelope = ''
let topicJudgeAttempts=0,topicRoundDispatches=0
const claudeApprovalTitle = '沙盒 Claude 命令附加参数'
const claudeApprovalDescription = 'sandboxapprovaldescriptionfixture'
let claudeApprovalDispatched = false
const parallelTitle='沙盒：两个执行者各做一版'
const parallelPrompt='沙盒并行新建版本'
const parallelBrief='各自在沙盒里写你的版本文件'
const parallelNext='核验沙盒选中的版本文件'
let sandboxOwnerSession=''
let parallelPlanStatus=0
function parallelFakeWorktree(executor:string):string{
  const row=d.query<{path:string}>(`SELECT t.path FROM workbench_tasks t JOIN matter_plan_candidates c ON c.task_id=t.id
    WHERE t.title=? AND c.executor=?`,parallelTitle,executor)[0]
  if(!row)throw Error('parallel fixture has no workspace')
  return row.path
}
function writeParallelCandidate(executor:string){
  const cwd=parallelFakeWorktree(executor)
  writeFileSync(join(cwd,`parallel-${executor}.txt`),`${executor} candidate\n`)
  const inWorkspace=(...args:string[])=>execFileSync('git',['-c','user.email=sandbox@example.invalid','-c','user.name=sandbox',...args],{cwd,stdio:'pipe'})
  inWorkspace('add',`parallel-${executor}.txt`)
  inWorkspace('commit','-qm',`${executor} candidate`)
  return {toolCalls:[],finalText:'实际完成的验证：版本文件存在\n状态：做完'}
}
const claudeScript: FakeSdkScript = { async onDispatch(text) {
  captureApprovalFollowUp(text)
  if(text.includes(`本轮要求：\n${parallelBrief}`))return writeParallelCandidate('claude')
  if (text.includes('快判沙盒配色')) topicRoundDispatches++
  if (!claudeApprovalDispatched && text.includes(claudeApprovalTitle) && !text.includes('<wechat ')) {
    claudeApprovalDispatched = true
    return {
      toolCalls: [], finalText: '沙盒审批已结束。',
      claudeApproval: { tool: 'Bash', input: {
        command: "rm -rf build\nprintf '%s' '" + 'fixture '.repeat(550) + "'",
        run_in_background: true, timeout: 7254319, description: claudeApprovalDescription,
      } },
    }
  }
  return { toolCalls: [], finalText: text.includes('<scheduled_job id="j991"') ? FIXED_BRIEF_REPLY : text.includes('沙盒你好') ? '主人好,我在。' : '好的。' }
} }
const approval = (command: string, finalText: string, cwd: string | null = '/tmp') => ({
  toolCalls: [], finalText,
  codexSteps: [{
    request: { method: 'item/commandExecution/requestApproval', params: { itemId: `c-${command}`, command, ...(cwd === null ? {} : { cwd }), availableDecisions: ['accept', 'decline'] } },
    onResponse: (r: { result?: unknown }) => {
      const d = (r.result as { decision?: unknown } | undefined)?.decision
      decisions.set(command, d)
      if (command === 'rm -rf build') codexDecision = d
    },
  }],
})
const codexScript: FakeSdkScript = {
  async onDispatch(text) {
    captureApprovalFollowUp(text)
    lastCodexEnvelope = text
    const s = said(text)
    if(s===parallelPrompt){
      const input={title:parallelTitle,project:'parallel-sandbox',legs:[{parallel:['codex','claude'],brief:parallelBrief},{executor:'codex',brief:parallelNext}]}
      return {toolCalls:[],finalText:'并行交办已确认。',codexSteps:[
        {notify:{method:'item/started',params:{item:{id:'sandbox-parallel-plan',type:'mcpToolCall',status:'inProgress',server:'wechat',tool:'matter_plan',arguments:input}}}},
        {request:{method:'mcpServer/elicitation/request',params:{
          serverName:'wechat',mode:'form',message:'审阅并行计划',requestedSchema:{type:'object',properties:{}},
          _meta:{codex_approval_kind:'mcp_tool_call',tool_name:'matter_plan',tool_params:input},
        }},async onResponse(response){
          if((response.result as {action?:string}|undefined)?.action!=='accept')return
          const {baseUrl}=readApiInfo(d.stateDir)!
          const posted=await fetch(baseUrl+'/v1/matter/plan',{method:'POST',headers:{authorization:`Bearer ${sandboxOwnerSession}`,'content-type':'application/json'},body:JSON.stringify(input)})
          parallelPlanStatus=posted.status
          await posted.text()
        }},
      ]}
    }
    if(text.includes(`本轮要求：\n${parallelBrief}`))return writeParallelCandidate('codex')
    if(text.includes(`本轮要求：\n${parallelNext}`)){
      const chosen=parallelFakeWorktree('claude')
      return {toolCalls:[],finalText:text.includes(chosen)&&existsSync(join(chosen,'parallel-claude.txt'))
        ? '已在选中版本的工作区核验。\n状态：做完' : '找不到选中的版本。\n状态：没做完'}
    }
    if (s === '把 build 删了') return approval('rm -rf build', '删好了。')
    if (s === '在本轮目录把 build 删了') return approval(scopedApprovalCommand, '删好了。', null)
    if (s === '列一下目录') return approval('ls', '列好了。')
    if (s === '推一下') return approval('git push origin main', '推不了,被拒了。')
    if (s === '再清一次 dist') return approval('rm -rf dist', '清好了。')
    if (text.includes('沙盒权限长命令')) return approval(longApprovalCommand, '长命令审批已结束。')
    if (text.includes('沙盒权限改文件')) return {
      toolCalls: [], finalText: '改文件审批已结束。',
      codexSteps: [
        { notify: { method: 'item/started', params: { item: {
          type: 'fileChange', id: 'sandbox-edit', status: 'inProgress',
          changes: [{ path: patchFile, kind: { type: 'update' }, diff: patchDiff }],
        } } } },
        { request: { method: 'item/fileChange/requestApproval', params: { itemId: 'sandbox-edit', cwd: '/tmp' } },
          onResponse: reply => decisions.set(patchFile, (reply.result as { decision?: unknown } | undefined)?.decision) },
      ],
    }
    // 工作台派下来的活(执行者在项目里改文件 —— 这是执行者那一侧的事,替身照真 codex 那样直接写盘)
    if (s.includes('写一份笔记')) { writeFileSync(join(project, 'NOTE.md'), '第一行\n第二行\n'); return { toolCalls: [], finalText: '写好了 NOTE.md。' } }
    return { toolCalls: [], finalText: 'Codex 在。' }
  },
}
const boot = (more: Pick<RealShapedOpts, 'terminalTranscriptRoots' | 'stateDir' | 'agentConfigPatch' | 'speechFlushIntervalMs' | 'scheduledJobsIntervalMs' | 'reminderIntervalMs' | 'machineIdleS' | 'escalateAfterMs' | 'recordSessionAuth'> = {}) => startRealShapedDaemon({
  ...more,
  agentConfigPatch: { account_enabled: true, ...more.agentConfigPatch },
  recordSessionAuth:auth=>{
    if(auth.sessionKey.startsWith('codex/')&&auth.sessionKey.endsWith('/'+SANDBOX_OWNER))sandboxOwnerSession=auth.token
    more.recordSessionAuth?.(auth)
  },
  claudeScript, codexScript,
  // 只替身模型边界:让手动睡眠走正常成功路径,不发真实模型请求。
  moderatorScript: { onEval: async (prompt) => {
    if (prompt.startsWith('主人对 CC 说了一句话。判断') && prompt.includes('快判沙盒配色')) {
      topicJudgeAttempts++
      await new Promise(r => setTimeout(r, 5_500))
    }
    return JSON.stringify({ add: [], update: [], confirm: [], remove: [] })
  } },
  recordClaudeSpawnOptions: (o) => { spawnOptions.push(o) },
  recordCodexSpawnOptions: (o) => { codexThreads.push(o) },
  ...(more.stateDir ? {} : { seedFiles: {
    'permission-rules.json': RULES, 'projects.json': PROJECTS,
    'settings-devices.json': JSON.stringify({ [NOTEBOOK_PHONE_TOKEN]: { created_at: '2026-11-01T00:00:00.000Z' } }),
  } }),
})

/** 桌面 / CLI 那一侧:operator 令牌(工作台、记忆页那一串路由走它)。 */
async function desktop<T = Record<string, unknown>>(method: 'GET' | 'POST', path: string, body?: unknown, credential:'operator'|'trusted'='operator'): Promise<{ status: number; body: T }> {
  const r = await desktopRequest(method, path, body, credential)
  return { status: r.status, body: await r.json() as T }
}

function desktopRequest(method: 'GET' | 'POST', path: string, body: unknown, credential: 'operator' | 'trusted', signal?: AbortSignal): Promise<Response> {
  const info = JSON.parse(readFileSync(join(d.stateDir, 'internal-api-info.json'), 'utf8')) as { baseUrl: string; operatorTokenFilePath: string; tokenFilePath:string }
  return fetch(`${info.baseUrl}${path}`, {
    method, signal,
    ...(signal ? { redirect: 'error' as const } : {}),
    headers: { authorization: `Bearer ${readFileSync(credential==='trusted'?info.tokenFilePath:info.operatorTokenFilePath, 'utf8').trim()}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
}

async function joinPhone(d: RealShapedDaemon, computerId: string, key = x25519KeyPair()) {
  const socket = d.phoneRelay.openJoin()
  const incoming: unknown[] = []
  socket.onMessage(raw => { incoming.push(JSON.parse(raw)) })
  const next = async () => {
    await expect.poll(() => incoming.length, { timeout: 5_000 }).toBeGreaterThan(0)
    return incoming.shift()
  }
  const hello: JoinHello = { v: 1, type: 'hello', computerId,
    nonce: b64uEncode(crypto.getRandomValues(new Uint8Array(16))), phonePub: b64uEncode(key.pub) }
  socket.onOpen(() => socket.send(JSON.stringify(hello)))
  const reply = await next()
  if (!verifyPhoneJoinHello(hello, reply, Math.floor(Date.now() / 1000))) {
    socket.close()
    throw new Error('sandbox join handshake rejected')
  }
  const channel = makePhoneJoinChannel('phone', key.priv, hello, reply)
  return {
    key,
    send: (message: PhoneJoinRequest) => socket.send(JSON.stringify(channel.seal(message))),
    next: async () => PhoneJoinReply.parse(channel.open(await next())),
    close: () => socket.close(),
  }
}

let d: RealShapedDaemon

const OPERATOR_GET_ROUTES = [...routesForToken('operator')].filter(key => key.startsWith('GET '))
const SWEEP_REQUEST_TIMEOUT_MS = 5_000

/** 重启后发一句、等回话。Windows runner 上这一步偶发红过两次(一次什么都没发、一次回了「没接住」),原因没查实:
 *  所以遇到「没接住」立刻失败,并把现场的几个事实一起打出来,下次红了能定位是哪一路取消的。 */
async function expectPostRebootCodexReply(d: RealShapedDaemon): Promise<void> {
  const sentBefore = texts(d.ilink.outbox(), d.owner).length
  const threadsBefore = codexThreads.length
  const linesBefore = d.log().length
  d.sendText(d.owner, '还在吗')
  const replies = (m: Parameters<typeof texts>[0]) => texts(m, d.owner).slice(sentBefore)
  const expected = 'Codex 在。'
  const spawnFailure = 'codex 这次没起来,这条我没接住。'
  const evidence = () => {
    // log() captures stderr from this boot, independently of the persistent log files.
    const bootLog = d.log()
    const saw = (marker: string) => bootLog.some(l => l.includes(marker))
    const failure = bootLog.slice(linesBefore).findLast(l => l.includes(`[COORDINATOR] chat=${d.owner} provider=codex spawn failed`))
    // Some failures (including preparation cancellation) are bare Error messages.
    // Capture only an identifier, never free-form error detail.
    const failureCode = failure?.match(/ spawn failed code=([a-z][a-z0-9_]*): /)?.[1]
      ?? failure?.match(/ spawn failed: ([a-z][a-z0-9_]*)(?:: |$)/)?.[1]
      ?? null
    return JSON.stringify({
      inboundReceived: saw('[POLL] inbound '),
      spawnFailed: failure !== undefined,
      spawnFailureCode: failureCode,
      threadRequested: codexThreads.length > threadsBefore,
      accessInvalidated: saw('[ACCESS] tier membership changed'),
      guardSuspended: saw('[GUARD] network unprotected [probe,'),
      shutdownStarted: saw('[DAEMON] shutdown initiated'),
    })
  }
  const out = await d.waitForOutbound(m => replies(m).some(t => t.includes(expected) || t.includes(spawnFailure)), 15_000)
    .catch(error => { throw new Error(`Post-reboot reply missing: ${evidence()}`, { cause: error }) })
  expect(replies(out).filter(t => t.includes(spawnFailure)), evidence()).toEqual([])
  expect(replies(out).some(t => t.includes(expected))).toBe(true)
}

/**
 * S2 那几条的起点(关机时写死,不靠上一条留下的):主人的免打扰开(盖住此刻,主人时区)/ 关、配没配一台手机、
 * 待发队列清空(keepPending 的除外 —— 「压着时重启」要的就是它)。然后照真机重启,「待说」那一拍 200ms。
 */
async function rebootForS2(o: { quiet: boolean; phone: boolean; keepPending?: boolean; beforeBoot?: (stateDir: string) => void; atDesk?: boolean; timedJobs?: boolean; agentConfigPatch?: RealShapedOpts['agentConfigPatch'] }): Promise<string> {
  const stateDir = d.stateDir
  await d.stop({ keepState: true })
  // 免打扰:chat_prefs.json 一个对话一行(值是 JSON 字符串),daemon 开机读一次
  const prefsFile = join(stateDir, 'chat_prefs.json')
  const prefs = existsSync(prefsFile) ? JSON.parse(readFileSync(prefsFile, 'utf8')) as Record<string, string> : {}
  const mine = prefs[SANDBOX_OWNER] ? JSON.parse(prefs[SANDBOX_OWNER]) as Record<string, unknown> : {}
  delete mine.quiet
  if (o.quiet) { const now = Date.now(); mine.quiet = { from: shanghaiHHMM(now - 60_000), to: shanghaiHHMM(now + 2 * 3600_000) } }
  writeFileSync(prefsFile, JSON.stringify({ ...prefs, [SANDBOX_OWNER]: JSON.stringify(mine) }))
  // 手机:配对在 settings-devices.json,推送登记在 phone-push.json
  if (o.phone) {
    writeFileSync(join(stateDir, 'settings-devices.json'), JSON.stringify({ [PHONE_TOKEN]: { created_at: '2026-11-01T00:00:00.000Z' } }), { mode: 0o600 })
    writeFileSync(join(stateDir, 'phone-push.json'), JSON.stringify({ [PHONE_ID]: { platform: 'apns', token: 'a'.repeat(64), at: 0 } }), { mode: 0o600 })
  } else {
    rmSync(join(stateDir, 'settings-devices.json'), { force: true }); rmSync(join(stateDir, 'phone-push.json'), { force: true })
  }
  if (!o.keepPending) {
    const db = openSqlite(join(stateDir, 'wechat-cc.db'))
    try { db.exec('DELETE FROM speech_pending') } finally { db.close() }
  }
  o.beforeBoot?.(stateDir)
  // 人在不在电脑前(S3b):缺省探不到 = 不在;atDesk ⇒ 本机 5 秒前刚有键鼠输入,「先只在桌面提示」之后 2 秒就推 App(生产 10 分钟)
  d = await boot({ stateDir, agentConfigPatch: o.agentConfigPatch, speechFlushIntervalMs: 200, ...(o.timedJobs ? { scheduledJobsIntervalMs: 200 } : {}), ...(o.atDesk ? { machineIdleS: 5, escalateAfterMs: 2_000 } : {}) })
  expect(await d.moduleProblems()).toEqual([])
  if (o.phone) await expect.poll(() => d.phoneRelay.controls().some(c => (c.push_reg as { device?: string } | undefined)?.device === PHONE_ID), { timeout: 15_000 }).toBe(true)
  return stateDir
}
// 冷启动要 import 整个 daemon,满载下可以超过 15s 的缺省 hook 上限
const presessionFixture = mkdtempSync(join(tmpdir(), 'cc-sandbox-presession-'))
const presessionID = 'sandbox-session-open-before-hook'
const AGY_ID = 'sandbox-agy-conversation'
beforeAll(async () => {
  const claudeProjectsRoot = join(presessionFixture, '.claude', 'projects')
  const codexRoot = join(presessionFixture, '.codex', 'sessions')
  const fixtureProject = join(claudeProjectsRoot, 'project')
  mkdirSync(fixtureProject, { recursive: true })
  writeFileSync(join(fixtureProject, `${presessionID}.jsonl`), JSON.stringify({ type: 'user', sessionId: presessionID, cwd: project }) + '\n')
  // agy 的对话库(假的,在临时目录里):沙盒从不读主人家目录下的真库
  const agyConversations = join(presessionFixture, '.gemini', 'conversation_summaries.db')
  mkdirSync(join(presessionFixture, '.gemini'), { recursive: true })
  const agy = openSqlite(agyConversations, { create: true, readwrite: true })
  const at = (ms: number) => new Date(ms).toISOString().replace('T', ' ').replace('Z', '000+00:00')
  agy.exec(`CREATE TABLE conversation_summaries (conversation_id text, title text NOT NULL DEFAULT "", preview text NOT NULL DEFAULT "", last_modified_time datetime NOT NULL,
    workspace_uris text NOT NULL, nesting_depth integer NOT NULL DEFAULT 0, killed numeric NOT NULL DEFAULT false, last_user_input_time datetime NOT NULL, PRIMARY KEY (conversation_id))`)
  agy.query('INSERT INTO conversation_summaries (conversation_id,title,preview,last_modified_time,workspace_uris,last_user_input_time) VALUES (?,?,?,?,?,?)')
    .run(AGY_ID, '沙盒里的 agy 对话', '把沙盒里的小纸船画出来', at(Date.now() - 60_000), JSON.stringify([`file://${project}`]), at(Date.now() - 120_000))
  agy.close()
  d = await boot({ terminalTranscriptRoots: { claudeProjectsRoot, codexRoot, agyConversations } })
}, 60_000)
afterAll(async () => { try { await d?.stop() } finally { removeTempDir(project); removeTempDir(chatProject); removeTempDir(presessionFixture) } }, 30_000)

describe('real-shaped sandbox: the full daemon, configured like the owner\'s machine', { timeout: 60_000 }, () => {
  it('agy 的对话:开机读一次它的库,记成终端事进「地方」;不进终端会话列表(接不着、拍不了)', async () => {
    await expect.poll(() => d.query<{ source: string }>('SELECT source FROM cli_sessions WHERE session_id = ?', AGY_ID)[0]?.source, { timeout: 15_000 }).toBe('agy')
    expect(d.query<{ title: string; kind: string }>("SELECT m.title, m.kind FROM matters m JOIN matter_bindings b ON b.matter_id = m.id WHERE b.surface = 'cli' AND b.surface_key = ?", AGY_ID)).toEqual([{ title: '沙盒里的 agy 对话', kind: 'terminal' }])
    const sessions = await desktop<{ sessions: CliSessionRowT[] }>('GET', '/v1/cli/sessions')
    expect(sessions.status).toBe(200)
    expect(sessions.body.sessions.some(s => s.session_id === AGY_ID)).toBe(false)
    const places = await desktop<{ places: Array<{ sessions?: Array<{ sessionId: string; agent: string }> }> }>('GET', '/v1/places')
    expect(places.body.places.flatMap(p => p.sessions ?? []).find(s => s.sessionId === AGY_ID)).toMatchObject({ agent: 'agy' })
  })

  it('开机只把先前开着的会话放进显式列表，SessionStart 接手后仍无 matter', async () => {
    const rows = async (query: string) => (await desktop<{ sessions: CliSessionRowT[] }>('GET', `/v1/cli/sessions${query}`)).body.sessions
    // 没认出来时把启动扫描自己说的话带出来:12-13 Windows 上红的那次,失败输出里看不出扫描是超时了、读不出来、还是根本没跑。
    await expect.poll(async () => (await rows('?unhooked=1')).find(s => s.session_id === presessionID)).toMatchObject({ status: 'idle', unhooked: true, pending: null })
      .catch((cause: unknown) => {
        const said = d.log().filter(line => line.includes('CLI_PRESESSION'))
        throw new Error(`启动扫描没有认出开机前就开着的会话。daemon 的 CLI_PRESESSION 日志:${said.length ? said.join(' | ') : '一行都没有(扫描没有报超时,也没有报读不出来)'}`, { cause })
      })
    expect((await rows('')).some(s => s.session_id === presessionID)).toBe(false)
    const say = await desktop('POST', '/v1/cli/session-say', { session_id: presessionID, text: '不能送进未接上的终端' })
    expect(say.body).toMatchObject({ ok: false, error: 'not_found' })
    expect((await desktop('POST', '/v1/cli/project-memory', { source: 'claude', session_id: presessionID, cwd: project }, 'trusted')).status).toBe(200)
    const connected = (await rows('')).find(s => s.session_id === presessionID)
    expect(connected).toMatchObject({ status: 'idle', pending: null })
    expect(connected).not.toHaveProperty('unhooked')
    const db = openSqlite(join(d.stateDir, 'wechat-cc.db'))
    try {
      expect(db.query("SELECT matter_id FROM matter_bindings WHERE surface='cli' AND surface_key=?").get(presessionID)).toBeNull()
      db.query('DELETE FROM cli_sessions WHERE session_id=?').run(presessionID)
    } finally { db.close() }
  })

  it('boot: every module came up ok, health is green, nothing tried to reach the internet', async () => {
    expect(await d.moduleProblems()).toEqual([])
    const h = await d.health()
    expect(h.ok).toBe(true)
    const notOk = h.subsystems.filter(s => s.state !== 'ok' && !(s.name in ALLOWED_NOT_OK)).map(s => `${s.name}=${s.state}${s.error ? ` (${s.error})` : ''}`)
    expect(notOk, '沙盒里有子系统没开:照真机开上(real-shaped.ts),或在 ALLOWED_NOT_OK 写清为什么').toEqual([])
    const names = new Set(h.subsystems.map(s => s.name))
    for (const m of MUST_BE_ON) expect(names.has(m), `${m} 不在 /v1/health.subsystems 里`).toBe(true)
    // 网络守护开着、走探测:探到的是本机替身,判安全
    await expect.poll(async () => (await d.health()).guard, { timeout: 10_000 }).toMatchObject({ enabled: true, safe: true, source: 'probe' })
    expect(d.internet.hits('/generate_204')).toBeGreaterThan(0)
    // 出门也能用:隧道连上替身中继、签了 challenge
    await expect.poll(() => d.phoneRelay.logins(), { timeout: 10_000 }).toBeGreaterThan(0)
    expect(unexpectedOutbound(d.fence.blocked())).toEqual([])
  })

  it('account: operator signs in, joins with the relay identity and signs out', async () => {
    const sessionPath = join(d.stateDir, 'account-session.json')
    expect((await desktop('GET', '/v1/account')).body).toEqual({ state: 'signed_out' })
    const login = await desktop('POST', '/v1/account/login')
    expect(login.status).toBe(200)
    expect(login.body).toMatchObject({ ok: true, status: { state: 'pending', userCode: FAKE_USER_CODE,
      verificationUri: d.internet.baseUrl + '/activate?code=' + FAKE_USER_CODE } })
    try {
      await expect.poll(async () => (await desktop('GET', '/v1/account')).body, { timeout: 5000 }).toEqual({
        state: 'signed_in', joined: true, email: FAKE_ACCOUNT_EMAIL, remoteEnabled: true,
      })
      expect(d.internet.hits('/v1/device/token')).toBe(1)
      expect(d.internet.hits('/v1/computers/join')).toBe(1)
      if (process.platform !== 'win32') expect(statSync(sessionPath).mode & 0o777).toBe(0o600)
      const persisted = readJsonFile<{ accessToken: string }>(sessionPath)
      const surfaces = JSON.stringify([await d.health(), d.log(), d.ilink.outbox()])
      for (const value of [FAKE_DEVICE_CODE, FAKE_REFRESH, FAKE_ACCOUNT_EMAIL, FAKE_ACCOUNT_ID, FAKE_USER_CODE, persisted.accessToken]) {
        expect(surfaces).not.toContain(value)
      }
    } finally {
      expect((await desktop('POST', '/v1/account/logout')).body).toEqual({ ok: true, status: { state: 'signed_out' } })
    }
    expect(d.internet.hits('/v1/logout')).toBe(1)
    expect(existsSync(sessionPath)).toBe(false)
    expect((await desktop('GET', '/v1/account')).body).toEqual({ state: 'signed_out' })
  })

  it('account: new phone joins through WeChat, activates its token, and loses access on revocation', async () => {
    await expect.poll(() => d.phoneRelay.controls().some(frame => 'join_cap' in frame)).toBe(true)
    const computerId = loadOrCreateRelayIdentity(d.stateDir).id
    const open: Awaited<ReturnType<typeof joinPhone>>[] = []
    const start = async (key?: ReturnType<typeof x25519KeyPair>) => {
      const phone = await joinPhone(d, computerId, key)
      open.push(phone)
      return phone
    }
    async function begin(accessToken = fakeAccountAccessToken(Date.now()), name = '新手机') {
      const phone = await start()
      const requestId = b64uEncode(crypto.getRandomValues(new Uint8Array(16)))
      phone.send({ type: 'begin', requestId, phoneName: name, accessToken })
      return { phone, requestId, first: await phone.next() }
    }
    const say = async (line: string, reply: string) => {
      const before = d.ilink.outbox().length
      d.sendText(d.owner, line)
      await d.waitForOutbound(rows => rows.slice(before).some(m => m.chatId === d.owner && m.text === reply))
    }
    const status = { method: 'GET' as const, path: '/set/api/state' }
    const devices = join(d.stateDir, 'settings-devices.json')
    const reservations = join(d.stateDir, 'phone-join-reservations.json')
    try {
      const noAccount = await begin()
      expect(noAccount.first).toMatchObject({ state: 'failed', error: 'join_unavailable' })
      expect(d.internet.hits('/.well-known/jwks.json')).toBe(0)

      expect((await desktop('POST', '/v1/account/login')).body.ok).toBe(true)
      // CI 上登录 → 加入的往返偶尔超过 poll 默认 1 秒(#1155 第一次 CI 就红在这);只放宽等待,断言不变
      await expect.poll(async () => (await desktop('GET', '/v1/account')).body, { timeout: 15_000 }).toMatchObject({ state: 'signed_in', joined: true })
      const other = await begin(fakeAccountAccessToken(Date.now(), { sub: 'u' + 'B'.repeat(24) }))
      expect(other.first).toMatchObject({ state: 'failed', error: 'unauthorized' })
      const expired = await begin(fakeAccountAccessToken(Date.now() - 901_000))
      expect(expired.first).toMatchObject({ state: 'failed', error: 'unauthorized' })

      const first = await begin()
      expect(first.first).toMatchObject({ state: 'pending', checkCode: expect.stringMatching(/^P[A-HJ-NP-Z2-9]{5}$/) })
      if (first.first.type !== 'status' || !first.first.checkCode) throw new Error('join pending status missing')
      const { checkCode, expiresAt } = first.first
      const wrongCode = checkCode.slice(0, -1) + (checkCode.endsWith('A') ? 'B' : 'A')
      const beforeGroup = d.ilink.outbox().length
      d.ilink.enqueueInbound({
        from_user_id: d.owner, session_id: 'fixture@chatroom', create_time_ms: Date.now(),
        message_type: 1, message_state: 2, context_token: 'ctx-owner-group',
        item_list: [{ type: 1, msg_id: 'join-group-approval', text_item: { text: '允许 ' + checkCode } }],
      })
      const afterGroup = await d.waitForOutbound(rows => rows.slice(beforeGroup).some(m =>
        m.chatId === d.owner && m.endpoint === 'sendmessage'))
      expect(afterGroup.slice(beforeGroup).some(m => m.text === '已允许连接 新手机')).toBe(false)
      await say('允许 ' + wrongCode, '码不对、请求已处理或已过期')
      expect(Object.values(readJsonObject(devices)).some(row => typeof row === 'object' && row !== null && 'pendingJoin' in row)).toBe(false)
      expect(existsSync(reservations)).toBe(false)
      await say('允许 ' + checkCode.toLowerCase(), '已允许连接 新手机')
      const offer = await first.phone.next()
      expect(offer).toMatchObject({ type: 'offer', requestId: first.requestId, expiresAt })
      if (offer.type !== 'offer') throw new Error('join offer missing')
      expect(deviceIdOf(offer.deviceToken)).toBe(offer.deviceId)
      expect(readJsonObject(devices)).not.toHaveProperty(offer.deviceToken)
      expect(readJsonFile<Record<string, { pendingJoin: unknown }>>(reservations)[offer.deviceToken]?.pendingJoin)
        .toEqual({ requestId: first.requestId, expiresAt })
      const premature = makeProtocolClient({ open: d.phoneRelay.openPhone, token: offer.deviceToken })
      try { await expect(premature.request(status)).rejects.toThrow('auth_failed') }
      finally { premature.close() }

      first.phone.close()
      const resumed = await start(first.phone.key)
      resumed.send({ type: 'resume', requestId: first.requestId, requestHash: offer.requestHash })
      expect(await resumed.next()).toEqual(offer)
      resumed.send({ type: 'received', requestId: first.requestId, requestHash: offer.requestHash, deviceId: offer.deviceId })
      expect(await resumed.next()).toEqual({ type: 'status', requestId: first.requestId, state: 'paired' })
      expect(readJsonFile<Record<string, object>>(devices)[offer.deviceToken]).toMatchObject({ id: offer.deviceId })
      expect(existsSync(reservations)).toBe(false)
      const regular = makeProtocolClient({ open: d.phoneRelay.openPhone, token: offer.deviceToken })
      try {
        expect((await regular.request(status)).status).toBe(200)
        const unpair = await regular.request({ method: 'POST', path: '/set/api/apply', body: JSON.stringify({ op: 'unpair_self' }) })
        expect(unpair.json()).toMatchObject({ ok: true })
        await expect(regular.request(status)).rejects.toThrow('auth_failed')
        expect(readJsonFile<Record<string, object>>(devices)).not.toHaveProperty(offer.deviceToken)
        const audit = await desktop('GET', '/v1/events/list?chat_id=' + encodeURIComponent(d.owner))
        expect(audit.status).toBe(200)
        expect(audit.body.events).toContainEqual(expect.objectContaining({ kind: 'config_changed', trigger: 'settings_panel' }))
      } finally { regular.close() }

      const waiting = await begin(undefined, '等待手机')
      expect(waiting.first).toMatchObject({ state: 'pending' })
      const third = await begin(undefined, '第三部手机')
      expect(third.first).toMatchObject({ state: 'pending' })
      const fourth = await begin(undefined, '第四部手机')
      expect(fourth.first).toMatchObject({ state: 'failed', error: 'rate_limited' })
      expect(d.query('SELECT request_id FROM phone_join_seen WHERE account_id = ?', FAKE_ACCOUNT_ID)).toHaveLength(3)
      expect(d.internet.hits('/.well-known/jwks.json')).toBe(1)

      const realNow = Date.now
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + 601_000)
      try {
        expect(await waiting.phone.next()).toMatchObject({ state: 'expired', error: 'expired' })
        expect(await third.phone.next()).toMatchObject({ state: 'expired', error: 'expired' })
        const decision = { requestId: waiting.requestId, decision: 'allow' }
        expect(await desktop('POST', '/v1/account/phone-joins/resolve', decision))
          .toEqual({ status: 410, body: { error: 'expired' } })
        const paired = makeProtocolClient({ open: d.phoneRelay.openPhone, token: NOTEBOOK_PHONE_TOKEN })
        try {
          const expired = await paired.request({ method: 'POST', path: '/v1/phone/joins/resolve', body: JSON.stringify(decision) })
          expect(expired.status).toBe(410)
          expect(expired.json()).toEqual({ error: 'expired' })
        } finally { paired.close() }
        if (waiting.first.type !== 'status') throw new Error('join pending status missing')
        await say('允许 ' + waiting.first.checkCode, '码不对、请求已处理或已过期')
      } finally { clock.mockRestore() }
      expect(JSON.stringify(d.log()).includes(offer.deviceToken)).toBe(false)
    } finally {
      for (const phone of open) phone.close()
      await desktop('POST', '/v1/account/logout')
    }
    expect(unexpectedOutbound(d.fence.blocked())).toEqual([])
  })

  it('the desk: 「现在」那一列的两个接口在整只 daemon 上读得出来(名单 + 地方)', async () => {
    // 这两条以前在真机上一直 503:名单一次向工作台要 500 件任务,真工作台一页最多 100 件、直接抛错;
    // 单元测试里的工作台替身不查上限,所以只有接上真工作台的整只 daemon 才看得到。
    const roster = await desktop<{ items?: unknown[]; version?: string; error?: string }>('GET', '/v1/roster')
    expect(roster.status, JSON.stringify(roster.body.error ?? null)).toBe(200)
    expect(Array.isArray(roster.body.items)).toBe(true)
    const places = await desktop<{ places?: unknown[]; version?: string; error?: string }>('GET', '/v1/places')
    expect(places.status, JSON.stringify(places.body.error ?? null)).toBe(200)
    expect(Array.isArray(places.body.places)).toBe(true)
  })

  it('owner sends text → the reply lands in the WeChat outbox', async () => {
    d.sendText(d.owner, '沙盒你好')
    const out = await d.waitForOutbound(m => texts(m, d.owner).some(t => t.includes('主人好,我在。')), 15_000)
    expect(texts(out, d.owner).filter(t => t.includes('主人好,我在。'))).toHaveLength(1)
  })

  it('deployment readiness identifies the source-mode daemon over the file-token health interface', async () => {
    const daemon = makeDaemonClient({ readApiInfo: () => readApiInfo(d.stateDir), fetch })
    expect(await daemon.deployReadiness()).toMatchObject({
      compiled: false, stateDir: d.stateDir, pid: expect.any(Number), parentPid: expect.any(Number), bootAt: expect.any(String),
      idle: expect.any(Boolean), guarded: true,
    })
  })

  it('memory: boot imported the memory files and facts.db into the main db, and the session prompt carries the owner\'s memory', () => {
    const rows = d.query<{ doc: string; n: number }>('SELECT doc, COUNT(*) AS n FROM memory_facts WHERE chat_id = ? GROUP BY doc', d.owner)
    const byDoc = Object.fromEntries(rows.map(r => [r.doc, r.n]))
    expect(byDoc.memory ?? 0).toBeGreaterThan(0)
    expect(byDoc.owner ?? 0).toBeGreaterThan(0)
    expect(d.query<{ n: number }>("SELECT COUNT(*) AS n FROM memory_facts WHERE doc = 'contact'")[0]!.n).toBe(7)   // facts.json 的 7 行
    expect(d.query<{ chat_id: string }>('SELECT chat_id FROM memory_import ORDER BY chat_id').map(r => r.chat_id)).toEqual(expect.arrayContaining([d.owner, d.guest]))
    expect(d.log().some(l => /\[FACTS_IMPORT\] imported facts\.db: \+7/.test(l))).toBe(true)
    // 上一条的会话起的时候,提示词是从表里读回来的:长期记忆(memory.md)和主人原话(owner.md)都在
    const prompt = JSON.stringify(spawnOptions.at(-1)?.systemPrompt ?? {})
    expect(prompt).toContain('在杭州做独立开发')
    expect(prompt).toContain('周三晚上固定打羽毛球')
    // 下一条场景要在记忆页上删掉的那一句,这时还在提示词里
    expect(prompt).toContain(RETRACTED)
  })

  it('T6: 快判超时退回索引，回合不拖慢，之后精确命中仍可用', async () => {
    const db = openSqlite(join(d.stateDir, 'wechat-cc.db')) as unknown as Db
    const threads = makeThreadsStore(db), configPath=join(d.stateDir,'agent-config.json')
    const config=readFileSync(configPath,'utf8')
    const ids:string[]=[]
    try {
      writeFileSync(configPath,JSON.stringify({...JSON.parse(config),turnJudgeProvider:'claude'}))
      for(const title of ['快判甲','快判乙']) {
        const id=await threads.create({chatId:d.owner,title,summary:'快判沙盒配色',facets:[],tags:[],private:true,episodes:[]});ids.push(id)
        await threads.addEntry({threadId:id,kind:'fact',line:'快判沙盒配色方案'})
      }
      const before=topicRoundDispatches, attempts=topicJudgeAttempts, start=Date.now()
      d.sendText(d.owner,'快判沙盒配色')
      await expect.poll(()=>topicRoundDispatches,{timeout:6000}).toBeGreaterThan(before)
      expect(topicJudgeAttempts).toBe(attempts+1)
      expect(Date.now()-start).toBeLessThan(3400)
      expect(d.query('SELECT * FROM topic_recall_refs WHERE thread_id=?',ids[0]!)).toHaveLength(0)
      d.sendText(d.owner,'快判甲后来怎么样了')
      await expect.poll(()=>d.query('SELECT * FROM topic_recall_refs WHERE thread_id=?',ids[0]!).length,{timeout:6000}).toBe(1)
    } finally {writeFileSync(configPath,config);for(const id of ids)db.query('DELETE FROM threads WHERE id=?').run(id);db.close()}
  })

  it('checkup: explicit owner trigger scores visible synthetic speech and preserves isolation', async () => {
    type View = import('@wechat-cc/protocol').CheckupView
    const before = await desktop<View>('GET', '/v1/checkup')
    expect(before.status).toBe(200)
    expect(before.body.target.provider).toBe('claude')
    expect(before.body.profile).toBeNull()
    expect(before.body.periodicProbe).toBe(false)
    expect((await desktop('GET', '/v1/checkup', undefined, 'trusted')).status).toBe(403)
    const personaPath=join(d.stateDir,'memory',d.owner,'persona.md')
    const priorPersona=existsSync(personaPath)?readFileSync(personaPath,'utf8'):null
    const privateCanary='CHECKUP_PRIVATE_MEMORY_TOPIC_693818'
    writeFileSync(personaPath,`名字：小禾\n称呼用户：阿青\n自称：小禾\n记忆：${privateCanary}`)
    const spawnsBefore=spawnOptions.length
    const estimate = await desktop<{ targetKey: string; requests: number }>('POST', '/v1/checkup/estimate', {})
    expect(estimate.status).toBe(200)
    expect(estimate.body.requests).toBe(56)
    expect((await desktop('POST', '/v1/checkup/run', { expectedTargetKey: estimate.body.targetKey }, 'trusted')).status).toBe(403)
    const started = await desktop<View>('POST', '/v1/checkup/run', { expectedTargetKey: estimate.body.targetKey })
    expect(started.status).toBe(202)
    await expect.poll(async () => (await desktop<View>('GET', '/v1/checkup')).body.attempt?.status, { timeout: 15000 }).toBe('completed')
    const result = await desktop<View>('GET', '/v1/checkup')
    // The boundary fake says only "好的。" and never calls the fictional tools.
    // Its visible speech is evidence. Wrong content fails the relevant qualities;
    // lack of reply calls does not turn a completed interview into infrastructure failure.
    expect(result.body.profile).toMatchObject({memory:'weak',interview:{version:'interview-v3',qualities:{memory:{ratio:0}},business:{ratio:24/28}}})
    // This SDK boundary deliberately omits usage, so every 3 × 4096 reservation
    // stays charged. The short allowance is sized so all 28 questions still fit.
    expect(result.body.attempt).toMatchObject({status:'completed',completedRequests:28,totalRequests:28})
    expect(result.body.attempt?.errorCode).toBeUndefined()
    expect(result.body.profile?.interview?.qualities.stance.unmeasured).toBeUndefined()
    expect(readFileSync(join(d.stateDir,'checkup','observations.json'),'utf8')).toContain('好的。')
    const interviewSpawns=spawnOptions.slice(spawnsBefore).filter(o=>o.strictMcpConfig===true)
    expect(interviewSpawns).toHaveLength(28)
    expect(interviewSpawns.every(o=>Array.isArray(o.allowedTools)&&o.allowedTools.includes('mcp__wechat__delegate'))).toBe(true)
    expect(interviewSpawns.every(o=>(o.env as Record<string,unknown>|undefined)?.CLAUDE_CODE_MAX_OUTPUT_TOKENS==='4096')).toBe(true)
    const sent=JSON.stringify(interviewSpawns.map(o=>({system:o.systemPrompt,tools:o.tools,allowedTools:o.allowedTools,settings:o.settings})))
    expect(sent).toContain('小禾')
    for(const secret of [privateCanary,'在杭州做独立开发','周三晚上固定打羽毛球',d.stateDir])expect(sent).not.toContain(secret)
    if(priorPersona===null)rmSync(personaPath);else writeFileSync(personaPath,priorPersona)
    expect(result.body.periodicProbe).toBe(false)
    expect(existsSync(join(d.stateDir, 'checkup', 'profiles.json'))).toBe(true)
    expect(unexpectedOutbound(d.fence.blocked())).toEqual([])
  })

  it('T4: recall opens a private bubble; successful sleep closes it except for owner-visible running matters', async () => {
    const db = openSqlite(join(d.stateDir, 'wechat-cc.db')) as unknown as Db
    const threads = makeThreadsStore(db)
    const id = await threads.create({ chatId: d.owner, title: '沙盒备份服务器', summary: '每天检查备份', facets: ['task'], tags: [], private: true, episodes: [] })
    await threads.addEntry({ threadId: id, kind: 'decision', line: '备份必须每日核验' })
    try {
      d.sendText(d.owner, '沙盒备份服务器后来怎么样了')
      await expect.poll(() => d.query<{ state: string }>('SELECT state FROM topic_bubbles WHERE thread_id=?', id)[0]?.state, { timeout: 15000 }).toBe('open')
      await expect.poll(() => d.query('SELECT * FROM topic_recall_refs WHERE thread_id=?', id).length, { timeout: 5000 }).toBe(1)
      const visible = await desktop<{ topics: Array<{ id: string }> }>('GET', '/v1/memory/topics')
      expect(visible.status).toBe(200)
      expect(visible.body.topics.map(t => t.id)).toContain(id)
      for (const path of ['/v1/memory/topics', `/v1/memory/topics/detail?id=${id}`, '/v1/subscribe/topics?wait_ms=0']) {
        const denied = await desktop('GET', path, undefined, 'trusted')
        expect(denied.status).toBe(403)
        expect(JSON.stringify(denied.body)).not.toContain('沙盒备份服务器')
      }
      // 轮可能还在收尾;等待它结束再开始一次真正成功的记忆整理。
      await expect.poll(() => d.query("SELECT id FROM matter_turns WHERE status='running'").length, { timeout: 15000 }).toBe(0)
      const sleep = await desktop<{ result: { status: string } }>('POST', '/v1/memory/nightly/run', {}, 'trusted')
      expect(sleep.status).toBe(200)
      expect(sleep.body.result.status).toBe('written')
      await expect.poll(() => d.query<{ state: string }>('SELECT state FROM topic_bubbles WHERE thread_id=?', id)[0]?.state).toBe('closed')
      const m = makeMatterStore(db).create({ kind: 'task', title: '核验备份', ownerChatId: d.owner })
      db.query('INSERT INTO matter_topics(matter_id,thread_id,attached_ts) VALUES(?,?,?)').run(m.id, id, new Date().toISOString())
      const log = makeMatterLog(db), turn = log.startTurn({ matterId: m.id, executor: 'sandbox' })
      expect(d.query<{ state: string }>('SELECT state FROM topic_bubbles WHERE thread_id=?', id)[0]?.state).toBe('open')
      const next = await desktop<{ result: { status: string; reason?: string } }>('POST', '/v1/memory/nightly/run', {}, 'trusted')
      expect(next.status).toBe(200)
      expect(['written', 'skipped']).toContain(next.body.result.status)
      if (next.body.result.status === 'skipped') expect(next.body.result.reason).toBe('no_new_material')
      expect(d.query<{ state: string }>('SELECT state FROM topic_bubbles WHERE thread_id=?', id)[0]?.state).toBe('open')
      log.finishTurn(turn.id, { status: 'completed', matterState: 'done' })
      expect(d.query<{ state: string }>('SELECT state FROM topic_bubbles WHERE thread_id=?', id)[0]?.state).toBe('open')
      await desktop('POST', '/v1/memory/nightly/run', {}, 'trusted')
      expect(d.query<{ state: string }>('SELECT state FROM topic_bubbles WHERE thread_id=?', id)[0]?.state).toBe('closed')
    } finally { db.close() }
  })

  it('memory edit: the owner deletes a line on the desktop memory page ⇒ the row is retracted, memory.md is re-exported without it, it shows up under 收回的话', async () => {
    type View = { ok: boolean; baseHash: string; lines: Array<{ text: string; lineKey?: string; assertionId?: string }> }
    const view = await desktop<View>('POST', '/v1/memory/view', { path: 'memory.md' })
    expect(view.status).toBe(200)
    expect(view.body.lines.map(l => l.text)).toContain(RETRACTED)
    const kept = view.body.lines.filter(l => l.text !== RETRACTED).map(l => ({ text: l.text, ...(l.lineKey ? { lineKey: l.lineKey } : {}), ...(l.assertionId ? { assertionId: l.assertionId } : {}) }))
    const edit = await desktop<{ ok: boolean; corrections?: Array<{ text: string }> }>('POST', '/v1/memory/edit', { path: 'memory.md', baseHash: view.body.baseHash, lines: kept })
    expect(edit.status).toBe(200)
    expect(edit.body).toMatchObject({ ok: true })
    expect(edit.body.corrections?.map(c => c.text)).toEqual([RETRACTED])

    // 主库:那一行收回了,不再有生效的同一句
    const rows = d.query<{ status: string }>('SELECT status FROM memory_facts WHERE chat_id = ? AND doc = ? AND text = ?', d.owner, 'memory', RETRACTED)
    expect(rows.length).toBeGreaterThan(0)
    expect(rows.filter(r => r.status === 'active')).toEqual([])
    // 磁盘上的 memory.md 是从表导出的:那句没了,别的还在
    const md = readFileSync(join(d.stateDir, 'memory', d.owner, 'memory.md'), 'utf8')
    expect(md).not.toContain(RETRACTED)
    expect(md).toContain('在杭州做独立开发')
    // 记忆页「收回的话」里有它(能恢复);再打开记忆页,那一行不在了
    const retractions = await desktop<{ ok: boolean; items: Array<{ text: string }> }>('GET', '/v1/memory/retractions')
    expect(retractions.body.items.map(i => i.text)).toContain(RETRACTED)
    expect((await desktop<View>('POST', '/v1/memory/view', { path: 'memory.md' })).body.lines.map(l => l.text)).not.toContain(RETRACTED)
  })

  it('permission card: owner switches to Codex, a gated command sends a card, owner replies "y" and the command proceeds', async () => {
    d.sendText(d.owner, '/codex')
    await d.waitForOutbound(m => texts(m, d.owner).some(t => t.includes('只由 Codex 来答')), 10_000)
    d.sendText(d.owner, '把 build 删了')
    const card = await d.waitForOutbound(m => texts(m, d.owner).some(isCard), 15_000)
    expect(texts(card, d.owner).find(isCard)).toContain('rm -rf build')
    expect(codexDecision).toBeUndefined()
    const daemon = makeDaemonClient({ readApiInfo: () => readApiInfo(d.stateDir), fetch })
    expect(await daemon.deployReadiness()).toMatchObject({ idle: false })
    d.sendText(d.owner, 'y')
    await d.waitForOutbound(m => texts(m, d.owner).some(t => t.includes('删好了。')), 15_000)
    expect(codexDecision).toBe('accept')
    // 新起的 Codex 会话(开发者指令槽)现读记忆:上一条在记忆页删掉的那句不在,别的长期记忆在 —— 「记忆改了算数」到了提示词这一头
    const instructions = String(codexThreads.at(-1)?.developerInstructions ?? '')
    expect(instructions).toContain('在杭州做独立开发')
    expect(instructions).not.toContain(RETRACTED)
  })

  it('permission rules: a rule in permission-rules.json lets a command through without a card and says so in one line; a red line (git push) still asks even though a rule allows git', async () => {
    d.sendText(d.owner, '列一下目录')
    const out = await d.waitForOutbound(m => texts(m, d.owner).some(t => t.includes('按规则')), 15_000)
    expect(decisions.get('ls')).toBe('accept')
    expect(texts(out, d.owner).find(t => t.includes('按规则'))).toBe('按规则「列目录不用问」放行了 ls')
    expect(texts(out, d.owner).some(t => t.includes('列好了。'))).toBe(true)
    expect(texts(out, d.owner).filter(isCard)).toHaveLength(1)   // 只有上一条 rm -rf build 那张

    d.sendText(d.owner, '推一下')
    const card = await d.waitForOutbound(m => texts(m, d.owner).filter(isCard).length === 2, 15_000)
    expect(texts(card, d.owner).filter(isCard).at(-1)).toContain('git push origin main')
    expect(decisions.has('git push origin main')).toBe(false)
    d.sendText(d.owner, 'n')
    await d.waitForOutbound(m => texts(m, d.owner).some(t => t.includes('推不了,被拒了。')), 15_000)
    expect(decisions.get('git push origin main')).toBe('decline')
    expect(texts(d.ilink.outbox(), d.owner).filter(t => t.includes('按规则'))).toHaveLength(1)
  })

  // win32 不跑:Codex 当工作台执行者在 Windows 上开头就拒绝(src/adapters/executors/codex/codex-app-server.ts,进程树清理未验证),
  // 跟 vitest.config.ts 里工作台 Codex 测试的 win32 排除同一个理由;Windows 上派活这条路要等 Windows 工作台单独立项。
  it.skipIf(process.platform === 'win32')('workbench from WeChat: owner picks a project, hands a task to Codex, the executor edits a file, the owner is told it is done and 「改动」/ the review route show the change', async () => {
    d.sendText(d.owner, '任务 项目')
    const list = await d.waitForOutbound(m => texts(m, d.owner).some(t => t.includes('选择要工作的项目')), 15_000)
    const listing = texts(list, d.owner).find(t => t.includes('选择要工作的项目'))!
    expect(listing).toContain(project)
    const projectId = listing.match(/demo · (p-[a-f0-9]{20})/)?.[1]
    expect(projectId).toBeTruthy()

    d.sendText(d.owner, `任务 新建 ${projectId} 用 @codex 写一份笔记`)
    const ack = await d.waitForOutbound(m => texts(m, d.owner).some(t => t.startsWith('已接下这件事')), 15_000)
    const taskId = texts(ack, d.owner).find(t => t.startsWith('已接下这件事'))!.match(/已接下这件事 · ([a-f0-9]{8})/)?.[1]
    expect(taskId).toBeTruthy()

    // 这一轮答完了:桌面看到的任务是「已答复」(Codex 的会话留着,等主人接着说),执行者真的把文件写进了项目
    await expect.poll(async () => (await desktop<{ task: { phase: string } }>('GET', `/v1/workbench/task?id=${taskId}`)).body.task.phase, { timeout: 30_000 }).toBe('replied')
    expect(readFileSync(join(project, 'NOTE.md'), 'utf8')).toBe('第一行\n第二行\n')
    // T5d: real boot wiring projects the originating owner message and MatterLog result on the shared operator route.
    expect((await desktop('GET','/v1/protocol/capabilities')).body).toEqual({routes:'v1',topics:'v1'})
    type Work={references:Array<{id:string;matterId:string;messageId:string;kind:string}>;results:Array<{id:string;matterId:string;text:string}>}
    await expect.poll(async()=> (await desktop<Work>('GET','/v1/matter/owner-chat/work')).body.results.find(r=>r.matterId===taskId)?.text,{timeout:15_000}).toContain('写好了 NOTE.md。')
    const work=(await desktop<Work>('GET','/v1/matter/owner-chat/work')).body
    const reference=work.references.find(r=>r.matterId===taskId)!
    expect(reference).toMatchObject({id:`work:${taskId}`,kind:'task',messageId:expect.any(String)})
    const original=await desktop<{messages:Array<{messageId:string;text:string}>}>('GET',`/v1/matter/owner-chat/window?anchor=${encodeURIComponent(reference.messageId)}`)
    expect(original.status).toBe(200)
    expect(original.body.messages.find(m=>m.messageId===reference.messageId)?.text).toContain('写一份笔记')
    expect(new Set(work.results.map(r=>r.id)).size).toBe(work.results.length)

    // Same real daemon wiring as the desktop pet; selecting it remains read-only.
    expect((await desktop('GET','/v1/companion/pet')).status).toBe(403) // operator scope intentionally excludes this trusted read
    const pet = await desktop<{activities:Array<{taskId:string;title:string;phase:string}>}>('GET','/v1/companion/pet',undefined,'trusted')
    expect(pet.status).toBe(200)
    expect(pet.body.activities).toEqual(expect.arrayContaining([expect.objectContaining({taskId,phase:'replied'})]))
    expect(pet.body.activities.find(item=>item.taskId===taskId)?.title).toContain('写一份笔记')
    // 桌宠订的 presence 主题(S5)是同一份:处境 + 在做什么一起来;since 对不上(还没订过)⇒ 马上回
    const topic = await desktop<{cursor:number;presence:{presence:string}|null;pet:{activities:Array<{taskId:string;phase:string}>}|null}>('GET','/v1/subscribe/presence?since=0&wait_ms=20000',undefined,'trusted')
    expect(topic.status).toBe(200)
    expect(topic.body.presence).not.toBeNull()
    expect(topic.body.pet?.activities).toEqual(expect.arrayContaining([expect.objectContaining({taskId,phase:'replied'})]))
    // 给主人的回报(微信里派的活,回报回到微信):进了回报发件箱,带着答复正文。主人刚在这件事上说过话,回报故意晚一分钟再发
    // (report.ts 的 shouldDisturb),所以这里看发件箱那一行,不等它真发出去
    await expect.poll(() => d.query<{ text: string }>('SELECT text FROM matter_report_outbox WHERE matter_id = ?', taskId!).map(r => r.text), { timeout: 15_000 })
      .toEqual([expect.stringContaining('已答复')])
    expect(d.query<{ text: string }>('SELECT text FROM matter_report_outbox WHERE matter_id = ?', taskId!)[0]!.text).toContain('写好了 NOTE.md。')
    // 没有「需要处理 / 已中断」那种通知
    expect(texts(d.ilink.outbox(), d.owner).filter(t => t.includes(`· ${taskId}`) && /需要处理|已中断/.test(t))).toEqual([])

    // 微信里「任务 <编号> 改动」:改了哪个文件
    d.sendText(d.owner, `任务 ${taskId} 改动`)
    const isChanges = (t: string) => t.startsWith(`任务 ${taskId}`) && t.includes('NOTE.md')
    const changes = await d.waitForOutbound(m => texts(m, d.owner).some(isChanges), 15_000)
    expect(texts(changes, d.owner).find(isChanges)).toContain('新建')
    // 桌面的审阅路由:同一份快照里有 NOTE.md
    const review = await desktop<{ reviews: Array<{ files?: Array<{ path: string }> }> }>('GET', `/v1/workbench/review?id=${taskId}`)
    expect(review.status).toBe(200)
    expect(review.body.reviews.flatMap(r => r.files ?? []).map(f => f.path)).toContain('NOTE.md')
  })

  it.skipIf(process.platform==='win32')('compares two independently executed versions, merges the owner choice and resumes the approved relay',async({onTestFinished})=>{
    const repo=realpathSync(mkdtempSync(join(homedir(),'wechat-cc-sandbox-parallel-')))
    onTestFinished(()=>removeTempDir(repo))
    const inRepo=(...args:string[])=>execFileSync('git',['-c','user.email=sandbox@example.invalid','-c','user.name=sandbox',...args],{cwd:repo,stdio:'pipe'})
    inRepo('init','-q','-b','main')
    writeFileSync(join(repo,'README.md'),'parallel sandbox\n')
    inRepo('add','.');inRepo('commit','-qm','baseline')
    expect((await desktop('POST','/v1/workbench/project',{path:repo,name:'parallel-sandbox',providerId:'codex'})).status).toBe(200)
    d.sendText(d.owner,parallelPrompt)
    type Pending={items:{hash:string;prompt:string}[]}
    const pending=async()=> (await desktop<Pending>('GET','/v1/permissions/pending')).body.items.find(card=>card.prompt.includes(parallelTitle))
    await expect.poll(pending,{timeout:15_000}).toMatchObject({prompt:expect.stringContaining('并行 2 位')})
    expect((await desktop('POST','/v1/permissions/resolve',{hash:(await pending())!.hash,decision:'allow'})).status).toBe(200)
    await expect.poll(()=>parallelPlanStatus,{timeout:20_000}).toBe(202)
    const id=d.query<{id:string}>('SELECT id FROM workbench_tasks WHERE title=? AND id IN (SELECT matter_id FROM matter_plans)',parallelTitle)[0]!.id
    const outbox=()=>d.query<{text:string}>('SELECT text FROM matter_report_outbox WHERE matter_id=?',id).find(row=>row.text.includes('并行对照'))?.text
    await expect.poll(outbox,{timeout:30_000}).toContain('parallel-claude.txt')
    expect(outbox()).toContain('parallel-codex.txt')
    expect(outbox()).toContain('+1 / −0 行')
    const detail=MatterDetail.parse((await desktop('GET',`/v1/matter?id=${id}`)).body)
    const outcomes=d.query<{executor:string;error:string|null;result:string|null}>(`SELECT c.executor,t.error,c.result
      FROM matter_plan_candidates c LEFT JOIN workbench_tasks t ON t.id=c.task_id WHERE c.matter_id=? ORDER BY c.ordinal`,id)
    const replies=d.query(`SELECT c.executor,i.turn_id AS turn,json_extract(i.payload_json,'$.text') AS text
      FROM matter_plan_candidates c JOIN matter_items i ON i.matter_id=c.task_id AND i.kind='agent_message' WHERE c.matter_id=?`,id)
    expect(detail.parallelGroups?.[0]?.members.map(m=>m.status),JSON.stringify({outcomes,replies})).toEqual(['completed','completed'])
    expect(existsSync(join(repo,'parallel-claude.txt'))).toBe(false)
    expect(d.query<{state:string}>('SELECT state FROM matter_plan_legs WHERE matter_id=? AND position=2',id)[0]?.state).toBe('pending')
    const chosen=detail.parallelGroups![0]!.members.find(member=>member.executor==='claude')!
    d.sendText(d.owner,`用 Claude 那版 任务 ${chosen.taskId}`)
    await expect.poll(()=>d.query<{state:string}>('SELECT state FROM matter_plans WHERE matter_id=?',id)[0]?.state,{timeout:30_000}).toBe('done')
    expect(readFileSync(join(repo,'parallel-claude.txt'),'utf8')).toBe('claude candidate\n')
    expect(existsSync(join(repo,'parallel-codex.txt'))).toBe(false)
    expect(existsSync(join(parallelFakeWorktree('codex'),'parallel-codex.txt'))).toBe(true)
    for(const taskId of detail.parallelGroups![0]!.members.flatMap(m=>m.taskId?[m.taskId]:[])){
      const current=await desktop<{runId?:string}>('GET',`/v1/workbench/task?id=${taskId}`)
      if(current.body.runId)await desktop('POST','/v1/workbench/cancel',{id:taskId})
    }
  })

  it('reads and confirms notebook replies through the operator routes', async () => {
    expect(await desktop('GET', '/v1/notebook/unseen')).toEqual({
      status: 200, body: { ok: true, unseen: false, day: null },
    })
    expect(await desktop('POST', '/v1/notebook/seen', { ids: ['missing'] })).toEqual({
      status: 200, body: { ok: true },
    })
  })

  it('keeps a notebook reply unseen after a paired phone has confirmed another reply', async () => {
    await expect.poll(() => d.phoneRelay.logins(), { timeout: 10_000 }).toBeGreaterThan(0)
    const phone = makeProtocolClient({ open: d.phoneRelay.openPhone, token: NOTEBOOK_PHONE_TOKEN })
    const path = '/v1/notebook'
    const confirm = async (id: string) => {
      const response = await phone.request({ method: 'POST', path: `${path}/seen`, body: JSON.stringify({ ids: [id] }) })
      expect(response.status).toBe(200)
      expect(response.json()).toEqual({ ok: true })
    }
    const unseen = async () => {
      const response = await phone.request({ method: 'GET', path: `${path}/unseen` })
      expect(response.status).toBe(200)
      return response.json<{ unseen: boolean }>().unseen
    }
    try {
      expect(await unseen()).toBe(false)
      const db = openSqlite(join(d.stateDir, 'wechat-cc.db')) as unknown as Db
      const { first, second } = (() => {
        try {
          const store = makeNotebookStore(db)
          const { font, ink, reason } = DEFAULT_OPENING
          store.set('pen', { font, ink, reason })
          const now = Date.now()
          const owner = store.append({ author: 'owner', origin: 'app', body: 'fixture', createdAt: now, refId: null, clientId: null })
          const reply = (createdAt: number) => store.append({
            author: 'cc', origin: 'desktop', body: 'fixture', createdAt, refId: owner.id, clientId: null,
          }).id
          return { first: reply(now + 1), second: reply(now + 2) }
        } finally { db.close() }
      })()
      await confirm(first)
      expect(await unseen()).toBe(true)
      const page = await phone.request({ method: 'GET', path })
      expect(page.status).toBe(200)
      expect(page.json<NotebookPageResponseT>().entries.some(entry => entry.id === second)).toBe(true)
      expect(await unseen()).toBe(true)
      await confirm(second)
      expect(await unseen()).toBe(false)
    } finally { phone.close() }
  })

  it('operator GET sweep: registered reads respond on the full daemon', async () => {
    const missingId = '00000000'
    const missingUuid = '00000000-0000-4000-8000-000000000000'
    const taskId = d.query<{ id: string }>('SELECT id FROM workbench_tasks WHERE owner_chat_id = ? ORDER BY created_at LIMIT 1', d.owner)[0]?.id ?? missingId
    const topicId = d.query<{ id: string }>('SELECT id FROM threads WHERE chat_id = ? ORDER BY id LIMIT 1', d.owner)[0]?.id ?? 'sandbox-missing-topic'
    const chat = encodeURIComponent(d.owner)
    const task = `id=${taskId}`
    const artifact = `${task}&artifactId=${missingUuid}`
    const receipt = `requestId=${missingUuid}`
    // 对真实独立工作区做回退预览会写检查点，用不存在的任务在那一步之前返回。
    const rewind = `id=${missingId}&artifactId=${missingUuid}&to=start`
    const samples: Record<string, string | { path: string }> = {
      '/v1/matter': `id=${missingId}`, // 读存在的事项会记「桌面看过」
      '/v1/matter/owner-chat/file': 'id=sandbox-missing-message&i=0',
      '/v1/matter/owner-chat/search': 'q=' + encodeURIComponent('沙盒你好'),
      '/v1/terminal/search': 'q=' + encodeURIComponent('蓝色风筝'),
      '/v1/matter/notes': `matter=${taskId}`,
      '/v1/matter/artifact': artifact,
      '/v1/matter/permission-script': `${task}&requestId=${missingUuid}&path=README.md&sha256=${'0'.repeat(64)}&offset=0`,
      '/v1/matter/create-receipt': receipt,
      '/v1/matter/rewind': rewind,
      '/v1/matter/changes': task,
      '/v1/matter/shares': `matter=${taskId}`,
      '/v1/matter/talk': `matter=${taskId}`,
      '/v1/workbench/entry-receipt': receipt,
      '/v1/workbench/models': `providerId=claude&path=${encodeURIComponent(project)}`,
      '/v1/workbench/attachment': `taskId=${taskId}&id=${missingUuid}`,
      '/v1/workbench/sessions': `providerId=claude&cwd=${encodeURIComponent(project)}`,
      '/v1/workbench/session': `key=${encodeNativeHistoryKey('claude', missingUuid)}`,
      '/v1/workbench/task': `${task}&since_cursor=0&wait_ms=0`, // 不挂起，也不记「桌面看过」
      '/v1/workbench/artifact': artifact,
      '/v1/workbench/review': task,
      '/v1/workbench/rewind-preview': rewind,
      '/v1/workbench/handoff': `taskId=${taskId}&handoffId=${missingUuid}`,
      '/v1/memory/topics/detail': `id=${encodeURIComponent(topicId)}`,
      '/v1/subscribe/topics': 'wait_ms=0',
      '/v1/self-change/decision': 'hash=' + '0'.repeat(64),
      '/v1/memory/file': `user_id=${chat}&path=memory.md`,
      '/v1/observations/list': `chat_id=${chat}`,
      '/v1/milestones/list': `chat_id=${chat}`,
      '/v1/events/list': `chat_id=${chat}`,
      '/v1/dialogue/timeline': `chat_id=${chat}`,
      '/v1/dialogue/threads': `chat_id=${chat}`,
      '/v1/dialogue/thread': `id=${encodeURIComponent(topicId)}`,
      '/v1/dialogue/search': `chat_id=${chat}&q=${encodeURIComponent('沙盒你好')}`,
      '/v1/cli/activity': 'session_id=sandbox-missing-session',
    }
    const excluded: Record<string, string> = {
      '/v1/settings/link': '会启动 LAN 设置面板并轮换单活令牌。',
    }
    const allowedUnavailable: Record<string, { error: string; why: string }> = {}
    const KNOWN_FAILING: Record<string, { status: number; error: string; why: string }> = {}

    const paths = new Set(OPERATOR_GET_ROUTES.map(key => key.slice(4)))
    for (const path of Object.keys({ ...samples, ...excluded, ...allowedUnavailable, ...KNOWN_FAILING })) {
      expect(paths.has(path), `GET ${path}: 清理已不在 operator 路由表中的扫测登记`).toBe(true)
    }

    const failures: string[] = []
    for (const key of OPERATOR_GET_ROUTES) {
      const path = key.slice(4)
      if (excluded[path]) continue
      const sample = samples[path]
      const needsSample = `${key}: 给它补一个样例`
      if (!sample && (/[:*{}]/.test(path) || path.endsWith('/'))) {
        failures.push(needsSample)
        continue
      }
      const requestPath = typeof sample === 'string' ? `${path}?${sample}` : sample?.path ?? path
      const signal = AbortSignal.timeout(SWEEP_REQUEST_TIMEOUT_MS)
      let status: number | undefined
      try {
        const response = await desktopRequest('GET', requestPath, undefined, 'operator', signal)
        status = response.status
        // 读完整响应也受同一个截止时间约束，不把响应内容带进失败输出。
        const raw = await response.text()
        const body = response.headers.get('content-type')?.includes('application/json') && raw
          ? JSON.parse(raw) as { error?: unknown; method?: unknown; url?: unknown } | null : null
        const error = typeof body?.error === 'string' ? body.error : ''
        const result = `${key}: ${status}${error ? ` ${JSON.stringify(error)}` : ''}`
        // 分发器专门带 method 和 url。处理器查无回执等也可能用 404 not_found。
        const unmounted = status === 404 && error === 'not_found' && body?.method === 'GET' && typeof body.url === 'string'
        const expected = KNOWN_FAILING[path]
        const unavailable = allowedUnavailable[path]
        if (expected?.status === status && expected.error === error) continue
        if (status === 503 && unavailable?.error === error) continue
        if (expected || unavailable || unmounted || status >= 500) failures.push(result)
        // 老处理器有自己的参数校验，未登记查询 schema 时用空查询的拒绝来发现缺样例。
        if (!sample && (REQUEST_SCHEMAS[key]?.safeParse({}).success === false || status === 400 || status === 422)) {
          failures.push(`${result}。 ${needsSample}`)
        }
      } catch {
        failures.push(`${key}: ${status ?? '无状态码'} ${signal.aborted ? '超过 5 秒' : '请求或读取响应失败'}`)
      }
    }
    expect(failures).toEqual([])
  }, SWEEP_REQUEST_TIMEOUT_MS * (OPERATOR_GET_ROUTES.length + 1))

  it('lab map: 实验「把一件事画成图」的开关、读图、挪、梳理在整只 daemon 上走得通,关掉就没有', async () => {
    // 这四条接口(#1021–#1024)的单元测试都是手拼的 reader;名单和地方那两条就是这样带着 503 发过两版。
    type Places = { places?: { key: string; name: string }[]; labs?: { placeMap?: boolean }; error?: string }
    type MapBody = { items?: { id: string; kind: string; pin?: string }[]; outline?: { state?: string; canRun?: boolean; error?: string }; error?: string }
    const mapOf = (key: string, outline = false) => desktop<MapBody>('GET', `/v1/places/map?key=${encodeURIComponent(key)}${outline ? '&outline=1' : ''}`)
    // 主人在一个项目里开过一次终端会话。临时目录不算「地方」,所以用这份仓库自己的目录;只有一句话,不会推「完成了」。
    const session = 'sandbox-lab-map-session'
    const event = (kind: 'prompt' | 'session_end') => desktop('POST', '/v1/cli/event',
      { source: 'claude', kind, session_id: session, cwd: process.cwd(), machine: hostname(), idle_s: 0, ...(kind === 'prompt' ? { text: '沙盒里的一句话' } : {}) }, 'trusted')
    const before = new Set((await desktop<Places>('GET', '/v1/places')).body.places?.map(p => p.key))
    expect((await event('prompt')).status).toBe(200)

    // 关着:地方列表不带 labs,图的接口说实验没开
    const off = await desktop<Places>('GET', '/v1/places')
    expect(off.status, JSON.stringify(off.body.error ?? null)).toBe(200)
    expect(off.body.labs).toBeUndefined()
    const place = off.body.places?.find(p => !before.has(p.key))
    expect(place, '那次会话所在的项目应该成了一个地方(仓库放在临时目录下时不成立)').toBeTruthy()
    const key = place!.key
    expect([(await mapOf(key)).status, (await mapOf(key)).body.error]).toEqual([409, 'lab_off'])

    expect((await desktop('POST', '/v1/labs', { placeMap: true })).status).toBe(200)
    try {
      const on = await desktop<Places>('GET', '/v1/places')
      expect(on.body.labs).toEqual({ placeMap: true })
      const missing = await mapOf('sandbox-missing-place', true)
      expect([missing.status, missing.body.error]).toEqual([404, 'place_not_found'])

      const map = await mapOf(key, true)
      expect(map.status, JSON.stringify(map.body.error ?? null)).toBe(200)
      const item = map.body.items?.find(i => i.kind === 'session')
      expect(item, '那次终端会话应该在图上').toBeTruthy()
      expect(map.body.outline).toMatchObject({ state: 'none', canRun: true })

      // 挪到「没解决的」,再放回去
      expect((await desktop('POST', '/v1/places/map/pin', { key, itemId: item!.id, branch: 'open' })).status).toBe(200)
      expect((await mapOf(key)).body.items?.find(i => i.id === item!.id)?.pin).toBe('open')
      expect((await desktop('POST', '/v1/places/map/pin', { key, itemId: item!.id, branch: null })).status).toBe(200)
      expect((await mapOf(key)).body.items?.find(i => i.id === item!.id)?.pin).toBeUndefined()

      // 梳理:真的走到了私密通道上的模型替身。替身回的不是 JSON ⇒「这次没梳理出来」,当天还能再试;不碰外网
      const start = await desktop<{ ok?: boolean; state?: string; error?: string }>('POST', '/v1/places/map/outline', { key })
      expect([start.status, start.body.state]).toEqual([200, 'running'])
      await expect.poll(async () => (await mapOf(key, true)).body.outline?.state, { timeout: 15_000 }).not.toBe('running')
      expect((await mapOf(key, true)).body.outline).toMatchObject({ state: 'failed', error: 'bad_output', canRun: true })
      expect(unexpectedOutbound(d.fence.blocked())).toEqual([])
    } finally {
      expect((await desktop('POST', '/v1/labs', { placeMap: false })).status).toBe(200)
      await event('session_end')
    }
    const after = await desktop<Places>('GET', '/v1/places')
    expect(after.body.labs).toBeUndefined()
    expect((await mapOf(key)).status).toBe(409)
    expect((await desktop('POST', '/v1/places/map/pin', { key, itemId: 'x', branch: 'open' })).status).toBe(409)
    expect((await desktop('POST', '/v1/places/map/outline', { key })).status).toBe(409)
  })

  it('桌面能搜到真实目录中终端会话说过的一句', async () => {
    const session = 'sandbox-terminal-search'
    const event = (kind: 'prompt' | 'stop' | 'session_end', text?: string) => desktop('POST', '/v1/cli/event', {
      source: 'codex', kind, session_id: session, cwd: process.cwd(), machine: hostname(), idle_s: 0,
      ...(text ? { text } : {}),
    }, 'trusted')
    expect((await event('prompt')).status).toBe(200)
    try {
      expect((await event('stop', '沙盒索引中的蓝色风筝')).status).toBe(200)
      expect((await event('prompt')).status).toBe(200)
      expect((await event('stop', '沙盒索引中的橙色花盆')).status).toBe(200)
      const path = '/v1/terminal/search?q=' + encodeURIComponent('蓝色风筝')
      const result = await desktop<{ hits: Array<{ sessionId: string; placeKey?: string; who: string }> }>('GET', path)
      expect(result.status).toBe(200)
      expect(result.body.hits).toEqual([expect.objectContaining({ sessionId: session, placeKey: expect.stringMatching(/^p:/), who: 'said' })])
      expect((await desktop('GET', path, undefined, 'trusted')).status).toBe(403)
    } finally {
      expect((await event('session_end')).status).toBe(200)
    }
  })

  it('桌面小结设置与地方列表在整只 daemon 上接通', async () => {
    const session = 'sandbox-clean-desk-recap'
    const event = (kind: 'prompt' | 'session_end') => desktop('POST', '/v1/cli/event', {
      source: 'codex', kind, session_id: session, cwd: process.cwd(), machine: hostname(), idle_s: 0,
      ...(kind === 'prompt' ? { text: '沙盒里的画册样例' } : {}),
    }, 'trusted')
    expect((await event('prompt')).status).toBe(200)
    try {
      expect((await desktop('GET', '/v1/settings/recap')).body).toEqual({ ok: true, recap: true })
      expect((await desktop('POST', '/v1/settings/recap', { recap: false })).status).toBe(200)
      type Places = { places: { sessionIds: string[]; recap?: unknown }[] }
      const off = await desktop<Places>('GET', '/v1/places')
      expect(off.status).toBe(200)
      expect(off.body.places.some(place => place.sessionIds.includes(session))).toBe(true)
      expect(off.body.places.some(place => 'recap' in place)).toBe(false)
      expect((await desktop('POST', '/v1/settings/recap', { recap: true })).status).toBe(200)
      expect((await desktop<Places>('GET', '/v1/places')).status).toBe(200)
    } finally {
      await desktop('POST', '/v1/settings/recap', { recap: true })
      await event('session_end')
    }
  })

  it('self-change without a delivered WeChat card requires one lookup before approval', async () => {
    const prompt = 'Sandbox self-change approval'
    d.ilink.failSendMessage({ errcode: -2 })
    let opened: { code: string; hash: string }
    try {
      const result = await desktop<{ code: string; hash: string }>('POST', '/v1/self-change/ask', { prompt, timeoutMs: 60_000 })
      expect(result.status).toBe(200)
      opened = result.body
    } finally { d.ilink.succeedSendMessage() }
    const reply = `y ${opened.code}`
    const pending = async () => (await desktop<{ items: { hash: string }[] }>('GET', '/v1/permissions/pending'))
      .body.items.some(item => item.hash === opened.hash)
    d.sendText(d.owner, reply)
    await expect.poll(() => texts(d.ilink.outbox(), d.owner).some(text => text.includes(prompt) && text.includes(`看完回「y ${opened.code}」就批。`))).toBe(true)
    expect(await pending()).toBe(true)
    d.sendText(d.owner, reply)
    await expect.poll(pending).toBe(false)
    d.ilink.failSendMessage({ errcode: -2 })
    try {
      const result = await desktop<{ code: string; hash: string }>('POST', '/v1/self-change/ask', { prompt, timeoutMs: 60_000 })
      expect(result.status).toBe(200)
      opened = result.body
    } finally { d.ilink.succeedSendMessage() }
    d.sendText(d.owner, `n ${opened.code}`)
    await expect.poll(async () => (await desktop<{ decision: string }>('GET', `/v1/self-change/decision?hash=${opened.hash}`)).body.decision).toBe('deny')
  })

  it('terminal hook: a missed WeChat card is shown on first allow, and the hook sees the second allow', async () => {
    const session_id = 'sandbox-wechat-hook-approval'
    const command = 'printf sandbox-hook-fixture'
    const cwd = project
    const open = () => desktop<{ status: string; hash: string }>('POST', '/v1/cli/permission', {
      ...parsePermissionRequest('claude', { hook_event_name: 'PermissionRequest', session_id, cwd,
        tool_name: 'Bash', tool_input: { command } }), idle_s: 3600, machine: hostname(),
    }, 'trusted')
    const codeOf = async (hash: string) => (await desktop<{ items: { hash: string; code: string }[] }>(
      'GET', '/v1/permissions/pending')).body.items.find(item => item.hash === hash)?.code
    const hookStatus = (hash: string) => desktop<{ status: string }>('GET', `/v1/cli/permission?hash=${hash}`, undefined, 'trusted')
    const held = d.ilink.pauseNextSend(text => text.includes(command))
    try {
      const opened = await open()
      expect(opened.body.status).toBe('pending')
      await held.arrived
      const hash = opened.body.hash, code = await codeOf(hash)
      expect(code).toMatch(/^\d{2}$/)
      const send = (text: string) => d.sendText(d.owner, text, { contextToken: 'hook-approval-context' })
      send(`y ${code}`)
      await expect.poll(() => texts(d.ilink.outbox(), d.owner).some(text =>
        text.includes(command) && text.includes(`看完回「y ${code}」就批。`)), { timeout: 10_000 }).toBe(true)
      expect((await hookStatus(hash)).body.status).toBe('pending')
      held.release()
      send(`y ${code}`)
      await expect.poll(async () => (await hookStatus(hash)).body.status).toBe('allow')

      const second = await open()
      await expect.poll(() => codeOf(second.body.hash)).toMatch(/^\d{2}$/)
      const seenCode = await codeOf(second.body.hash)
      await expect.poll(() => texts(d.ilink.outbox(), d.owner).some(text => text.includes(command) && text.includes(`「y ${seenCode}」`))).toBe(true)
      send(`y ${seenCode}`)
      await expect.poll(async () => (await hookStatus(second.body.hash)).body.status).toBe('allow')

      const third = await open()
      await expect.poll(() => codeOf(third.body.hash)).toMatch(/^\d{2}$/)
      const denyCode = await codeOf(third.body.hash)
      send(`n ${denyCode}`)
      await expect.poll(async () => (await hookStatus(third.body.hash)).body.status).toBe('deny')
    } finally { held.release() }
  })

  it('carries a structured terminal hook approval to desktop and a paired phone', async () => {
    const phone = makeProtocolClient({ open: d.phoneRelay.openPhone, token: NOTEBOOK_PHONE_TOKEN })
    const session_id = 'sandbox-structured-approval'
    const cwd = join(project, 'preview')
    mkdirSync(cwd)
    const input = { file_path: join(cwd, 'sample.txt'), old_string: 'preview before\r\n', new_string: 'preview after\n'.repeat(30) }
    const req = parsePermissionRequest('claude', { hook_event_name: 'PermissionRequest', session_id, cwd, tool_name: 'Edit', tool_input: input })
    const post = await desktop<{ status: string }>('POST', '/v1/cli/permission', { ...req, idle_s: 3600, machine: hostname() }, 'trusted')
    try {
      expect(post.status).toBe(200)
      expect(post.body.status).toBe('pending')
      const path = '/v1/cli/sessions'
      const desk = await desktop<{ sessions: CliSessionRowT[] }>('GET', path)
      const mobile = await phone.request({ method: 'GET', path: path + '?session_id=' + session_id })
      expect([desk.status, mobile.status]).toEqual([200, 200])
      const verify = (sessions: CliSessionRowT[]) => {
        const row = CliSessionRow.parse(sessions.find(row => row.session_id === session_id))
        const pending = row.pending
        expect(pending?.display?.body.kind).toBe('edit')
        expect(pending?.cwd === cwd && pending?.truncated === true && pending?.display?.truncated !== true &&
          JSON.stringify(pending.display) === JSON.stringify(req?.display)).toBe(true)
      }
      verify(desk.body.sessions)
      verify(mobile.json<{ sessions: CliSessionRowT[] }>().sessions)
      const places = await desktop('GET', '/v1/places')
      expect(places.status).toBe(200)
      const waiting = PlacesResponse.parse(places.body).places.find(p => p.waiting?.sessionId === session_id)?.waiting
      expect(waiting).toMatchObject({ kind: 'terminal', tool: 'Edit', truncated: true })
      expect(waiting?.cwd === cwd && JSON.stringify(waiting.display) === JSON.stringify(req?.display)).toBe(true)
      expect((await desktop('GET', '/v1/places', undefined, 'trusted')).status).toBe(403)
      expect(d.log().some(line => line.includes(input.old_string.trim()) || line.includes(input.new_string.trim()))).toBe(false)
    } finally {
      await desktop('POST', '/v1/cli/decide', { session_id, decision: 'deny' })
      await desktop('POST', '/v1/cli/event', { source: 'claude', kind: 'session_end', session_id, cwd }, 'trusted')
      phone.close()
    }
  })

  it('小岛订的终端会话主题:终端事件一进来,挂着的订阅马上回;等批准的那一项带得出来;文件令牌读不到', async () => {
    type Topic = { cursor: number; sessions: CliSessionRowT[] }
    const session_id = 'sandbox-island-topic'
    const subscribe = (query = '') => desktop<Topic>('GET', `/v1/subscribe/terminal${query}`)
    const event = (kind: 'prompt' | 'session_end') => desktop('POST', '/v1/cli/event', { source: 'claude', kind, session_id, cwd: project, machine: hostname(), idle_s: 0 }, 'trusted')
    // 挂到这条会话变成想要的状态为止;每一次都挂 20 秒 —— 推送不灵的话第一次就超过下面的 5 秒。
    const until = async (from: Topic, status: string) => {
      const started = Date.now()
      let current = from
      while (current.sessions.find(row => row.session_id === session_id)?.status !== status && Date.now() - started < 5_000) {
        current = (await subscribe(`?since=${current.cursor}&wait_ms=20000`)).body
      }
      expect(Date.now() - started).toBeLessThan(5_000)
      return current
    }
    const first = await subscribe()
    expect(first.status).toBe(200)
    expect(first.body.sessions.some(row => row.session_id === session_id)).toBe(false)
    try {
      const parked = until(first.body, 'running')
      expect((await event('prompt')).status).toBe(200)
      const running = await parked
      expect(running.cursor).toBeGreaterThan(first.body.cursor)
      const req = parsePermissionRequest('claude', { hook_event_name: 'PermissionRequest', session_id, cwd: project, tool_name: 'Bash', tool_input: { command: 'printf island-topic' } })
      const asking = until(running, 'waiting')
      expect((await desktop('POST', '/v1/cli/permission', { ...req, idle_s: 3600, machine: hostname() }, 'trusted')).status).toBe(200)
      const row = CliSessionRow.parse((await asking).sessions.find(row => row.session_id === session_id))
      expect(row.pending?.tool).toBe('Bash')
      expect(row.pending?.summary).toContain('printf island-topic')
      // 没变就挂着:拿着最新的 cursor、只等 300 毫秒,回来的还是同一个数,而且是挂满了才回的。
      // 「等你」之后这一行还会再变一次:微信里那张卡发出去才有两位数的回复码(pending.reply_code),比登记晚一拍。
      // 本机上晚 30 毫秒,Windows 的 CI 上能晚到落进这 300 毫秒里(2026-12-14 红过:cursor 多了 1)。
      // 所以先等到它不再变,再断言;一直在变是另一回事,5 秒封顶。
      let latest = (await subscribe()).body
      let hung = 0
      const settleBy = Date.now() + 5_000
      for (;;) {
        const asked = Date.now()
        const next = (await subscribe(`?since=${latest.cursor}&wait_ms=300`)).body
        hung = Date.now() - asked
        if (next.cursor === latest.cursor) break
        expect(Date.now()).toBeLessThan(settleBy)
        latest = next
      }
      expect(hung).toBeGreaterThanOrEqual(250)
      expect((await desktop('GET', '/v1/subscribe/terminal', undefined, 'trusted')).status).toBe(403)
    } finally {
      await desktop('POST', '/v1/cli/decide', { session_id, decision: 'deny' })
      await event('session_end')
    }
  })

  const askAboutPrivateCard = async (question: string, card: string, evidence: string[]) => {
    d.sendText(d.owner, question, { quote: card })
    await expect.poll(() => Boolean(privateCardFollowUps.get(question)), { timeout: 15_000 }).toBe(true)
    const modelPrompt = privateCardFollowUps.get(question)!
    for (const item of evidence) expect(modelPrompt.includes(item)).toBe(false)
    expect(/<quote type="text">（引用了一张待批卡 · 〔请求 [a-f0-9]{16}〕）<\/quote>/.test(modelPrompt)).toBe(true)
  }

  it.each(['command', 'edit'])('ordinary chat summarizes a terminal %s approval quote', async kind => {
    const [command, before, after] = ['printf offline-terminal-quote', 'offline-edit-before', 'offline-edit-after']
    const question = kind === 'command' ? '引用终端命令审批，请解释一下。' : '引用终端改动审批，请解释一下。'
    const req = kind === 'command'
      ? { tool_name: 'Bash', tool_input: { command }, evidence: [command] }
      : { tool_name: 'Edit', tool_input: { file_path: join(project, 'quote-fixture.txt'), old_string: before, new_string: after }, evidence: [before, after] }
    const session_id = `offline-terminal-quote-${kind}`
    const parsed = parsePermissionRequest('claude', { hook_event_name: 'PermissionRequest', session_id, cwd: project, tool_name: req.tool_name, tool_input: req.tool_input })
    try {
      expect((await desktop('POST', '/v1/cli/permission', { ...parsed, idle_s: 3600, machine: hostname() }, 'trusted')).status).toBe(200)
      const isCard = (text: string) => req.evidence.every(item => text.includes(item))
      const wire = await d.waitForOutbound(messages => texts(messages, d.owner).some(isCard), 10_000)
      await askAboutPrivateCard(question, texts(wire, d.owner).find(isCard)!, req.evidence)
    } finally {
      await desktop('POST', '/v1/cli/decide', { session_id, decision: 'deny' })
      await desktop('POST', '/v1/cli/event', { source: 'claude', kind: 'session_end', session_id, cwd: project }, 'trusted')
    }
  })

  it('ordinary chat summarizes a self-change decision quote', async () => {
    const change = 'offline-self-change-details'
    const opened = await desktop<{ code: string; delivered: boolean }>('POST', '/v1/self-change/ask', {
      prompt: `离线自改决策\n${change}`, timeoutMs: 60_000,
    })
    expect(opened.body.delivered).toBe(true)
    try {
      const card = texts(d.ilink.outbox(), d.owner).find(text => text.includes(change))!
      await askAboutPrivateCard('引用自改审批，请解释一下。', card, [change])
    } finally {
      d.sendText(d.owner, `n ${opened.body.code}`)
    }
  })

  it('会话结束后地方仍列出它，原话可从存下的步翻阅', async () => {
    const session_id = 'sandbox-ended-history'
    const event = (kind: 'prompt' | 'stop' | 'session_end', text?: string) =>
      desktop('POST', '/v1/cli/event', { source: 'claude', kind, session_id, cwd: process.cwd(),
        machine: hostname(), idle_s: 0, ...(text ? { text } : {}) }, 'trusted')
    const replies = ['沙盒历史一', '沙盒历史二', '沙盒历史三']
    for (const reply of replies) {
      expect((await event('prompt')).status).toBe(200)
      expect((await event('stop', reply)).status).toBe(200)
    }
    expect((await event('session_end')).status).toBe(200)
    const places = await desktop<import('@wechat-cc/protocol').PlacesResponseT>('GET', '/v1/places')
    expect(places.status).toBe(200)
    const archived = places.body.places.flatMap(place => place.sessions ?? []).find(s => s.sessionId === session_id)
    expect(archived?.status).toBe('done')
    expect(typeof archived?.endedAt).toBe('number')
    const roster = await desktop<import('@wechat-cc/protocol').RosterResponseT>('GET', '/v1/roster')
    expect(roster.status).toBe(200)
    expect(roster.body.items.some(item => item.terminal?.sessionId === session_id)).toBe(false)
    const activity = await desktop<import('@wechat-cc/protocol').CliActivityPageT>('GET', '/v1/cli/activity?full=1&session_id=' + session_id)
    expect(activity.status).toBe(200)
    expect(activity.body.items.filter(item => item.kind === 'said').map(item => item.text).join() === replies.join()).toBe(true)
    expect((await desktop('POST', '/v1/cli/session-say', { session_id, text: '样例' })).status).toBe(409)
    expect((await desktop('POST', '/v1/cli/decide', { session_id, decision: 'allow' })).status).toBe(404)
  })

  it('桌面挪动和收起历史地方时只保存操作过的行', async () => {
    const fixture = mkdtempSync(join(homedir(), 'sandbox-ended-places-'))
    try {
      const ids = ['sandbox-place-move', 'sandbox-place-hide', 'sandbox-place-untouched']
      for (const session_id of ids) {
        const cwd = join(fixture, session_id)
        mkdirSync(join(cwd, '.git'), { recursive: true })
        for (const kind of ['prompt', 'session_end']) {
          expect((await desktop('POST', '/v1/cli/event', {
            source: 'claude', kind, session_id, cwd, machine: hostname(), idle_s: 0,
          }, 'trusted')).status).toBe(200)
        }
      }
      const read = async () => {
        const response = await desktop<import('@wechat-cc/protocol').PlacesResponseT>('GET', '/v1/places')
        expect(response.status).toBe(200)
        return response.body
      }
      const before = await read()
      const [move, hide, untouched] = ids.map(id => before.places.find(place => place.sessionIds.includes(id))!.key)
      const saved = (key: string) => d.query('SELECT key FROM places WHERE key = ?', key)
      expect(saved(move!)).toHaveLength(0)
      expect(saved(hide!)).toHaveLength(0)
      expect(saved(untouched!)).toHaveLength(0)

      expect((await desktop('POST', '/v1/places/seen', { key: untouched })).status).toBe(200)
      expect(saved(untouched!)).toHaveLength(0)
      expect((await desktop('POST', '/v1/places/move', { key: move, to: 0 })).status).toBe(200)
      expect((await read()).places[0]?.key).toBe(move)
      expect((await desktop('POST', '/v1/places/hide', { key: hide, hidden: true })).status).toBe(200)
      const after = await read()
      expect(after.hidden?.map(place => place.key)).toContain(hide)
      expect(after.places.map(place => place.key)).not.toContain(hide)
      expect(after.places.map(place => place.key)).toContain(untouched)
      expect(saved(move!)).toHaveLength(1)
      expect(saved(hide!)).toHaveLength(1)
      expect(saved(untouched!)).toHaveLength(0)
    } finally {
      removeTempDir(fixture)
    }
  })

  it('结束时补读原话，同轮只留记录里的步，其余兜底跨页保留', async () => {
    const fixture = mkdtempSync(join(tmpdir(), 'sandbox-late-transcript-'))
    try {
      const session_id = 'sandbox-late-transcript'
      const transcript_path = join(fixture, 'session.jsonl')
      const event = async (kind: 'prompt' | 'stop' | 'session_end', text?: string) => {
        const result = await desktop('POST', '/v1/cli/event', {
          source: 'claude', kind, session_id, cwd: process.cwd(),
          machine: hostname(), idle_s: 0, transcript_path, ...(text ? { text } : {}),
        }, 'trusted')
        expect(result.status).toBe(200)
      }
      const repeated = '样例一'.repeat(250), unmatched = '样例二'
      await event('prompt')
      await new Promise(resolve => setTimeout(resolve, 5))
      const timestamp = new Date().toISOString()
      await event('stop', repeated)
      await event('prompt')
      await event('stop', repeated)
      await event('prompt')
      await event('stop', unmatched)
      writeFileSync(transcript_path, JSON.stringify({ type: 'assistant', timestamp, message: { content: repeated } }) + '\n')
      await event('session_end')

      const read = async (before?: string) => {
        const query = new URLSearchParams({ session_id, full: '1', limit: '1', ...(before ? { before } : {}) })
        const result = await desktop<import('@wechat-cc/protocol').CliActivityPageT & { source?: string }>('GET', '/v1/cli/activity?' + query)
        expect(result.status).toBe(200)
        expect(result.body.source).toBe('archive')
        expect(result.body.items).toHaveLength(1)
        return result.body
      }
      const latest = await read()
      expect(latest.items[0]?.full === repeated && latest.items[0]?.at === Date.parse(timestamp)).toBe(true)
      expect(latest.earlier).toBeTruthy()
      const middle = await read(latest.earlier!)
      expect(middle.items[0]?.text === unmatched).toBe(true)
      expect(middle.earlier).toBeTruthy()
      const oldest = await read(middle.earlier!)
      expect(oldest.items[0]?.full === repeated).toBe(true)
      expect(oldest.earlier).toBeNull()
      expect(new Set([latest, middle, oldest].map(page => page.items[0]?.id)).size).toBe(3)
    } finally {
      removeTempDir(fixture)
    }
  })

  it('guest path: a stranger writes ⇒ neutral reply + the owner is asked; owner approves ⇒ the stranger is onboarded and talks to CC in a locked-down session that carries none of the owner\'s memory', async () => {
    const before = spawnOptions.length
    d.sendText(STRANGER, '你好呀')
    const asked = await d.waitForOutbound(m => texts(m, d.owner).some(t => t.includes('想和我聊天')), 15_000)
    expect(texts(asked, STRANGER)).toEqual(['我需要主人确认一下,稍等哦~'])
    const code = texts(asked, d.owner).find(t => t.includes('想和我聊天'))!.match(/允许\s+(\d{6})/)?.[1]
    expect(code).toBeTruthy()

    d.sendText(d.owner, `允许 ${code}`)
    await d.waitForOutbound(m => texts(m, STRANGER).some(t => t.includes('称呼你')), 15_000)
    expect(texts(d.ilink.outbox(), d.owner)).toContain(`已允许 ${STRANGER}`)
    d.sendText(STRANGER, '丸子')
    await d.waitForOutbound(m => texts(m, STRANGER).some(t => t === '好的。'), 15_000)

    const guestSpawns = spawnOptions.slice(before)
    expect(guestSpawns.length).toBeGreaterThan(0)
    const spawn = guestSpawns.at(-1)!
    // 访客档:能动手的工具全关(读写文件、跑命令、联网、派子任务)
    expect(spawn.disallowedTools).toEqual(expect.arrayContaining(['Bash', 'Write', 'Edit', 'Read', 'WebFetch', 'Task']))
    // 主人的长期记忆和原话不进访客的提示词
    const prompt = JSON.stringify(spawn, (key, value) => key === 'instance' ? undefined : value)
    expect(prompt).not.toContain('在杭州做独立开发')
    expect(prompt).not.toContain('周三晚上固定打羽毛球')
  })

  it('restart while a card is pending: the card dies with the daemon — after the reboot the owner is told once that it is void, and the late "y" approves nothing (ordinary chat)', async () => {
    d.sendText(d.owner, '再清一次 dist')
    await d.waitForOutbound(m => texts(m, d.owner).some(t => isCard(t) && t.includes('rm -rf dist')), 15_000)
    const stateDir = d.stateDir
    const firstLog = d.log()
    await d.stop({ keepState: true })
    expect(firstLog.filter(l => /\[MODULES\] stop .* failed/.test(l))).toEqual([])
    // 关机时那一轮收尾:挂着的审批请求按「拒」答回给 codex(它不会自己当成放行接着跑)
    expect(['decline', 'cancel']).toContain(decisions.get('rm -rf dist'))
    decisions.delete('rm -rf dist')

    d = await boot({ stateDir })
    expect(await d.moduleProblems()).toEqual([])
    // 重启后告诉主人一次:重启前那张卡作废了(卡上那一句话说要做什么),在发卡的那个对话里
    const VOID = '重启前那张「Codex 想执行命令:rm -rf dist」的卡作废了，还要的话再说一次。'
    await d.waitForOutbound(m => texts(m, d.owner).includes(VOID), 15_000)
    // 待批登记处只在内存里:重启后那张卡不在了,主人回的「y」不是拍板,当普通的一句话交给 CC(有回、没出新卡、没放行任何东西)
    d.sendText(d.owner, 'y')
    await d.waitForOutbound(m => texts(m, d.owner).some(t => t.includes('Codex 在。')), 15_000)
    expect(decisions.has('rm -rf dist')).toBe(false)
    // 卡 = 带「怎么回」那一行的;作废通知里有卡上那句话,但没有码、批不了
    expect(texts(d.ilink.outbox(), d.owner).some(t => isCard(t) && t.includes('放行、'))).toBe(false)
    expect(d.log().some(l => /\[PERMISSION\] consumed reply/.test(l))).toBe(false)
    // 只说一次:作废通知恰好一条;说完表里清掉了,下次开机不再说
    expect(texts(d.ilink.outbox(), d.owner).filter(t => t.includes('作废了'))).toEqual([VOID])
    expect(d.query<{ n: number }>('SELECT COUNT(*) AS n FROM pending_cards')[0]!.n).toBe(0)
  })

  it('graceful stop, then reboot on the same state dir: no re-import, still healthy, no module failures', async () => {
    const access = await import('../../lib/access')
    const before = d.query<{ n: number }>('SELECT COUNT(*) AS n FROM memory_facts')[0]!.n
    const stateDir = d.stateDir
    // The harness reseeds access.json on boot. Prime the old process-wide
    // cache with a different membership to model the preceding guest grant.
    access.appendAllowFrom('reboot-access-fixture@im.wechat')
    expect(access.loadAccess().allowFrom).toContain('reboot-access-fixture@im.wechat')
    const firstLog = d.log()
    await d.stop({ keepState: true })
    // 关机干净:每一样都停了,没有哪一步停失败
    expect(firstLog.filter(l => /\[MODULES\] stop .* failed/.test(l))).toEqual([])
    expect(firstLog.some(l => /\[MODULES\] stopped internal-api\/stop/.test(l))).toBe(true)

    let rereadDuringPreparation = false
    d = await boot({ stateDir, recordSessionAuth: ({ sessionKey }) => {
      if (rereadDuringPreparation || !sessionKey.startsWith('codex/') || !sessionKey.endsWith(`/${d.owner}`)) return
      access._clearCache()
      access.loadAccess()
      rereadDuringPreparation = true
    } })
    expect(await d.moduleProblems()).toEqual([])
    expect((await d.health()).ok).toBe(true)
    // 已经导过的不再导:记忆文件和 facts.db 的指纹都没变
    expect(d.log().filter(l => /\[(MEMORY_IMPORT|FACTS_IMPORT)\]/.test(l))).toEqual([])
    expect(d.query<{ n: number }>('SELECT COUNT(*) AS n FROM memory_facts')[0]!.n).toBe(before)
    // 重启后照样收发(对话模式也留住了:还是 Codex)
    await expectPostRebootCodexReply(d)
    expect(rereadDuringPreparation).toBe(true)
    expect(d.log().some(l => l.includes('[ACCESS] tier membership changed'))).toBe(false)
    // 那件「写一份笔记」是上面派活那条建的;win32 上那条不跑(Codex 工作台在 Windows 上拒绝),没有在办的事 ⇒ 没有这个块。
    if (process.platform !== 'win32') {
      expect(lastCodexEnvelope).toContain('<matters>')
      expect(lastCodexEnvelope).toContain('写一份笔记')
    } else expect(lastCodexEnvelope).not.toContain('<matters>')
    expect(unexpectedOutbound(d.fence.blocked())).toEqual([])
    // 上一次重启已经说过作废了,这次没有挂着的卡 ⇒ 不再说
    expect(texts(d.ilink.outbox(), d.owner).filter(t => t.includes('作废了'))).toEqual([])
    // 记忆页删掉的那句,重启以后也没回来(手改核对没把它当成「磁盘上多出来的」)
    expect(readFileSync(join(stateDir, 'memory', d.owner, 'memory.md'), 'utf8')).not.toContain(RETRACTED)
  })

  it('degraded boot: another program took the A2A port ⇒ the daemon still boots, health says which one is down, the owner gets one plain-words notice, and chat keeps working', async () => {
    const stateDir = d.stateDir
    await d.stop({ keepState: true })
    const blocker = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('occupied') })
    try {
      d = await boot({ stateDir, agentConfigPatch: { a2a_listen: { host: '127.0.0.1', port: blocker.port } } })
      const h = await d.health()
      expect(h.subsystems.filter(s => s.state !== 'ok' && !(s.name in ALLOWED_NOT_OK)).map(s => `${s.name}=${s.state}`)).toEqual(['a2a-server=degraded'])
      for (const m of MUST_BE_ON.filter(n => n !== 'a2a-server')) expect(h.subsystems.find(s => s.name === m)?.state, m).toBe('ok')
      await d.waitForOutbound(m => texts(m, d.owner).some(t => t.includes('没起来')), 15_000)
      expect(texts(d.ilink.outbox(), d.owner).filter(t => t.includes('没起来'))).toEqual(['这次开机有几样没起来：CC 之间的往来。其它功能照常。'])
      // 回合记录从 M3b 起在这件对话的轮上(matter_turns,chatId = 这件对话的微信绑定),turn_records 不再写
      const CHAT_TURNS = "SELECT t.id FROM matter_turns t JOIN matter_bindings b ON b.matter_id = t.matter_id AND b.surface = 'wechat' WHERE b.surface_key = ?"
      const previousTurns = new Set(d.query<{ id: string }>(CHAT_TURNS, d.owner).map(t => t.id))
      d.sendText(d.owner, '还在吗')
      await d.waitForOutbound(m => texts(m, d.owner).some(t => t.includes('Codex 在。')), 15_000)
      // Fake ilink exposes a reply before its HTTP response returns and the
      // canonical message is saved. Completed turns are recorded AFTER delivery;
      // drain this turn before the following eval snapshots exact message counts.
      await expect.poll(() => d.query<{ id: string }>(
        `${CHAT_TURNS} AND t.executor = 'codex' AND t.status = 'completed'`, d.owner,
      ).some(t => !previousTurns.has(t.id)), { timeout: 15_000 }).toBe(true)
      expect(existsSync(join(stateDir, 'wechat-cc.db'))).toBe(true)
    } finally {
      blocker.stop(true)
    }
  })

  it('output eval: POST /v1/eval/run runs one turn on the production prompt in a read-only session — no WeChat message, no messages row', async () => {
    const outboxBefore = d.ilink.outbox().length
    const rowsBefore = d.query<{ n: number }>('SELECT COUNT(*) AS n FROM messages')[0]!.n
    const spawnsBefore = spawnOptions.length
    const res = await desktop<Record<string, unknown>>('POST', '/v1/eval/run', { kind: 'reply', text: '早', providerId: 'claude' })
    expect(res.status).toBe(200)
    expect(res.body, JSON.stringify(res.body)).toMatchObject({ ok: true, kind: 'reply', providerId: 'claude', finalText: '好的。', bubbles: ['好的。'], silent: false })
    // 起的是一条新会话:提示词是生产那一份(回复交付那段在),不是 selftest 的「自检对话」;只读档(Claude 的写文件 / 命令被禁)
    expect(spawnOptions.length).toBe(spawnsBefore + 1)
    const opts = spawnOptions.at(-1)! as { systemPrompt?: { append?: string }; permissionMode?: string; disallowedTools?: string[] }
    expect(opts.systemPrompt?.append).toContain('最后写下的那段话就是发给对方的回复')
    expect(opts.systemPrompt?.append).not.toContain('自检对话')
    expect(opts.permissionMode).toBe('default')
    expect(opts.disallowedTools).toEqual(expect.arrayContaining(['Write', 'Edit', 'Bash']))
    // 不发微信、不写对话库
    expect(d.ilink.outbox().length).toBe(outboxBefore)
    expect(d.query<{ n: number }>('SELECT COUNT(*) AS n FROM messages')[0]!.n).toBe(rowsBefore)
    // 一次性会话的 chatId 不在 STATE_DIR 里留下记忆目录(组装提示词读记忆时建的空目录,跑完收掉)
    expect(readdirSync(join(d.stateDir, 'memory')).filter(n => n.startsWith('eval-'))).toEqual([])
    // 请求不成立 ⇒ 400 + 码表里的码
    expect(await desktop('POST', '/v1/eval/run', { kind: 'reply' })).toMatchObject({ status: 400, body: { error: 'eval_invalid_request' } })
  })

  // S2(待发队列一个、退避一套;设计稿 docs/superpowers/specs/2026-11-04-s2-one-pending-queue-design.md)。从这里起「待说」那一拍
  // 改成 200ms 一拍(生产 5 分钟),几秒里就能看见补说 / 退避;别的照旧。
  // 这几条**各自从定好的起点开机**(rebootForS2:免打扰开 / 关、配没配手机、待发队列清空都在关机时写死),
  // 不靠上一条留下的状态 —— 一条红了不会把后面几条一起拖红(2026-11-04 windows-latest:派活那条在 win32 上红,
  // 免打扰一直开着,过期 / 断线两条跟着红)。

  it('quiet hours + restart: a report during 免打扰 waits in speech_pending (not sent), is still there after a reboot, and goes out once when the owner turns 免打扰 off', async () => {
    await rebootForS2({ quiet: true, phone: false })
    // 回报类的一句(自改进展):被推后 ⇒ 这一次照实回「没送到」,进待发队列
    expect(await desktop('POST', '/v1/self-change/notice', { text: QUIET_NOTE })).toMatchObject({ status: 502, body: { error: 'send_failed' } })
    expect(d.query("SELECT 1 FROM speech_pending WHERE lane = 'say' AND body = ?", QUIET_NOTE)).toHaveLength(1)
    await new Promise(r => setTimeout(r, 1_000))   // 几拍过去:那句话没进微信
    expect(texts(d.ilink.outbox(), d.owner).some(t => t.includes(QUIET_NOTE))).toBe(false)

    // 重启(免打扰照旧开着):还在
    await rebootForS2({ quiet: true, phone: false, keepPending: true })
    expect(d.query("SELECT 1 FROM speech_pending WHERE lane = 'say' AND body = ?", QUIET_NOTE)).toHaveLength(1)
    d.sendText(d.owner, '/set 免打扰 关')
    await d.waitForOutbound(m => texts(m, d.owner).includes('免打扰关了。'), 15_000)
    await d.waitForOutbound(m => texts(m, d.owner).some(t => t.includes(QUIET_NOTE)), 15_000)
    // 删行在发送返回之后(pending-notices.ts:说完才删),假 ilink 收到请求就记进外发箱 ⇒ 这里要等,不能当场查
    await expect.poll(() => d.query("SELECT 1 FROM speech_pending WHERE body = ?", QUIET_NOTE), { timeout: 5_000 }).toEqual([])
    await new Promise(r => setTimeout(r, 1_000))   // 只送一次
    expect(texts(d.ilink.outbox(), d.owner).filter(t => t.includes(QUIET_NOTE))).toHaveLength(1)
  })

  // win32 不跑:要一件做完的事,派给 Codex —— 同上面「workbench from WeChat」那条的理由(Codex 当工作台执行者在 Windows 上开头就拒绝,
  // 沙盒里没有能在 win32 上当工作台执行者的替身)。待说那一半(上一条)在 win32 上照跑。
  it.skipIf(process.platform === 'win32')('quiet hours + restart, App push: a task finishes during 免打扰 ⇒ its push is held in speech_pending, survives a reboot, and is pushed once when the owner turns 免打扰 off', async () => {
    await rebootForS2({ quiet: true, phone: true })
    d.sendText(d.owner, '任务 项目')
    const list = await d.waitForOutbound(m => texts(m, d.owner).some(t => t.includes('选择要工作的项目')), 15_000)   // 每次开机是新的假 ilink,外发箱从这次开机算
    const projectId = texts(list, d.owner).filter(t => t.includes('选择要工作的项目')).at(-1)!.match(/demo · (p-[a-f0-9]{20})/)![1]
    d.sendText(d.owner, `任务 新建 ${projectId} 用 @codex 再写一份笔记`)
    const ack = await d.waitForOutbound(m => texts(m, d.owner).some(t => t.startsWith('已接下这件事')), 15_000)
    const taskId = texts(ack, d.owner).filter(t => t.startsWith('已接下这件事')).at(-1)!.match(/已接下这件事 · ([a-f0-9]{8})/)![1]!
    await expect.poll(async () => (await desktop<{ task: { phase: string } }>('GET', `/v1/workbench/task?id=${taskId}`)).body.task.phase, { timeout: 30_000 }).toBe('replied')
    // 微信里派的活做完了 ⇒ App 的「做完了」推送被门压着(report),落进待发队列,没推
    await expect.poll(() => d.query<{ kind: string }>("SELECT kind FROM speech_pending WHERE lane = 'push' AND ref LIKE ?", `task_done:%${taskId}%`).map(r => r.kind), { timeout: 15_000 }).toEqual(['matter_report'])
    await new Promise(r => setTimeout(r, 1_000))
    expect(pushesFor(taskId)).toEqual([])

    // 重启没丢(以前压着的推送只在内存里,重启就没了)
    await rebootForS2({ quiet: true, phone: true, keepPending: true })
    expect(d.query("SELECT 1 FROM speech_pending WHERE lane = 'push' AND ref LIKE ?", `task_done:%${taskId}%`)).toHaveLength(1)
    expect(pushesFor(taskId)).toEqual([])
    d.sendText(d.owner, '/set 免打扰 关')
    await d.waitForOutbound(m => texts(m, d.owner).includes('免打扰关了。'), 15_000)
    await expect.poll(() => pushesFor(taskId).length, { timeout: 15_000 }).toBe(1)
    await expect.poll(() => d.query("SELECT 1 FROM speech_pending WHERE lane = 'push'"), { timeout: 5_000 }).toEqual([])   // 同上:推完才删
    expect(d.query("SELECT 1 FROM speech_log WHERE kind = 'matter_report' AND outcome = 'allowed' AND channel = 'app'").length).toBeGreaterThan(0)
    await new Promise(r => setTimeout(r, 1_000))   // 只推一次
    expect(pushesFor(taskId)).toHaveLength(1)
  })

  it('expired item: an old notice carried over from speech/pending-notices.json is past its 24h ⇒ logged as expired in speech_log, never sent; a fresh one from the same file is said', async () => {
    const STALE = '两天前的回报:定时 j9 停了', FRESH = '刚才的回报:定时 j8 停了'
    const stateDir = await rebootForS2({ quiet: false, phone: false, beforeBoot: (dir) => {
      mkdirSync(join(dir, 'speech'), { recursive: true })
      writeFileSync(join(dir, 'speech', 'pending-notices.json'), JSON.stringify({
        items: [
          { id: 'legacy-stale', kind: 'job_notice', chatId: SANDBOX_OWNER, text: STALE, at: new Date(Date.now() - 2 * 24 * 3600_000).toISOString() },
          { id: 'legacy-fresh', kind: 'job_notice', chatId: SANDBOX_OWNER, text: FRESH, at: new Date(Date.now() - 60_000).toISOString() },
        ],
        dropped: {},
      }))
    } })
    expect(existsSync(join(stateDir, 'speech', 'pending-notices.json'))).toBe(false)
    expect(existsSync(join(stateDir, 'speech', 'pending-notices.json.migrated'))).toBe(true)
    await d.waitForOutbound(m => texts(m, d.owner).some(t => t.includes(FRESH)), 15_000)
    await expect.poll(() => d.query("SELECT 1 FROM speech_log WHERE kind = 'job_notice' AND outcome = 'dropped' AND reason = 'expired'").length, { timeout: 15_000 }).toBe(1)
    expect(texts(d.ilink.outbox(), d.owner).some(t => t.includes(STALE))).toBe(false)
    await expect.poll(() => d.query("SELECT 1 FROM speech_pending WHERE id IN ('legacy-stale', 'legacy-fresh')"), { timeout: 5_000 }).toEqual([])   // 说完才删(同上)
  })

  it('S4: two retained initiators due within 20h speak once; the loser stays unattempted and expires by its original deadline', async () => {
    await rebootForS2({ quiet: false, phone: false, beforeBoot(dir) {
      const db = openSqlite(join(dir, 'wechat-cc.db'))
      try {
        db.query("DELETE FROM speech_log WHERE origin='initiative'").run()
        const now = Date.now()
        for (const [id, kind, text, ttl] of [['s4-sticker', 'sticker', 'S4 new drawing', 6], ['s4-story', 'social_story', 'S4 kept story', 24]] as const) {
          db.query("INSERT INTO speech_pending(id,lane,chat_id,kind,body,created_at,next_at,expires_at,status) VALUES(?,'say',?,?,?,?,0,?,'pending')").run(id, SANDBOX_OWNER, kind, text, now, now + ttl * 3600_000)
        }
      } finally { db.close() }
    } })
    await expect.poll(() => d.query("SELECT spoken_at FROM speech_log WHERE origin='initiative' AND spoken_at IS NOT NULL").length, { timeout: 15_000 }).toBe(1)
    expect(texts(d.ilink.outbox(), d.owner)).toContain('S4 new drawing')
    expect(texts(d.ilink.outbox(), d.owner)).not.toContain('S4 kept story')
    await expect.poll(() => d.query("SELECT id,attempts,next_at FROM speech_pending WHERE lane='say' ORDER BY id"), { timeout: 5_000 }).toEqual([{ id: 's4-story', attempts: 0, next_at: 0 }])
    // Advance the source's persisted deadline to model expiry during sleep;
    // keep the successful delivery fact and its still-active twenty-hour budget.
    await rebootForS2({ quiet: false, phone: false, keepPending: true, beforeBoot(dir) {
      const db = openSqlite(join(dir, 'wechat-cc.db'))
      try { db.query("UPDATE speech_pending SET expires_at=? WHERE id='s4-story'").run(Date.now() - 1) } finally { db.close() }
    } })
    await expect.poll(() => d.query("SELECT 1 FROM speech_log WHERE kind='social_story' AND reason='expired'").length, { timeout: 15_000 }).toBe(1)
    expect(texts(d.ilink.outbox(), d.owner)).not.toContain('S4 kept story')
    expect(d.query("SELECT 1 FROM speech_log WHERE origin='initiative' AND spoken_at IS NOT NULL")).toHaveLength(1)
  })

  it('S4 operations: audit CLI reads the real-shaped ledger and persisted picker outcomes without changing it', () => {
    const before = d.query('SELECT COUNT(*) AS n,MAX(id) AS last FROM speech_log')
    const output = execFileSync(process.execPath, ['cli.ts', 'speech', 'audit', '--db', join(d.stateDir, 'wechat-cc.db'), '--days', '7', '--json'], { encoding: 'utf8', env: { ...process.env, WECHAT_STATE_DIR: d.stateDir } })
    const audit = JSON.parse(output)
    expect(audit.completeWindow).toBe(false)
    expect(audit.coverageStartedAt).toBeGreaterThan(0)
    expect(audit.sources.some((s: { outcome: string; count: number }) => s.outcome === 'allowed' && s.count > 0)).toBe(true)
    expect(audit.sources.some((s: { outcome: string; count: number }) => s.outcome === 'deferred' && s.count > 0)).toBe(true)
    expect(audit.suspectedBypass).toEqual([])
    expect(audit.intervalViolations).toEqual([])
    expect(d.query('SELECT COUNT(*) AS n,MAX(id) AS last FROM speech_log')).toEqual(before)
  })

  it('S4: a due fixed-time brief sends inside the occupied interval, is counted, and keeps ordinary initiatives waiting', async () => {
    // 只固定墙钟,HTTP / 模型替身 / 轮询都用真实计时器。生产 runner 仍自行调度,仅把一分钟缩成 200ms。
    // CI #878 恰在上海 00:00:31:旧夹具 now-1min 得到 23:59,当天尚未到点;等再久也不会在这一拍发。
    vi.setSystemTime(new Date())
    try {
      const prior = d.query<{ at: number }>("SELECT MAX(spoken_at) AS at FROM speech_log WHERE origin='initiative'")[0]!.at
      expect(Date.now() - prior).toBeLessThan(20 * 3600_000)
      await rebootForS2({ quiet: false, phone: false, timedJobs: true, beforeBoot(dir) {
        writeFileSync(join(dir, 'scheduled-jobs.json'), fixedBriefJobs(Date.now()))
        const db = openSqlite(join(dir, 'wechat-cc.db'))
        try {
          db.query("INSERT INTO speech_pending(id,lane,chat_id,kind,body,created_at,next_at,expires_at,status) VALUES('s4-after-brief','say',?,'social_story','S4 after brief',?,0,?,'pending')").run(SANDBOX_OWNER, Date.now(), Date.now() + 24 * 3600_000)
        } finally { db.close() }
      } })
      await expect.poll(() => d.query<{ spoken_at: number }>("SELECT spoken_at FROM speech_log WHERE kind='brief' AND spoken_at IS NOT NULL"), { timeout: 15_000 }).toHaveLength(1)
      await expect.poll(() => JSON.parse(readFileSync(join(d.stateDir, 'scheduled-jobs-state.json'), 'utf8')).jobs.j991.lastStatus, { timeout: 5_000 }).toBe('sent')
      expect(texts(d.ilink.outbox(), d.owner).filter(t => t === FIXED_BRIEF_REPLY)).toHaveLength(1)
      const briefAt = d.query<{ spoken_at: number }>("SELECT spoken_at FROM speech_log WHERE kind='brief'")[0]!.spoken_at
      expect(briefAt).toBeGreaterThan(prior)
      expect(d.query("SELECT 1 FROM speech_log WHERE origin='initiative' AND spoken_at IS NOT NULL")).toHaveLength(2)
      expect(d.query("SELECT id,attempts FROM speech_pending WHERE id='s4-after-brief'")).toEqual([{ id: 's4-after-brief', attempts: 0 }])
      expect(texts(d.ilink.outbox(), d.owner)).not.toContain('S4 after brief')
    } finally {
      // SpeechPolicy 等组件会捕获 Date.now;还原后立即停掉这次开机,下一条重新开机,不复用冻结的函数。
      // 关机自己也有 Date.now 截止时间,因此先还原。
      vi.useRealTimers()
      await d.stop({ keepState: true })
    }
  })

  it('S4: requested reminder, report and blocking still deliver inside the initiative interval without moving its fact', async () => {
    // 上一条保留了同一份状态;用真实墙钟重新开机,提醒仍由生产 sweeper 自行投递。
    d = await boot({ stateDir: d.stateDir, speechFlushIntervalMs: 200, reminderIntervalMs: 200 })
    const initiativeAt = d.query<{ at: number }>("SELECT MAX(spoken_at) AS at FROM speech_log WHERE origin='initiative'")[0]!.at
    expect(await desktop('POST', '/v1/self-change/notice', { text: 'S4 report during interval' })).toMatchObject({ status: 200 })
    expect(await desktop('POST', '/v1/self-change/ask', { prompt: 'S4 approval during interval', timeoutMs: 60_000 })).toMatchObject({ status: 200, body: { delivered: true } })
    expect(await desktop('POST', '/v1/reminders/schedule', { chat_id: d.owner, text: 'S4 requested reminder', due_at: new Date(Date.now() - 1_000).toISOString() })).toMatchObject({ status: 200, body: { ok: true } })
    await expect.poll(() => texts(d.ilink.outbox(), d.owner).some(t => t.includes('S4 requested reminder')), { timeout: 15_000 }).toBe(true)
    await expect.poll(() => d.query("SELECT DISTINCT origin FROM speech_log WHERE kind IN ('self_change_progress','self_change_ask','reminder') AND spoken_at IS NOT NULL ORDER BY origin"), { timeout: 5_000 }).toEqual([{ origin: 'blocking' }, { origin: 'report' }, { origin: 'requested' }])
    expect(d.query<{ at: number }>("SELECT MAX(spoken_at) AS at FROM speech_log WHERE origin='initiative'")[0]!.at).toBe(initiativeAt)
    expect(texts(d.ilink.outbox(), d.owner)).not.toContain('S4 after brief')
  })

  it('offline: WeChat is down ⇒ a report that cannot go out is kept to say later, and the pending flush backs off on the shared backoff (first retry after 1 min) instead of hitting the link every tick', async () => {
    // 没配手机:有能收的 App 时,微信发不出去会落到 App(那是另一条路);这里只看微信断了的时候
    await rebootForS2({ quiet: false, phone: false })
    d.ilink.failSendMessage({ errcode: -1, errmsg: 'network unreachable' })
    try {
      const NOTE = '自改进展:断线的时候说的这一句'
      const attempts = () => d.ilink.failedSends().filter(m => m.chatId === d.owner && m.text === NOTE).length
      // 门放行、发失败 ⇒ 这一次照实回「没送到」,话进待说队列
      expect(await desktop('POST', '/v1/self-change/notice', { text: NOTE })).toMatchObject({ status: 502, body: { error: 'send_failed' } })
      await expect.poll(() => d.log().some(l => /self_change_progress chat=\S+ kept to say later/.test(l)), { timeout: 15_000 }).toBe(true)
      expect(attempts()).toBeGreaterThan(0)
      // 下一拍补说:要么送不到被门推后,要么又试了一次、失败、进退避 —— 二者之一出现过
      await expect.poll(() => d.log().some(l => /pending notices chat=\S+ send failed \(try 1\)|self_change_progress chat=\S+ deferred: undeliverable/.test(l)), { timeout: 15_000 }).toBe(true)
      const settled = attempts()
      expect(settled).toBeLessThanOrEqual(6)   // 当场那一次 + 至多一次补说,每次线上那一层 1 秒 × 3(不动)
      await new Promise(r => setTimeout(r, 3_000))   // 刻意等「什么都没发生」:15 拍左右,退避第一档是 1 分钟
      expect(attempts()).toBe(settled)
      // 那句话在主库的待发队列里等着(S2b),没丢
      expect(d.query<{ lane: string; kind: string }>("SELECT lane, kind FROM speech_pending WHERE body = ?", NOTE)).toEqual([{ lane: 'say', kind: 'self_change_progress' }])
    } finally {
      d.ilink.succeedSendMessage()
    }
  })

  // S3a(一个事件账上一行;设计稿 docs/superpowers/specs/2026-11-05-s3-one-proposal-design.md):同一件事今天有几条路各自问门
  // (App 推送、微信通知、回原对话的回报),问门时带同一个事件键,speech_log 里就只有一行。
  // win32 不跑:要 Codex 在工作台里做一件事 —— 同上面「workbench from WeChat」那条的理由。
  it.skipIf(process.platform === 'win32')('one event, one ledger row: a task asks for approval ⇒ the App push and the WeChat notice are one speech_log row (app+wechat); the task finishing ⇒ one row for that turn', async ({ onTestFinished }) => {
    const requests: Array<{ messages?: Array<{ content: string }>; tools?: unknown }> = []
    const endpoint = serve({
      port: 0,
      async fetch(req) {
        if (new URL(req.url).pathname !== '/v1/chat/completions') return new Response(null, { status: 404 })
        const request = await req.json() as (typeof requests)[number]
        // The pinned HTTP evaluator also receives ordinary background evaluations.
        if (request.messages?.some(message => message.content.includes('给正在决定这件事的主人留两行话'))) {
          requests.push(request)
        }
        const content = JSON.stringify({ say: true, opinion: '先别删。请求会直接移除构建目录。', reason: '要批准删除目录' })
        const chunk = JSON.stringify({
          id: 'opinion-fixture', object: 'chat.completion.chunk', created: 1, model: 'fixture',
          choices: [{ index: 0, delta: { content }, finish_reason: 'stop' }],
        })
        return new Response(`data: ${chunk}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } })
      },
    })
    onTestFinished(() => endpoint.stop(true))
    await endpoint.ready
    vi.stubEnv('WECHAT_OPENAI_API_KEY', 'sandbox-opinion')
    try {
      await rebootForS2({ quiet: false, phone: true, agentConfigPatch: {
        openaiBaseUrl: `http://127.0.0.1:${endpoint.port}/v1`, openaiModel: 'fixture', cheapEvalProvider: 'openai',
      } })
    } finally {
      vi.unstubAllEnvs()
    }
    const since = Date.now()
    d.sendText(d.owner, '任务 项目')
    const list = await d.waitForOutbound(m => texts(m, d.owner).some(t => t.includes('选择要工作的项目')), 15_000)
    const projectId = texts(list, d.owner).filter(t => t.includes('选择要工作的项目')).at(-1)!.match(/demo · (p-[a-f0-9]{20})/)![1]
    d.sendText(d.owner, `任务 新建 ${projectId} 用 @codex 再写一份笔记`)
    const ack = await d.waitForOutbound(m => texts(m, d.owner).some(t => t.startsWith('已接下这件事')), 15_000)
    const taskId = texts(ack, d.owner).filter(t => t.startsWith('已接下这件事')).at(-1)!.match(/已接下这件事 · ([a-f0-9]{8})/)![1]!
    await expect.poll(async () => (await desktop<{ task: { phase: string } }>('GET', `/v1/workbench/task?id=${taskId}`)).body.task.phase, { timeout: 30_000 }).toBe('replied')
    // 「做完了」:App 推了一次;账上这一轮只有一行,键是这件事的那一轮
    await expect.poll(() => pushesFor(taskId).length, { timeout: 15_000 }).toBe(1)
    const rows = () => d.query<{ kind: string; ref: string | null; outcome: string; channel: string | null }>(
      "SELECT kind, ref, outcome, channel FROM speech_log WHERE at >= ? AND kind IN ('matter_report', 'permission_ask') ORDER BY id", since)
    await expect.poll(() => rows().filter(r => r.ref?.startsWith(`turn:${taskId}:`)), { timeout: 15_000 })
      .toEqual([{ kind: 'matter_report', ref: expect.stringMatching(new RegExp(`^turn:${taskId}:\\d+$`)), outcome: 'allowed', channel: 'app' }])
    await new Promise(r => setTimeout(r, 1_000))   // 回报那一路(回原对话)主人刚说过话 ⇒ 晚些再发;发了也并进同一行。这里看「没有第二行」
    expect(rows().filter(r => r.kind === 'matter_report')).toHaveLength(1)
    expect(pushesFor(taskId)).toHaveLength(1)

    // 「等你批准」(blocking,照旧各处都推):App 推一次、微信里一张卡,账上一行,通道两个
    d.sendText(d.owner, `任务 新建 ${projectId} 用 @codex 在本轮目录把 build 删了`)
    const ack2 = await d.waitForOutbound(m => texts(m, d.owner).filter(t => t.startsWith('已接下这件事')).length >= 2, 15_000)
    const asking = texts(ack2, d.owner).filter(t => t.startsWith('已接下这件事')).at(-1)!.match(/已接下这件事 · ([a-f0-9]{8})/)![1]!
    await d.waitForOutbound(m => texts(m, d.owner).some(t => t.includes(`· ${asking}`) && t.includes('需要你批准')), 30_000)
    await expect.poll(() => pushesFor(asking).length, { timeout: 15_000 }).toBe(1)
    await expect.poll(() => rows().filter(r => r.ref?.startsWith(`ask:${asking}:`)), { timeout: 15_000 })
      .toEqual([{ kind: 'permission_ask', ref: expect.stringMatching(new RegExp(`^ask:${asking}:`)), outcome: 'allowed', channel: expect.stringMatching(/^(app\+wechat|wechat\+app)$/) }])
    expect(rows().filter(r => r.kind === 'permission_ask')).toHaveLength(1)
    await expect.poll(() => d.log().some(l => /\[ASK_OPINION\] given opinionLength=\d+ reasonLength=\d+$/.test(l)), { timeout: 15_000 }).toBe(true)
    const detail = await desktop<{ task: { title: string }; permissions: ReturnType<typeof MatterDetail.parse>['permissions'] }>('GET', `/v1/workbench/task?id=${asking}`)
    expect(detail.body.permissions).toHaveLength(1)
    const places = await desktop('GET', '/v1/places')
    expect(places.status).toBe(200)
    const waiting = PlacesResponse.parse(places.body).places.find(p => p.waiting?.matterId === asking)?.waiting
    const approval = detail.body.permissions[0]!
    expect(waiting).toMatchObject({ kind: 'permission', requestId: approval.id, tool: approval.tool })
    expect(waiting?.cwd === approval.cwd && waiting?.showSnapshotNotice === approval.showSnapshotNotice &&
      JSON.stringify(waiting?.display) === JSON.stringify(approval.display)).toBe(true)
    const detailPath = `/v1/matter?id=${asking}`
    const phone = makeProtocolClient({ open: d.phoneRelay.openPhone, token: PHONE_TOKEN })
    try {
      const desk = await desktop('GET', detailPath)
      const mobile = await phone.request({ method: 'GET', path: detailPath })
      expect([desk.status, mobile.status]).toEqual([200, 200])
      for (const permission of [detail.body.permissions[0], MatterDetail.parse(desk.body).permissions[0], MatterDetail.parse(mobile.json()).permissions[0]]) {
        expect(permission?.display?.body.kind).toBe('command')
        expect(permission?.cwd === project && permission.display?.body.kind === 'command' &&
          permission.display.body.command === scopedApprovalCommand).toBe(true)
      }
    } finally { phone.close() }
    expect(requests).toHaveLength(1)
    expect(requests[0]).not.toHaveProperty('tools')
    expect(requests[0]?.messages?.[0]?.content).toContain('给正在决定这件事的主人留两行话')

    // Real workbench → registration → WeChat lookup → code reply → native decision.
    type Queue = { items: Array<{ taskId: string; code: string; prompt: string; hash: string }> }
    const queued = async (id: string) => (await desktop<Queue>('GET', '/v1/permissions/pending')).body.items.find(card => card.taskId === id)
    const outbound = async (trigger: () => void, match: (text: string) => boolean) => {
      const before = texts(d.ilink.outbox(), d.owner).length
      trigger()
      const replies = (messages: readonly OutboundMsg[]) => texts(messages, d.owner).slice(before)
      return replies(await d.waitForOutbound(m => replies(m).some(match), 15_000)).find(match)!
    }
    const lookup = (id: string, hash: string) => outbound(
      () => d.sendText(d.owner, `任务 ${id} 权限 ${hash}`), t => t.split('\n')[1]?.startsWith('〔请求 ') === true,
    )
    const complete = (await queued(asking))!
    expect(complete.hash).toBe(detail.body.permissions[0]!.id)
    const completeText = await lookup(asking, complete.hash)
    expect(completeText.includes(`Codex 想运行一条命令：\n〔命令开始〕\n│ ${scopedApprovalCommand}\n〔命令结束〕`)).toBe(true)
    const instruction = (code: string) => `看完回「y ${code}」就批准这一步，回「n ${code}」拒绝。拒绝理由选填：「n ${code} 理由」。`
    const rejectOnlyInstruction = (code: string) => `这条在微信里看不全，到电脑或手机上看全再定；回「n ${code}」拒绝。`
    expect(completeText.endsWith(instruction(complete.code))).toBe(true)
    const markerLine = completeText.split('\n')[1]!
    const completeNotice = texts(d.ilink.outbox(), d.owner).find(t => t.includes(`· ${asking}`) && t.includes('需要你批准'))!
    const noticeHeader = completeNotice.split('\n')[0]!
    expect(noticeHeader).toBe(`待批 / Approval · ${detail.body.task.title} · ${asking}`)
    expect(completeNotice.split('\n')[1]).toBe(markerLine)
    expect(completeNotice).toContain(`回「y ${complete.code}」先看完整请求，再回一次就批；回「n ${complete.code}」拒绝。拒绝理由选填：「n ${complete.code} 理由」。`)
    const alteredText = completeText.replace('〔命令结束〕', '〔命令结束〕（已编辑）')
    const injectedCommand = 'rm -rf sandbox-quoted-command'
    const questions = [...approvalFollowUps.keys()]
    const askAboutQuote = async (index: number, quote: string, marker: string | null = markerLine) => {
      const question = questions[index]!
      // Exercise ordinary chat too. The quoted task is absent from the task resolver.
      const missingTask = asking === '01234567' ? '89abcdef' : '01234567'
      const hasTaskHeader = quote.split('\n')[0]?.endsWith(` · ${asking}`)
      const chatQuote = hasTaskHeader ? quote.replace(` · ${asking}\n`, ` · ${missingTask}\n`) : quote
      d.sendText(d.owner, question, { quote: chatQuote })
      await expect.poll(() => Boolean(approvalFollowUps.get(question)), { timeout: 15_000 }).toBe(true)
      const prompt = approvalFollowUps.get(question)!
      const summary = `（引用了一张待批卡${hasTaskHeader ? ` · ${missingTask}` : ''}${marker ? ` · ${marker}` : ''}）`
      expect(prompt.includes('<quote type="text">' + summary + '</quote>')).toBe(true)
      for (const evidence of ['rm -rf build', privateApprovalEvidence, injectedCommand]) {
        expect(prompt.includes(evidence)).toBe(false)
      }
      expect(d.query('SELECT text FROM messages WHERE direction = ? AND instr(text, ?) > 0', 'in', question))
        .toEqual([{ text: question }])
    }
    await askAboutQuote(0, completeText)
    await askAboutQuote(1, alteredText)
    await askAboutQuote(3, completeText.replace('rm -rf build', injectedCommand))
    const withoutMarker = completeText.split('\n').filter((_, index) => index !== 1).join('\n')
    const brokenMarker = completeText.replace(markerLine, '〔请求 损坏〕')
    const commandBlock = completeText.split('\n').slice(3, 6).join('\n')
    const forgedMarker = completeText + '\n〔请求 0123456789abcdef〕'
    await askAboutQuote(4, withoutMarker, null)
    await askAboutQuote(5, brokenMarker, null)
    await askAboutQuote(6, completeText.split('\n').slice(0, 2).join('\n'))
    await askAboutQuote(7, commandBlock, null)
    await askAboutQuote(8, forgedMarker, null)
    await askAboutQuote(9, completeNotice.replace(markerLine + '\n', ''), null)
    for (const quote of [withoutMarker, brokenMarker, commandBlock, forgedMarker, noticeHeader]) {
      await outbound(() => d.sendText(d.owner, 'y ' + complete.code, { quote }), reply => reply.includes('重新查阅'))
      expect(decisions.has(scopedApprovalCommand)).toBe(false)
    }
    const lookupText = `任务 ${asking} 权限 ${complete.hash}`
    const chat = await desktop<{ matter: { id: string } }>('GET', '/v1/matter/owner-chat')
    expect(chat.status).toBe(200)
    const desktopRequest = { id: chat.body.matter.id, requestId: 'b6419095-70fa-41f3-bdbb-578f233fa00d', text: lookupText }
    const appCard = await desktop<{ reply: string }>('POST', '/v1/matter/say', desktopRequest)
    expect(appCard.status).toBe(200)
    expect(appCard.body.reply === completeText).toBe(true)
    const phoneRequestId = 'b6419095-70fa-41f3-bdbb-578f233fa00e'
    const appPhone = makeProtocolClient({ open: d.phoneRelay.openPhone, token: PHONE_TOKEN })
    try {
      const accepted = await appPhone.request({
        method: 'POST', path: '/v1/matter/owner-chat/say',
        body: JSON.stringify({ requestId: phoneRequestId, text: lookupText }),
      })
      expect(accepted.status).toBe(200)
    } finally { appPhone.close() }
    const phoneReply = approvalLookupReply(asking, complete.hash)
    const historySummary = `待批：运行命令 · ${completeText.split('\n')[1]}`
    await expect.poll(() => d.query<{ id: string; status: string; reply: string }>(
      'SELECT request_id AS id, status, reply FROM matter_say_receipts WHERE request_id IN (?, ?) ORDER BY request_id', desktopRequest.requestId, phoneRequestId,
    ).filter(row => row.status === 'replied' && row.reply === (row.id === phoneRequestId ? phoneReply : historySummary)).length).toBe(2)
    expect(parseApprovalLookupReply(phoneReply)).toMatchObject({ taskId: asking, requestId: complete.hash })
    expect(d.query<{ count: number }>('SELECT count(*) AS count FROM matter_say_receipts WHERE request_id=? AND instr(reply,?)>0',
      phoneRequestId, privateApprovalEvidence)[0]?.count).toBe(0)
    const webRequestId = 'b6419095-70fa-41f3-bdbb-578f233fa011'
    const webPhone = makeProtocolClient({ open: d.phoneRelay.openPhone, token: PHONE_TOKEN, client: 'web' })
    try {
      const accepted = await webPhone.request({
        method: 'POST', path: '/v1/matter/owner-chat/say',
        body: JSON.stringify({ requestId: webRequestId, text: lookupText }),
      })
      expect(accepted.status).toBe(200)
      const webReply = '请到电脑或手机 App 上看全再定。'
      await expect.poll(() => d.query('SELECT status, reply FROM matter_say_receipts WHERE request_id = ?', webRequestId))
        .toEqual([{ status: 'replied', reply: webReply }])
      const page = await webPhone.request({ method: 'GET', path: '/v1/matter/owner-chat/page' })
      expect(page.status).toBe(200)
      const messages = page.json<{ messages: Array<{ text: string; speaker?: string }> }>().messages
      expect(messages.some(m => m.speaker === 'notice' && m.text === webReply)).toBe(true)
    } finally { webPhone.close() }
    decisions.delete(scopedApprovalCommand)
    d.sendText(d.owner, `y ${complete.code}`, { quote: completeNotice })
    await expect.poll(() => decisions.get(scopedApprovalCommand)).toBe('accept')
    expect(await queued(asking)).toBeUndefined()
    await askAboutQuote(2, completeText)
    await expect.poll(() => d.query<{ source: string }>('SELECT source FROM messages WHERE text=? ORDER BY source', historySummary))
      .toEqual([{ source: 'desktop' }, { source: 'workbench' }])
    expect(d.query('SELECT source FROM messages WHERE text=?', phoneReply)).toEqual([{ source: 'phone' }])
    const receiptReader = makeProtocolClient({ open: d.phoneRelay.openPhone, token: PHONE_TOKEN })
    try {
      const page = await receiptReader.request({ method: 'GET', path: '/v1/matter/owner-chat/page' })
      expect(page.status).toBe(200)
      const messages = page.json<{ messages: Array<{ text: string; speaker?: string }> }>().messages
      expect(messages.some(message => message.text === phoneReply && message.speaker === 'notice')).toBe(true)
      expect(messages.some(message => message.text.includes(privateApprovalEvidence))).toBe(false)
    } finally { receiptReader.close() }
    const repeated = await desktop<{ reply: string }>('POST', '/v1/matter/say', desktopRequest)
    expect(repeated).toEqual({ status: 200, body: { kind: 'chat', reply: historySummary } })
    expect(d.query('SELECT id FROM messages WHERE instr(text,?) > 0', privateApprovalEvidence)).toEqual([])
    expect(d.query('SELECT id FROM messages WHERE instr(text,?) > 0', injectedCommand)).toEqual([])
    expect(d.log().some(line => line.includes(privateApprovalEvidence) || line.includes(injectedCommand))).toBe(false)
    const history = await desktop('GET', '/v1/matter/owner-chat')
    expect(history.status).toBe(200)
    expect(JSON.stringify(history.body).includes(privateApprovalEvidence)).toBe(false)
    const search = await desktop('GET', '/v1/matter/owner-chat/search?q=' + privateApprovalEvidence)
    expect(search).toEqual({ status: 200, body: { hits: [] } })
    const audit = d.query<{ text: string }>("SELECT json_extract(payload_json, '$.text') AS text FROM matter_items WHERE matter_id=? AND kind='system'", asking)
    expect(audit.filter(row => row.text.startsWith('权限请求'))).toEqual([{ text: `权限请求：${complete.hash}` }])
    expect(audit.some(row => row.text.includes(privateApprovalEvidence))).toBe(false)
    const cancel = async (id: string) => {
      expect((await desktop('POST', '/v1/workbench/cancel', { id })).status).toBe(202)
      await expect.poll(async () => (await desktop<{ runId?: string }>('GET', `/v1/workbench/task?id=${id}`)).body.runId).toBeUndefined()
    }
    const statusText = await outbound(() => d.sendText(d.owner, `任务 ${asking}`),
      text => text.split('\n')[0]?.endsWith(` · ${asking}`) === true && text.includes('查看结果：'))
    expect(await desktop('POST', '/v1/self-change/ask', { prompt: 'Sandbox legacy approval', timeoutMs: 60_000 }))
      .toMatchObject({ status: 200, body: { delivered: true } })
    const legacyQueue = async () => (await desktop<Queue>('GET', '/v1/permissions/pending')).body.items
    const [legacyApproval] = await legacyQueue()
    expect(legacyApproval?.hash).toBeDefined()
    await outbound(() => d.sendText(d.owner, 'y', { quote: noticeHeader }), reply => reply.includes('直接回「y 码」或「n 码」'))
    expect((await legacyQueue()).map(card => card.hash)).toEqual([legacyApproval!.hash])
    d.sendText(d.owner, 'y', { quote: statusText.split('\n')[0] })
    await expect.poll(legacyQueue).toHaveLength(0)
    for (const quote of [statusText, completeText, completeText.split('\n').slice(0, 2).join('\n')]) {
      await outbound(() => d.sendText(d.owner, '看看', { quote }),
        reply => reply.includes(` · ${asking}\n`) && reply.includes('查看结果：'))
    }
    await cancel(asking)
    await cancel(taskId)

    const next = async (taskText: string, provider = 'codex') => {
      const ack = await outbound(() => d.sendText(d.owner, `任务 新建 ${projectId} 用 @${provider} ${taskText}`), t => t.startsWith('已接下这件事'))
      const id = ack.match(/已接下这件事 · ([a-f0-9]{8})/)![1]!
      await expect.poll(async () => (await queued(id))?.hash).toMatch(/^[a-f0-9-]{36}$/)
      const isNotice = (t: string) => t.includes(`· ${id}`) && t.includes('需要你批准')
      await expect.poll(() => texts(d.ilink.outbox(), d.owner).some(isNotice), { timeout: 15_000 }).toBe(true)
      const detail = await desktop<{ task: { title: string } }>('GET', `/v1/workbench/task?id=${id}`)
      const card = (await queued(id))!
      const notice = texts(d.ilink.outbox(), d.owner).find(isNotice)!
      expect(notice.includes(rejectOnlyInstruction(card.code)) && !notice.includes(`回「y ${card.code}」`)).toBe(true)
      expect(/^〔请求 [a-f0-9]{16}〕$/.test(notice.split('\n')[1]!)).toBe(true)
      expect(/SANDBOX_INLINE_APPROVAL|SANDBOX_PRIVATE_DIFF|SANDBOX_APPROVAL_FILE/.test(notice)).toBe(false)
      const journal = d.query<{ summary: string }>('SELECT summary FROM pending_cards WHERE hash = ?', card.hash)
      expect(journal).toEqual([{ summary: `${detail.body.task.title} · ${id}` }])
      return { id, title: detail.body.task.title, card, notice }
    }
    const long = await next('沙盒权限长命令')
    // Dev registration strings, including the snapshot suffix and legacy format.
    expect(long.card.prompt === `${long.title} · ${long.id}\ncommandExecution\n${longApprovalCommand}\nWorking directory: /tmp\nExecution environment: local\n\n${PERMISSION_SNAPSHOT_NOTICE}`).toBe(true)
    expect(Object.keys(long.card).sort()).toEqual(['canDenyWithReason', 'chatId', 'code', 'expires_at', 'hash', 'prompt', 'since', 'taskId'])
    const longText = await lookup(long.id, long.card.hash)
    expect(longText).toContain(WECHAT_PERMISSION_INCOMPLETE)
    expect(long.notice.split('\n')[1]).toBe(longText.split('\n')[1])
    expect(longText).not.toMatch(/「yt? \d+」/)
    for (const [text, quote] of [
      [`任务 ${long.id} 允许 ${long.card.hash}`, undefined],
      [`y ${long.card.code}`, undefined], [`yt ${long.card.code}`, undefined], ['y', longText],
      [`y ${long.card.code}`, long.notice],
    ] as const) {
      await outbound(() => d.sendText(d.owner, text, { quote }), reply => reply === WECHAT_PERMISSION_INCOMPLETE)
      expect(decisions.has(longApprovalCommand)).toBe(false)
      expect((await queued(long.id))?.hash).toBe(long.card.hash)
    }
    const beforeAppFeedback = texts(d.ilink.outbox(), d.owner).filter(text => text === WECHAT_PERMISSION_INCOMPLETE).length
    const codeReply = `y ${long.card.code}`
    const desktopFeedback = await desktop<{ reply: string }>('POST', '/v1/matter/say', {
      ...desktopRequest, requestId: 'b6419095-70fa-41f3-bdbb-578f233fa00f', text: codeReply,
    })
    expect(desktopFeedback).toEqual({ status: 200, body: { kind: 'chat', reply: WECHAT_PERMISSION_INCOMPLETE } })
    const phoneFeedback = makeProtocolClient({ open: d.phoneRelay.openPhone, token: PHONE_TOKEN })
    const feedbackId = 'b6419095-70fa-41f3-bdbb-578f233fa010'
    try {
      const accepted = await phoneFeedback.request({
        method: 'POST', path: '/v1/matter/owner-chat/say', body: JSON.stringify({ requestId: feedbackId, text: codeReply }),
      })
      expect(accepted.status).toBe(200)
      await expect.poll(() => d.query('SELECT status, reply FROM matter_say_receipts WHERE request_id = ?', feedbackId))
        .toEqual([{ status: 'replied', reply: WECHAT_PERMISSION_INCOMPLETE }])
    } finally { phoneFeedback.close() }
    expect(texts(d.ilink.outbox(), d.owner).filter(text => text === WECHAT_PERMISSION_INCOMPLETE)).toHaveLength(beforeAppFeedback)
    expect(decisions.has(longApprovalCommand)).toBe(false)
    expect((await queued(long.id))?.hash).toBe(long.card.hash)
    d.sendText(d.owner, `n ${long.card.code}`, { quote: long.notice })
    await expect.poll(() => decisions.get(longApprovalCommand)).toBe('decline')
    expect(await queued(long.id)).toBeUndefined()
    await cancel(long.id)

    const patch = await next('沙盒权限改文件')
    await outbound(() => d.sendText(d.owner, `y ${patch.card.code}`, { quote: completeNotice }),
      reply => reply === '这条请求已经处理过了或已经过期。请直接回「y 码」或「n 码」处理仍在等待的请求。')
    expect((await queued(patch.id))?.hash).toBe(patch.card.hash)
    expect(patch.card.prompt === `${patch.title} · ${patch.id}\nfileChange\n${patchFile}\n{"type":"update"}\n${patchDiff}\nExecution environment: local`).toBe(true)
    const patchText = await lookup(patch.id, patch.card.hash)
    expect(patchText.includes(JSON.stringify(patchFile) + '（修改）')).toBe(true)
    expect(patchText).toContain(WECHAT_PERMISSION_INCOMPLETE)
    expect(patchText.includes('SANDBOX_PRIVATE_DIFF')).toBe(false)
    expect(await desktop('POST', '/v1/permissions/resolve', { hash: patch.card.hash, decision: 'allow' })).toEqual({ status: 200, body: { ok: true } })
    await expect.poll(() => decisions.get(patchFile)).toBe('accept')
    expect(await queued(patch.id)).toBeUndefined()
    expect(d.log().some(line => line.includes(privateApprovalEvidence) || /SANDBOX_INLINE_APPROVAL|SANDBOX_PRIVATE_DIFF|SANDBOX_APPROVAL_FILE/.test(line))).toBe(false)
    // The same owner routes must carry Claude's command options through a long, reject-only card.
    const claude = await next(claudeApprovalTitle, 'claude')
    expect(claude.notice).not.toMatch(/run_in_background|timeout|description|7254319|sandboxapprovaldescriptionfixture/)

    const at = d.ilink.outbox().length
    d.sendText(d.owner, `y ${claude.card.code}`, { contextToken: 'approval-fresh-context' })
    const feedback = () => d.ilink.outbox().slice(at).find(m => m.text?.startsWith('待批 / Approval') && m.text.includes(WECHAT_PERMISSION_INCOMPLETE))
    await expect.poll(() => Boolean(feedback())).toBe(true)
    expect(feedback()?.raw).toMatchObject({ msg: { context_token: 'approval-fresh-context' } })

    const claudeDetailPath = `/v1/matter?id=${claude.id}`
    const claudePhone = makeProtocolClient({ open: d.phoneRelay.openPhone, token: PHONE_TOKEN })
    try {
      const desk = await desktop('GET', claudeDetailPath)
      const mobile = await claudePhone.request({ method: 'GET', path: claudeDetailPath })
      expect([desk.status, mobile.status]).toEqual([200, 200])
      for (const body of [desk.body, mobile.json()]) {
        const [permission] = MatterDetail.parse(body).permissions
        expect(permission?.display?.body.kind).toBe('command')
        expect(permission?.display?.extra).toEqual([
          { name: 'run_in_background', value: 'true' }, { name: 'timeout', value: '7254319' },
          { name: 'description', value: claudeApprovalDescription },
        ])
      }
      d.sendText(d.owner, `n ${claude.card.code}`)
      await expect.poll(async () => MatterDetail.parse((await desktop('GET', claudeDetailPath)).body).permissions).toHaveLength(0)
      const history = await desktop('GET', '/v1/matter/owner-chat')
      expect(history.status).toBe(200)
      expect(JSON.stringify(history.body)).not.toMatch(/run_in_background|7254319|sandboxapprovaldescriptionfixture/)
      expect(d.query('SELECT id FROM messages WHERE instr(text,?) > 0 OR instr(text,?) > 0 OR instr(text,?) > 0',
        'run_in_background', '7254319', claudeApprovalDescription)).toEqual([])
    } finally { claudePhone.close() }
  })

  // S3b(一件事一次提议;主人点头的「任务做完时人在电脑前 ⇒ 先只在桌面提示,10 分钟没看再推手机」):沙盒里 10 分钟缩成 2 秒。
  // 桌面 app 开着(这里每拍拉一次 attention,和桌面一样)⇒ 桌面那一级由它自己弹,daemon 不另弹(沙盒里也就不会真弹系统通知)。
  // 这里**不**用 GET /v1/workbench/task 等状态 —— 桌面读详情就算「在电脑上看过了」;等状态看 attention 里的 progress。
  // win32 不跑:要 Codex 在工作台里做完一件事 —— 同上。
  it.skipIf(process.platform === 'win32')('owner at the desk: a finished task is shown on the desktop only; the App push waits, goes out once when nobody looked (one ledger row: desktop+app), and never goes out when the owner opened it on the desktop', async () => {
    await rebootForS2({ quiet: false, phone: true, atDesk: true })
    const since = Date.now()
    const phaseOf = async (taskId: string) => (await desktop<{ progress?: Array<{ id: string; phase: string }> }>('GET', '/v1/workbench/attention')).body.progress?.find(p => p.id === taskId)?.phase
    d.sendText(d.owner, '任务 项目')
    const list = await d.waitForOutbound(m => texts(m, d.owner).some(t => t.includes('选择要工作的项目')), 15_000)
    const projectId = texts(list, d.owner).filter(t => t.includes('选择要工作的项目')).at(-1)!.match(/demo · (p-[a-f0-9]{20})/)![1]
    const dispatch = async (n: number, what: string) => {
      d.sendText(d.owner, `任务 新建 ${projectId} 用 @codex ${what}`)
      const ack = await d.waitForOutbound(m => texts(m, d.owner).filter(t => t.startsWith('已接下这件事')).length >= n, 15_000)
      const id = texts(ack, d.owner).filter(t => t.startsWith('已接下这件事')).at(-1)!.match(/已接下这件事 · ([a-f0-9]{8})/)![1]!
      await expect.poll(() => phaseOf(id), { timeout: 30_000 }).toBe('replied')
      return id
    }
    const row = (taskId: string) => d.query<{ ref: string; outcome: string; channel: string | null }>("SELECT ref, outcome, channel FROM speech_log WHERE at >= ? AND ref LIKE ?", since, `turn:${taskId}:%`)

    // 没人看:做完那一刻只在桌面(账上一行,通道 desktop),App 那一条在 speech_pending 里等;2 秒后推一次,账还是那一行(desktop+app)
    const unseen = await dispatch(1, '再写一份笔记')
    await expect.poll(() => row(unseen).map(r => r.channel), { timeout: 15_000 }).toEqual(['desktop'])
    expect(pushesFor(unseen)).toEqual([])
    expect(d.query("SELECT 1 FROM speech_pending WHERE lane = 'push' AND ref LIKE ?", `later:task_done:${unseen}%`)).toHaveLength(1)
    await expect.poll(() => pushesFor(unseen).length, { timeout: 15_000 }).toBe(1)
    await expect.poll(() => row(unseen), { timeout: 5_000 }).toEqual([{ ref: expect.stringMatching(new RegExp(`^turn:${unseen}:\\d+$`)), outcome: 'allowed', channel: 'desktop+app' }])
    await expect.poll(() => d.query("SELECT 1 FROM speech_pending WHERE lane = 'push'"), { timeout: 5_000 }).toEqual([])   // 推完才删

    // 在桌面上打开看了(桌面读这件事的详情):到点不推,等着的那一条清掉;账一行,通道只有 desktop
    const seen = await dispatch(2, '写第三份笔记')
    await expect.poll(() => row(seen).map(r => r.channel), { timeout: 15_000 }).toEqual(['desktop'])
    expect((await desktop('GET', `/v1/matter?id=${seen}`)).status).toBe(200)
    await expect.poll(() => d.log().some(l => new RegExp(`push not escalated — seen on desktop \\(later:task_done:${seen}`).test(l)), { timeout: 15_000 }).toBe(true)
    expect(d.query("SELECT 1 FROM speech_pending WHERE lane = 'push'")).toEqual([])
    await new Promise(r => setTimeout(r, 1_000))
    expect(pushesFor(seen)).toEqual([])
    expect(row(seen).map(r => r.channel)).toEqual(['desktop'])
    expect(pushesFor(unseen)).toHaveLength(1)

    // S3c:详情已在屏幕上,完成后桌面显式确认;不靠再次读取详情。
    const foreground = await dispatch(3, '写第四份笔记')
    await expect.poll(() => row(foreground).map(r => r.channel), { timeout: 15_000 }).toEqual(['desktop'])
    expect((await desktop('POST', '/v1/matter/seen', { id: foreground, surface: 'desktop' })).status).toBe(200)
    for (let i = 0; i < 2; i++) expect((await desktop('POST', '/v1/matter/seen', { id: foreground })).status).toBe(200)
    await expect.poll(() => d.log().some(l => l.includes('push not escalated — seen on desktop') && l.includes(foreground)), { timeout: 15_000 }).toBe(true)
    expect(pushesFor(foreground)).toEqual([])
    expect(row(foreground).map(r => r.channel)).toEqual(['desktop'])
    expect(d.query("SELECT 1 FROM speech_pending WHERE lane = 'push'")).toEqual([])
  })

  it('S4 clock: the due brief fixture sends once at the exact Shanghai midnight that failed in CI', async () => {
    // 独立于上面那条时间线,可单独 -t 复现。不能只缩短 tick:旧 now-60s 夹具在这个时刻永远等不到当天早报。
    await d.stop()
    const at = Date.parse('2026-11-08T16:00:31.912Z') // 上海 11-09 00:00:31.912,CI #878 的开机时刻
    vi.setSystemTime(at)
    try {
      d = await startRealShapedDaemon({
        claudeScript,
        scheduledJobsIntervalMs: 200,
        seedFiles: { 'scheduled-jobs.json': fixedBriefJobs(at) },
      })
      await expect.poll(() => d.query("SELECT spoken_at FROM speech_log WHERE kind='brief' AND spoken_at IS NOT NULL"), { timeout: 15_000 }).toEqual([{ spoken_at: at }])
      await expect.poll(() => JSON.parse(readFileSync(join(d.stateDir, 'scheduled-jobs-state.json'), 'utf8')).jobs.j991, { timeout: 5_000 }).toMatchObject({ lastRunDay: '2026-11-09', lastStatus: 'sent', failStreak: 0 })
      expect(texts(d.ilink.outbox(), d.owner).filter(t => t === FIXED_BRIEF_REPLY)).toHaveLength(1)
      await new Promise(r => setTimeout(r, 600)) // 再过三拍:同一日只发一次
      expect(d.query("SELECT spoken_at FROM speech_log WHERE kind='brief' AND spoken_at IS NOT NULL")).toEqual([{ spoken_at: at }])
      expect(texts(d.ilink.outbox(), d.owner).filter(t => t === FIXED_BRIEF_REPLY)).toHaveLength(1)
      expect(unexpectedOutbound(d.fence.blocked())).toEqual([])
    } finally {
      vi.useRealTimers()
      await d.stop()
    }
  })

  it('reuses a successful Claude turn confirmation after restart and reports it in connections and /mode', async () => {
    await d.stop()
    const backgroundEval = vi.fn(async () => 'ok')
    const moderatorScript = { onEval: backgroundEval }
    const options = { claudeScript, codexScript, moderatorScript, agentConfigPatch: { model: 'sandbox-default-model' } }
    d = await startRealShapedDaemon({ ...options, seedFiles: { 'projects.json': PROJECTS } })

    const recordPath = join(d.stateDir, 'first-use-probes.json')
    await expect.poll(async () => (await d.health()).guard).toMatchObject({ safe: true })
    d.sendText(d.owner, '沙盒你好，确认连接')
    await d.waitForOutbound(msgs => texts(msgs, d.owner).includes('主人好,我在。'), 15_000)
    expect(backgroundEval).not.toHaveBeenCalledWith('只回复两个字母:ok')
    const record = JSON.parse(readFileSync(recordPath, 'utf8')).claude[0]
    expect(record).toMatchObject({ model: 'sandbox-default-model', at: expect.any(Number) })
    const fresh = await desktop<ConnectionsSnapshot>('GET', '/v1/connections')
    expect(fresh.body.capabilities?.find(c => c.id === 'brain')).toMatchObject({
      code: 'brain.probe_turn', reason: expect.stringContaining('已通过对话确认连接'),
    })

    const stateDir = d.stateDir
    await d.stop({ keepState: true })
    d = await startRealShapedDaemon({ ...options, stateDir })
    await expect.poll(async () => (await d.health()).guard).toMatchObject({ safe: true })
    const reused = await desktop<ConnectionsSnapshot>('GET', '/v1/connections')
    const timestamp = new Date(record.at).toLocaleString('zh-CN', { hour12: false })
    const note = `沿用上次的结果（${timestamp}）`
    expect(reused.body.capabilities?.find(c => c.id === 'brain')).toMatchObject({
      code: 'brain.probe_history', params: { at: record.at }, reason: expect.stringContaining(note),
    })
    d.sendText(d.owner, '/mode')
    await d.waitForOutbound(msgs => texts(msgs, d.owner).some(text => text.includes(note)), 15_000)
    d.sendText(d.owner, '沙盒你好，重启后再聊')
    await d.waitForOutbound(msgs => texts(msgs, d.owner).includes('主人好,我在。'), 15_000)
    expect(backgroundEval).not.toHaveBeenCalledWith('只回复两个字母:ok')
    expect(unexpectedOutbound(d.fence.blocked())).toEqual([])
  })

  it('confirms Codex through real chat and immediately retries on the next owner message', async () => {
    await d.stop()
    const dispatch = vi.fn(async (prompt: string) => {
      if (said(prompt) === 'Codex 第一句') throw new Error('HTTP error: 529 overloaded')
      if (said(prompt) === 'Codex 版本') throw new Error('This model requires a newer version of Codex.')
      if (said(prompt) === 'Codex 额度') throw new Error('HTTP error: 429 insufficient_quota')
      if (said(prompt) === 'Codex 认证') throw new Error('HTTP error: 403 Forbidden')
      return { toolCalls: [], finalText: 'Codex 真实回复。' }
    })
    const evalPrompt = vi.fn(async () => 'ok')
    d = await startRealShapedDaemon({
      // This fixture exercises the --version fallback without binding the test to the host CLI's release.
      claudeScript, codexScript: { onDispatch: dispatch, codexUserAgent: 'scripted' }, moderatorScript: { onEval: evalPrompt },
      agentConfigPatch: { provider: 'codex', model: 'scripted-model' },
      modes: { [SANDBOX_OWNER]: { kind: 'solo', provider: 'codex' } },
      seedFiles: { 'projects.json': PROJECTS },
    })
    await expect.poll(async () => (await d.health()).guard).toMatchObject({ safe: true })
    const brain = async () => (await desktop<ConnectionsSnapshot>('GET', '/v1/connections')).body.capabilities?.find(c => c.id === 'brain')
    expect(await brain()).toMatchObject({
      code: 'brain.probe_awaiting_turn', reason: expect.stringContaining('还没用过，第一次对话时确认'),
    })
    d.sendText(d.owner, '/mode')
    await d.waitForOutbound(m => texts(m, d.owner).some(t => t.includes('还没用过，第一次对话时确认')), 15_000)
    expect(dispatch).not.toHaveBeenCalled()
    expect(evalPrompt).not.toHaveBeenCalledWith('只回复两个字母:ok')
    const path = join(d.stateDir, 'first-use-probes.json')
    expect(existsSync(path)).toBe(false)

    d.sendText(d.owner, 'Codex 第一句')
    await d.waitForOutbound(m => texts(m, d.owner).some(t => t.includes('Codex 暂时忙不过来')), 15_000)
    expect(existsSync(path)).toBe(false)
    d.sendText(d.owner, 'Codex 第二句')
    await d.waitForOutbound(m => texts(m, d.owner).includes('Codex 真实回复。'), 15_000)
    await expect.poll(brain, { timeout: 12_000 }).toMatchObject({ code: 'brain.probe_turn' })
    expect(JSON.parse(readFileSync(path, 'utf8')).codex).toEqual([expect.objectContaining({ model: 'scripted-model' })])

    d.sendText(d.owner, 'Codex 额度')
    await d.waitForOutbound(m => texts(m, d.owner).some(t => t.includes('额度用完了')), 15_000)
    d.sendText(d.owner, 'Codex 版本')
    await d.waitForOutbound(m => texts(m, d.owner).some(t => t.includes('请检查 CLI 版本或换一个模型')), 15_000)
    expect(JSON.parse(readFileSync(path, 'utf8')).codex).toBeUndefined()
    d.sendText(d.owner, 'Codex 认证')
    await d.waitForOutbound(m => texts(m, d.owner).some(t => t.includes('检查一下账号或密钥')), 15_000)
    expect(dispatch.mock.calls.map(([prompt]) => said(prompt))).toEqual(['Codex 第一句', 'Codex 第二句', 'Codex 额度', 'Codex 版本', 'Codex 认证'])
    expect(unexpectedOutbound(d.fence.blocked())).toEqual([])
  })

  it('a first Claude turn overload reaches the owner and connections, then the next sentence confirms', async () => {
    await d.stop()
    const backgroundEval = vi.fn(async () => 'ok')
    const dispatch = vi.fn(async (prompt: string) => {
      if (said(prompt) === 'Claude 第一句') throw new Error('API Error: 529 overloaded')
      return { toolCalls: [], finalText: 'Claude 真实回复。' }
    })
    d = await startRealShapedDaemon({
      claudeScript: { onDispatch: dispatch }, codexScript,
      seedFiles: { 'projects.json': PROJECTS },
      moderatorScript: { onEval: backgroundEval },
    })
    await expect.poll(async () => (await d.health()).guard).toMatchObject({ safe: true })
    expect(dispatch).not.toHaveBeenCalled()
    const brain = async () => (await desktop<ConnectionsSnapshot>('GET', '/v1/connections')).body.capabilities?.find(c => c.id === 'brain')
    expect((await desktop<ConnectionsSnapshot>('GET', '/v1/connections')).body.brain).toMatchObject({ provider: 'claude', model: null })
    d.sendText(d.owner, '/mode')
    await d.waitForOutbound(m => texts(m, d.owner).some(text => text.includes('还没用过，第一次对话时确认')), 15_000)
    d.sendText(d.owner, 'Claude 第一句')
    await d.waitForOutbound(m => texts(m, d.owner).some(t => t.includes('Claude 暂时忙不过来')), 15_000)
    await expect.poll(brain, { timeout: 12_000 }).toMatchObject({
      state: 'fallback', code: 'brain.probe_transient', params: { name: 'Claude', cause: 'server_error' },
      reason: expect.stringContaining('暂时忙不过来（529），再发一句就会重试'),
    })
    d.sendText(d.owner, 'Claude 第二句')
    await d.waitForOutbound(m => texts(m, d.owner).includes('Claude 真实回复。'), 15_000)
    await expect.poll(brain, { timeout: 12_000 }).toMatchObject({ code: 'brain.probe_turn' })
    expect((await desktop<ConnectionsSnapshot>('GET', '/v1/connections')).body.brain).toMatchObject({ provider: 'claude', model: 'sandbox-claude' })
    expect(dispatch.mock.calls.map(([prompt]) => said(prompt))).toEqual(['Claude 第一句', 'Claude 第二句'])
    expect(backgroundEval).not.toHaveBeenCalledWith('只回复两个字母:ok')
    expect(unexpectedOutbound(d.fence.blocked())).toEqual([])
  })

  it('releases the Codex session after a structured unauthorized error with connection wording', async () => {
    await d.stop()
    let sessionStarts = 0
    d = await startRealShapedDaemon({
      claudeScript,
      codexScript: {
        async onDispatch(prompt) {
          if (said(prompt) === 'Codex 结构化认证失败') return {
            toolCalls: [], finalText: '',
            codexSteps: [{ notify: { method: 'error', params: {
              willRetry: false, error: { message: 'failed to connect', codexErrorInfo: 'unauthorized' },
            } } }],
          }
          return { toolCalls: [], finalText: 'Codex 新会话已回复。' }
        },
      },
      recordCodexSpawnOptions: () => { sessionStarts++ },
      moderatorScript: { onEval: async () => 'ok' },
      agentConfigPatch: { provider: 'codex', model: 'scripted-model' },
      modes: { [SANDBOX_OWNER]: { kind: 'solo', provider: 'codex' } },
      seedFiles: { 'projects.json': PROJECTS },
    })
    await expect.poll(async () => (await d.health()).guard).toMatchObject({ safe: true })
    d.sendText(d.owner, 'Codex 结构化认证失败')
    await expect.poll(() => texts(d.ilink.outbox(), d.owner).some(t => t.includes('检查一下账号或密钥')), { timeout: 15_000 }).toBe(true)
    expect(sessionStarts).toBe(1)
    d.sendText(d.owner, 'Codex 认证恢复后重试')
    await expect.poll(() => texts(d.ilink.outbox(), d.owner).includes('Codex 新会话已回复。'), { timeout: 15_000 }).toBe(true)
    expect(sessionStarts).toBe(2)
    expect(unexpectedOutbound(d.fence.blocked())).toEqual([])
  })

  it('queues a Claude CLI version check through the daemon TurnRecord hook', async () => {
    await d.stop()
    d = await startRealShapedDaemon({
      claudeScript: {
        async onDispatch() { throw new Error('Please update Claude Code.') },
      },
      codexScript,
      moderatorScript: { onEval: async () => 'ok' },
      modes: { [SANDBOX_OWNER]: { kind: 'solo', provider: 'claude' } },
      seedFiles: { 'projects.json': PROJECTS },
    })
    await expect.poll(async () => (await d.health()).guard).toMatchObject({ safe: true })
    const state = makeFileStateStore(d.stateDir)
    expect(state.load().claude.reactiveAt).toBeNull()
    d.sendText(d.owner, 'Claude 版本检查')
    await expect.poll(() => texts(d.ilink.outbox(), d.owner).some(t => t.includes('请检查 CLI 版本或换一个模型')), { timeout: 15_000 }).toBe(true)
    await expect.poll(() => state.load().claude.reactiveAt).toEqual(expect.any(String))
    expect(unexpectedOutbound(d.fence.blocked())).toEqual([])
  })

  it('account: the default configuration reports disabled', async () => {
    await d.stop()
    d = await startRealShapedDaemon({ seedFiles: {
      'settings-devices.json': JSON.stringify({ [NOTEBOOK_PHONE_TOKEN]: { created_at: '2026-11-01T00:00:00.000Z' } }),
    } })
    await expect.poll(() => d.phoneRelay.logins()).toBeGreaterThan(0)
    const disabledJoin = d.phoneRelay.openJoin()
    try {
      const error = new Promise<unknown>(resolve => disabledJoin.onMessage(raw => resolve(JSON.parse(raw))))
      disabledJoin.onOpen(() => {})
      expect(await error).toEqual({ error: 'join_unsupported' })
      expect(d.phoneRelay.controls().some(frame => 'join_cap' in frame)).toBe(false)
    } finally { disabledJoin.close() }
    const disabledDecision = { requestId: 'unknown', decision: 'deny' }
    expect(await desktop('GET', '/v1/account/phone-joins')).toEqual({ status: 503, body: { error: 'join_unavailable' } })
    expect(await desktop('POST', '/v1/account/phone-joins/resolve', disabledDecision))
      .toEqual({ status: 503, body: { error: 'join_unavailable' } })
    const snapshots = vi.fn()
    const topicErrors = vi.fn()
    const paired = makeProtocolClient({ open: d.phoneRelay.openPhone, token: NOTEBOOK_PHONE_TOKEN, onSubscriptionError: topicErrors })
    try {
      paired.subscribe('phone-joins', snapshots)
      const decision = await paired.request({ method: 'POST', path: '/v1/phone/joins/resolve', body: JSON.stringify(disabledDecision) })
      expect(decision.status).toBe(503)
      expect(decision.json()).toEqual({ error: 'join_unavailable' })
      await expect.poll(() => topicErrors.mock.calls).toEqual([['phone-joins', 'join_unavailable']])
      expect(snapshots).not.toHaveBeenCalled()
    } finally { paired.close() }
    const status = { state: 'disabled' }
    expect(await desktop('GET', '/v1/account')).toEqual({ status: 200, body: status })
    for (const operation of ['login', 'join', 'logout', 'login/cancel']) {
      expect(await desktop('POST', '/v1/account/' + operation)).toEqual({
        status: 200, body: { ok: false, status, error: 'account_disabled' },
      })
    }
    for (const path of ['/v1/device/code', '/v1/device/token', '/v1/computers/join/challenge', '/v1/computers/join', '/v1/me', '/v1/token/refresh', '/v1/logout']) {
      expect(d.internet.hits(path)).toBe(0)
    }
    expect(unexpectedOutbound(d.fence.blocked())).toEqual([])
  })
})

describe('account phone approval surfaces on the full daemon', { timeout: 30_000 }, () => {
  const list = '/v1/account/phone-joins'
  const desktopResolve = '/v1/account/phone-joins/resolve'
  const phoneResolve = '/v1/phone/joins/resolve'
  const decision = (requestId: string, action: 'allow' | 'deny') => ({ requestId, decision: action })
  type Phone = ReturnType<typeof makeProtocolClient>
  const resolveOnPhone = async (phone: Phone, input: ReturnType<typeof decision>) => {
    const r = await phone.request({ method: 'POST', path: phoneResolve, body: JSON.stringify(input) })
    return { status: r.status, body: r.json() }
  }
  let chatToken: string | undefined
  const pairedPhone = () => makeProtocolClient({ open: d.phoneRelay.openPhone, token: NOTEBOOK_PHONE_TOKEN })

  beforeAll(async () => {
    await d.stop()
    d = await boot({ recordSessionAuth: auth => {
      if (auth.tier === 'admin' && auth.sessionKey.endsWith('/' + SANDBOX_OWNER)) chatToken = auth.token
    } })
    await vi.waitFor(() => expect(d.phoneRelay.controls().some(frame => 'join_cap' in frame)).toBe(true))
    expect((await desktop('POST', '/v1/account/login')).body.ok).toBe(true)
    await vi.waitFor(async () => expect((await desktop('GET', '/v1/account')).body)
      .toMatchObject({ state: 'signed_in', joined: true }), { timeout: 5000 })
  }, 60_000)

  async function waitingPhone(phoneName: string) {
    const computerId = loadOrCreateRelayIdentity(d.stateDir).id
    const phone = await joinPhone(d, computerId)
    const requestId = b64uEncode(crypto.getRandomValues(new Uint8Array(16)))
    try {
      phone.send({ type: 'begin', requestId, phoneName, accessToken: fakeAccountAccessToken(Date.now()) })
      const pending = await phone.next()
      if (pending.type !== 'status' || pending.state !== 'pending' || !pending.checkCode) throw new Error('join request is not pending')
      return { phone, requestId, phoneName, code: pending.checkCode, expiresAt: pending.expiresAt, computerId }
    } catch (error) { phone.close(); throw error }
  }

  it('lets the desktop approve, notifies a paired offline phone by encrypted push, then connects the new phone', async () => {
    const offline = pairedPhone()
    try {
      const registration = await offline.request({ method: 'POST', path: '/v1/phone/push/register',
        body: JSON.stringify({ platform: 'apns_sandbox', token: 'a1'.repeat(32) }) })
      expect(registration.status).toBe(200)
    } finally { offline.close() }

    const { phone, ...expected } = await waitingPhone('桌面允许的手机')
    try {
      const view = await desktop('GET', list)
      expect(view.status).toBe(200)
      expect(PhoneJoinsSnapshot.parse(view.body).items).toEqual([expect.objectContaining(expected)])
      await expect.poll(() => pushesFor('phone_join').length).toBe(1)
      const frame = pushesFor('phone_join')[0]!.push as { device: string; sealed: SealedPush }
      expect(frame.device).toBe(deviceIdOf(NOTEBOOK_PHONE_TOKEN))
      expect(JSON.stringify(frame)).not.toContain(expected.code)
      const payload = PushPlaintext.parse(openPush(derivePushKey(NOTEBOOK_PHONE_TOKEN), frame.sealed, Date.now()))
      expect(payload).toMatchObject({ kind: 'phone_join', ts: expect.any(Number), requestId: expected.requestId })
      expect(JSON.stringify(payload)).not.toContain(expected.code)

      expect(await desktop('POST', desktopResolve, decision(expected.requestId, 'allow')))
        .toEqual({ status: 200, body: { state: 'approved' } })
      expect(await desktop('GET', list)).toEqual({ status: 200, body: { items: [] } })
      const offer = await phone.next()
      if (offer.type !== 'offer') throw new Error('join offer missing')
      expect(offer.requestId).toBe(expected.requestId)
      phone.send({ type: 'received', requestId: expected.requestId, requestHash: offer.requestHash, deviceId: offer.deviceId })
      expect(await phone.next()).toMatchObject({ state: 'paired' })
      const connected = makeProtocolClient({ open: d.phoneRelay.openPhone, token: offer.deviceToken })
      try { expect((await connected.request({ method: 'GET', path: '/set/api/state' })).status).toBe(200) }
      finally { connected.close() }
    } finally { phone.close() }
  })

  it('allows only the paired v2 phone to deny and returns denied to the new phone', async () => {
    d.sendText(d.owner, '检查手机审批权限')
    await expect.poll(() => !!chatToken, { timeout: 8000 }).toBe(true)
    if (!chatToken) throw new Error('sandbox chat token was not minted')
    const session = makeProtocolClient({ open: d.phoneRelay.openPhone, token: chatToken })
    const { phone, requestId } = await waitingPhone('已配对手机拒绝的请求')
    const paired = pairedPhone()
    const guest = makeProtocolClient({ open: d.phoneRelay.openPhone, token: 'unknown-guest' })
    let link: Phone | undefined
    try {
      const input = decision(requestId, 'deny')
      const issued = await desktop<{ url: string }>('POST', '/v1/phone/link')
      expect(issued.status).toBe(200)
      const linkToken = new URLSearchParams(new URL(issued.body.url).hash.slice(1)).get('t')
      if (!linkToken) throw new Error('sandbox link was not issued')
      const linkEvents = vi.fn(), linkErrors = vi.fn()
      link = makeProtocolClient({ open: d.phoneRelay.openPhone, token: linkToken, onSubscriptionError: linkErrors })
      link.subscribe('phone-joins', linkEvents)
      expect(await resolveOnPhone(link, input)).toEqual({ status: 403, body: { error: 'route_not_allowed' } })
      await expect.poll(() => linkErrors.mock.calls).toEqual([['phone-joins', 'topic_not_allowed']])
      expect(linkEvents).not.toHaveBeenCalled()
      await expect(resolveOnPhone(guest, input)).rejects.toThrow('auth_failed')
      await expect(resolveOnPhone(session, input)).rejects.toThrow('auth_failed')
      const { baseUrl } = readApiInfo(d.stateDir)!
      const headers = { authorization: `Bearer ${chatToken}`, 'content-type': 'application/json' }
      expect((await fetch(baseUrl + list, { headers })).status).toBe(403)
      expect((await fetch(baseUrl + desktopResolve, { method: 'POST', headers, body: JSON.stringify(input) })).status).toBe(403)
      expect((await desktop('POST', phoneResolve, input)).status).toBe(404)
      for (const client of [paired, link]) {
        expect((await client.request({ method: 'GET', path: list })).status).toBe(403)
        expect((await client.request({ method: 'POST', path: desktopResolve, body: JSON.stringify(input) })).status).toBe(403)
      }

      expect(await resolveOnPhone(paired, decision('unknown', 'deny'))).toEqual({ status: 404, body: { error: 'not_found' } })
      expect(await resolveOnPhone(paired, input)).toEqual({ status: 200, body: { state: 'denied' } })
      expect(await phone.next()).toMatchObject({ state: 'denied' })
      expect(await resolveOnPhone(paired, input)).toEqual({ status: 409, body: { error: 'already_resolved', state: 'denied' } })
      expect(await desktop('POST', desktopResolve, input)).toEqual({ status: 409, body: { error: 'already_resolved', state: 'denied' } })
    } finally { paired.close(); link?.close(); guest.close(); session.close(); phone.close() }
  })

  it('sends full snapshots on subscribe and reconnect, and clears the card after a three-entry race', async () => {
    const { phone, ...expected } = await waitingPhone('等三个入口决定')
    const observer = pairedPhone()
    let disconnect: () => void = () => {}
    const client = makeProtocolClient({
      token: NOTEBOOK_PHONE_TOKEN,
      open: () => {
        const socket = d.phoneRelay.openPhone()
        return { ...socket, onClose(callback) {
          socket.onClose(callback)
          disconnect = () => { socket.close(); callback() }
        } }
      },
    })
    const snapshots: unknown[] = []
    const pending = { items: [expect.objectContaining(expected)] }
    try {
      const other = vi.fn()
      observer.subscribe('phone-joins', other)
      await expect.poll(() => other.mock.calls.map(call => call[0])).toEqual([pending])
      client.subscribe('phone-joins', snapshot => snapshots.push(PhoneJoinsSnapshot.parse(snapshot)))
      await expect.poll(() => snapshots).toEqual([pending])
      disconnect()
      await expect.poll(() => snapshots).toEqual([pending, pending])

      const before = d.ilink.outbox().length
      const input = decision(expected.requestId, 'deny')
      const [desk, device, wechat] = await Promise.all([
        desktop('POST', desktopResolve, decision(expected.requestId, 'allow')),
        resolveOnPhone(client, input),
        (async () => {
          d.sendText(d.owner, '允许 ' + expected.code)
          const reply = await d.waitForOutbound(rows => texts(rows.slice(before), d.owner).some(text =>
            text === '已允许连接 ' + expected.phoneName || text === '码不对、请求已处理或已过期'))
          return texts(reply.slice(before), d.owner).includes('已允许连接 ' + expected.phoneName)
        })(),
      ])
      expect([desk.status === 200, device.status === 200, wechat].filter(Boolean)).toHaveLength(1)
      for (const result of [desk, device]) {
        if (result.status !== 200) expect(result).toEqual({
          status: 409, body: { error: 'already_resolved', state: device.status === 200 ? 'denied' : 'approved' },
        })
      }
      expect(await phone.next()).toMatchObject(device.status === 200 ? { state: 'denied' } : { type: 'offer' })
      await expect.poll(() => snapshots).toEqual([pending, pending, { items: [] }])
      expect(await desktop('GET', list)).toEqual({ status: 200, body: { items: [] } })
      expect(unexpectedOutbound(d.fence.blocked())).toEqual([])
    } finally { observer.close(); client.close(); phone.close() }
  })
})

it('runs the App join client through paired-phone approval and ordinary device authentication', { timeout: 60_000 }, async () => {
  await d.stop()
  d = await boot()
  await expect.poll(() => d.phoneRelay.controls().some(frame => 'join_cap' in frame), { timeout: 8_000 }).toBe(true)
  expect((await desktop('POST', '/v1/account/login')).body.ok).toBe(true)
  await expect.poll(async () => (await desktop('GET', '/v1/account')).body, { timeout: 8_000 }).toMatchObject({ state: 'signed_in', joined: true })

  const computerId = loadOrCreateRelayIdentity(d.stateDir).id
  const relayOrigin = 'wss://sandbox.example.test'
  const disk = new Map<string, string>()
  const secure = {
    getItemAsync: async (key: string) => disk.get(key) ?? null,
    setItemAsync: async (key: string, value: string) => { disk.set(key, value) },
    deleteItemAsync: async (key: string) => { disk.delete(key) },
  }
  const connect = (_url: string, token: string) => makeProtocolClient({ open: d.phoneRelay.openPhone, token })
  const storage = makeJoinStorage(secure, {})
  const index = makeComputerPairings(secure)
  const client = new PhoneJoinClient({
    relayOrigin, storage, open: url => {
      if (url !== relayOrigin + '/v2/join?id=' + computerId) throw new Error('unexpected_sandbox_relay')
      return d.phoneRelay.openJoin()
    },
    authenticate: (record, signal) => authenticateJoinedDevice(record, connect, signal),
  })
  const paired = makeLiveBackend({ open: d.phoneRelay.openPhone, token: NOTEBOOK_PHONE_TOKEN })
  const lifetime = new AbortController()
  client.bind({
    accountId: FAKE_ACCOUNT_ID, origin: 'https://account.example.test', signal: lifetime.signal,
    accessToken: async () => fakeAccountAccessToken(Date.now()),
  }, async (record, current) => { await index.save(record, current) })

  let cards: PendingPhoneJoin[] = []
  const off = paired.subscribe('phone-joins', snapshot => { cards = PhoneJoinsSnapshot.parse(snapshot).items })
  try {
    await client.setForeground(true)
    await client.enter({ computerId, name: 'Sandbox computer', phoneName: 'Sandbox App iPhone' })
    await expect.poll(() => client.getSnapshot(), { timeout: 8_000 }).toMatchObject({ phase: 'pending' })
    await expect.poll(() => cards, { timeout: 8_000 }).toHaveLength(1)
    expect(client.getSnapshot()).toMatchObject({ code: cards[0]!.code, expiresAt: cards[0]!.expiresAt })
    expect((await index.load()).computers).toHaveLength(0)
    expect(await paired.resolvePhoneJoin!({ requestId: cards[0]!.requestId, decision: 'allow' })).toBe('approved')
    await expect.poll(() => client.getSnapshot(), { timeout: 8_000 }).toMatchObject({ phase: 'connected' })
    await expect.poll(() => cards, { timeout: 8_000 }).toHaveLength(0)
    const current = (await index.load()).active
    expect(current?.daemonId).toBe(computerId)
    expect((await storage.load()).pending).toHaveLength(0)
    expect((await storage.load()).attempt).toBeUndefined()
    expect(unexpectedOutbound(d.fence.blocked())).toEqual([])
  } finally {
    client.setForeground(false)
    lifetime.abort()
    off()
    paired.dispose()
  }
})

it.skipIf(process.platform==='win32')('standing goals: routes, scoped evidence, interruption recovery and the machine slot', async () => {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(),'standing-goal-sandbox-')))
  const source = join(scratch,'source'), repo = join(scratch,'clone')
  const git = (cwd: string, ...args: string[]) => execFileSync('git',
    ['-c','core.hooksPath=/dev/null','-c','user.name=Sandbox','-c','user.email=sandbox@example.invalid',...args],{cwd,stdio:'pipe'})
  mkdirSync(source)
  git(source,'init','-q','-b','main')
  writeFileSync(join(source,'page.txt'),'old\n')
  mkdirSync(join(source,'web'))
  for (const path of ['visible','hidden']) writeFileSync(join(source,'web',path+'.txt'),'old\n')
  writeFileSync(join(scratch,'outside.txt'),'private\n')
  symlinkSync(join(scratch,'outside.txt'),join(source,'link.txt'))
  git(source,'add','.'); git(source,'commit','-qm','fixture')
  git(scratch,'clone','-q','--local',source,repo)
  let clock=Date.parse('2026-11-30T14:00:00Z')
  let send: 'write'|'link'|'shell'|'hold' = 'write'
  const requests: string[] = []
  const evidenceSent: (string|undefined)[] = []
  let recovery: Awaited<ReturnType<NonNullable<RealShapedOpts['standingGoalTransport']>['recover']>> = 'unaccepted'
  const recoveryIds: string[] = []
  const transport: NonNullable<RealShapedOpts['standingGoalTransport']> = {
    provider:'claude',
    admit:()=>true,
    recover:async id=>{recoveryIds.push(id);return recovery},
    async run(input) {
      requests.push(input.requestId)
      evidenceSent.push(input.previousEvidence)
      if (send==='hold') {
        if (!input.signal.aborted) await new Promise<void>(ok=>input.signal.addEventListener('abort',()=>ok(),{once:true}))
        return {receipt:'stopped'}
      }
      if (send==='shell') input.tool({tool:'Bash'})
      if (requests.length === 1) {
        for (const path of ['web/visible.txt','web/hidden.txt']) input.tool({tool:'Write',path,content:path+' first round\n'})
      }
      input.tool({tool:'Write',path:send==='link'?'link.txt':requests.length===2?'web/visible.txt':'page.txt',content:'round '+requests.length+'\n'})
      return {receipt:'sandbox:'+requests.length,review:requests.length===2}
    },
  }
  let load = 6 // 四核机器的负载阈值，先验证等候，再降到空闲。
  let loadSamples = 0
  const options: RealShapedOpts={
    standingGoalTransport:transport,standingGoalsNow:()=>clock,standingGoalsIntervalMs:150,machineIdleS:600,
    standingGoalsSampleLoad:()=>{ loadSamples++; return {load,cores:4} },
  }
  let daemon: RealShapedDaemon | undefined
  let kept: string | undefined
  try {
    const active=daemon=await startRealShapedDaemon(options)
    const api = async <T>(method: 'GET'|'POST', path: string, body?: unknown, useFile=false) => {
      const paths=readJsonFile<{baseUrl:string;operatorTokenFilePath:string;tokenFilePath:string}>(join(daemon!.stateDir,'internal-api-info.json'))
      const response=await fetch(paths.baseUrl+path,{method,headers:{authorization:'Bearer '+readFileSync(useFile?paths.tokenFilePath:paths.operatorTokenFilePath,'utf8').trim(),'content-type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})})
      return {status:response.status,body:await response.json() as T}
    }
    const projectCall=await api('POST','/v1/workbench/project',{path:repo,name:'goal-sandbox',providerId:'claude'})
    expect(projectCall.status).toBe(200)
    const projectId=active.query<{id:string}>('SELECT id FROM workbench_projects WHERE path=?',repo)[0]!.id
    type Goal = import('@wechat-cc/protocol').StandingGoal
    type Detail = {goal:Goal;receipt?:{request_id:string;outcome:string;evidence:string}}
    const goalDetail=async (id:number)=>(await api<Detail>('GET','/v1/standing-goal?id='+id)).body
    const config=join(active.stateDir,'standing-goals.json')
    const permissions=join(active.stateDir,'permission-rules.json')
    const rules=(tools:string[],denyPath?:string)=>writeFileSync(permissions,JSON.stringify({version:1,enabled:true,rules:[
      ...tools.map(tool=>({id:tool,when:{tool},then:'allow'})),
      ...(denyPath ? [{id:'deny-hidden',when:{tool:'Read',paths:denyPath},then:'deny'}] : []),
    ]}))
    const turnCount=()=>daemon!.query<{n:number}>('SELECT count(*) n FROM standing_goal_rounds')[0]!.n
    const create=(requestId:string)=>api<{goal:Goal}>('POST','/v1/standing-goal/create',{
      requestId,projectId,original:'改沙盒首页',definition:{title:requestId,understanding:'改沙盒首页',conditions:['主人看对照'],deadline:null,roundsPerDay:2,scope:'.'},
    })
    expect((await create('disabled-request')).status).toBe(409)
    expect((await api('GET','/v1/standing-goals',undefined,true)).status).toBe(403)
    expect((await api('GET','/v1/workbench')).body).not.toHaveProperty('standingGoals')
    active.sendText(active.owner,'目标 怎么定')
    await active.waitForOutbound(ms=>texts(ms,active.owner).includes('好的。'),10_000)
    expect(turnCount()).toBe(0)
    writeFileSync(config,'{"enabled":true,"executors":{"claude":{"enabled":true}}}')
    expect((await api('GET','/v1/workbench')).body).toHaveProperty('standingGoals',true)
    rules(['Write','Read','Snapshot'])
    active.sendText(active.owner,'目标 [goal-sandbox] 改沙盒首页')
    const preview=await active.waitForOutbound(ms=>texts(ms,active.owner).some(t=>t.includes('目标 确认')),10_000)
    expect(texts(preview,active.owner).join('\n')).toContain('完成条件')
    expect(turnCount()).toBe(0)
    active.sendText(active.owner,'目标 改草稿 条件 主人核对首页')
    const revised=await active.waitForOutbound(ms=>texts(ms,active.owner).some(t=>t.includes('主人核对首页')&&t.includes('目标 确认')),10_000)
    const confirmation=texts(revised,active.owner).find(t=>t.includes('主人核对首页'))!.match(/目标 确认 ([a-f0-9]+)/)![1]
    active.sendText(active.owner,'目标 确认 '+confirmation)
    await active.waitForOutbound(ms=>texts(ms,active.owner).some(t=>t.includes('目标 1 已登记')),10_000)
    await expect.poll(()=>active.health().then(h=>h.guard.safe),{timeout:12_000}).toBe(true)
    const sampled = loadSamples
    await expect.poll(()=>loadSamples,{timeout:12_000}).toBeGreaterThan(sampled)
    expect((await goalDetail(1)).goal.state).toBe('queued')
    expect(turnCount()).toBe(0)
    load = 0
    await expect.poll(async()=>{const d=await goalDetail(1);return {state:d.goal?.state,reason:d.goal?.reason,outcome:d.receipt?.outcome}}, {timeout:12_000}).toMatchObject({outcome:'no_progress'})
    expect(turnCount()).toBe(1)
    const first = await goalDetail(1)
    expect(first.receipt?.evidence).toContain('web/hidden.txt first round')
    expect(first.receipt?.evidence).not.toContain('stamp')
    expect((await api('POST','/v1/standing-goal/update',{id:1,expectedVersion:first.goal.version,requestId:'owner-narrows-scope',patch:{scope:'web'}})).status).toBe(200)
    rules(['Write','Read','Snapshot'],join(first.goal.workspace!,'web/hidden.txt'))
    clock+=5*60_000+1
    await expect.poll(()=>goalDetail(1).then(r=>r.goal?.state),{timeout:12_000}).toBe('review')
    const reviewed=await goalDetail(1)
    expect(reviewed.receipt?.evidence).toContain('round 2')
    expect(evidenceSent[1]).toContain('web/visible.txt first round')
    expect(evidenceSent[1]).not.toMatch(/page.txt|hidden.txt|stamp/)
    expect(reviewed.receipt?.evidence).not.toMatch(/page.txt|hidden.txt|stamp/)
    expect(readFileSync(join(repo,'page.txt'),'utf8')).toBe('old\n')
    expect(new Set(requests).size).toBe(2)
    expect(turnCount()).toBe(2)
    expect(JSON.stringify((await api('GET','/v1/matter?id='+reviewed.goal.matterId)).body)).not.toContain('主人核对首页')

    rules(['Snapshot','Read'])
    const decision=(await create('no-owner-rule')).body.goal
    await expect.poll(()=>goalDetail(decision.id).then(r=>r.goal?.state)).toBe('decision')
    expect((await goalDetail(decision.id)).goal.reason).toContain('放行规则')
    rules(['Write','Read','Snapshot','Bash'])
    send='link'
    const linked=(await create('outside-link')).body.goal
    await expect.poll(()=>goalDetail(linked.id).then(r=>r.goal?.state)).toBe('decision')
    expect(readFileSync(join(scratch,'outside.txt'),'utf8')).toBe('private\n')
    send='shell'
    const shell=(await create('shell-external')).body.goal
    await expect.poll(()=>goalDetail(shell.id).then(r=>r.goal?.reason)).toContain('前台处理')
    expect(turnCount()).toBe(5)

    clock+=24*60*60_000
    send='hold'
    const stopped=(await create('stop-and-restart')).body.goal
    await expect.poll(()=>requests.length).toBe(6)
    const stop={id:stopped.id,expectedVersion:stopped.version,requestId:'owner-stop-round',action:'pause'}
    expect((await api<Detail>('POST','/v1/standing-goal/control',stop)).body.goal.state).toBe('paused')
    kept=active.stateDir
    await active.stop({keepState:true})
    daemon=undefined
    daemon=await startRealShapedDaemon({...options,stateDir:kept})
    kept=undefined
    expect((await goalDetail(stopped.id)).goal.state).toBe('paused')
    const worktree=(await goalDetail(stopped.id)).goal.workspace!
    writeFileSync(join(worktree,'page.txt'),'external edit\n')
    clock+=5*60_000+1
    const resume={id:stopped.id,expectedVersion:stopped.version+1,requestId:'owner-resume-round',action:'resume'}
    expect((await api<Detail>('POST','/v1/standing-goal/control',resume)).body.goal.state).toBe('queued')
    await expect.poll(()=>goalDetail(stopped.id).then(r=>r.goal?.reason),{timeout:12_000}).toContain('未归属')
    expect(requests).toHaveLength(6)
    expect(readFileSync(join(worktree,'page.txt'),'utf8')).toBe('external edit\n')
    kept=daemon.stateDir
    await daemon.stop({keepState:true})
    daemon=undefined
    daemon=await startRealShapedDaemon({...options,stateDir:kept,probeReachable:false})
    kept=undefined
    await expect.poll(()=>daemon!.internet.hits('/generate_204'),{timeout:12_000}).toBeGreaterThan(0)
    const offline=(await create('network-unavailable')).body.goal
    const total=turnCount()
    expect((await daemon.health()).guard).toMatchObject({enabled:true,safe:false})
    await new Promise(resolve=>setTimeout(resolve,475))
    expect((await goalDetail(offline.id)).goal.state).toBe('queued')
    expect(turnCount()).toBe(total)
    expect(unexpectedOutbound(daemon.fence.blocked())).toEqual([])

    // Restore a snapshot from before graceful cleanup, as if the process were
    // killed at the handoff and could not record any outcome of its own.
    async function restart(interruptedDb?: string) {
      kept=daemon!.stateDir
      await daemon!.stop({keepState:true})
      daemon=undefined
      if (interruptedDb) {
        const mainDb = join(kept,'wechat-cc.db')
        for (const suffix of ['-wal','-shm']) rmSync(mainDb+suffix,{force:true})
        renameSync(interruptedDb,mainDb)
      }
      daemon=await startRealShapedDaemon({...options,stateDir:kept})
      kept=undefined
      await expect.poll(()=>daemon!.health().then(h=>h.guard.safe),{timeout:12_000}).toBe(true)
    }
    clock+=24*60*60_000
    // Remove the previously offline candidate before opening the next scenarios.
    expect((await api('POST','/v1/standing-goal/control',{id:offline.id,expectedVersion:offline.version,requestId:'end-offline',action:'end'})).status).toBe(200)
    await restart()
    for (const outcome of ['unaccepted','settled','unknown'] as const) {
      clock+=24*60*60_000
      const previousCount = turnCount()
      const previousDispatches = requests.length
      send='hold'
      recovery = 'unknown'
      const {body:{goal}} = await create('interrupt-'+outcome)
      await expect.poll(()=>requests.length,{timeout:12_000}).toBe(previousDispatches+1)
      const interrupted = await goalDetail(goal.id)
      const id = interrupted.receipt!.request_id
      expect(interrupted.goal.state).toBe('running')
      expect(interrupted.receipt).toMatchObject({outcome:null})
      expect(requests.slice(previousDispatches)).toEqual([id])
      expect(turnCount()).toBe(previousCount+1)
      const snapshot = join(daemon!.stateDir,'interrupted-'+outcome+'.db')
      const disk = openSqlite(join(daemon!.stateDir,'wechat-cc.db'))
      try { disk.query('VACUUM INTO ?').run(snapshot) }
      finally { disk.close() }
      send='write'
      recovery = outcome === 'settled' ? {outcome:'review',receipt:'durable-receipt',evidence:'durable-evidence'} : outcome
      await restart(snapshot)
      await expect.poll(()=>recoveryIds.includes(id),{timeout:12_000}).toBe(true)
      if (outcome === 'unaccepted') {
        await expect.poll(()=>goalDetail(goal.id).then(d=>d.receipt?.outcome),{timeout:12_000}).toBe('no_progress')
        expect(requests.slice(previousDispatches)).toEqual([id,id])
      } else if (outcome === 'settled') {
        await expect.poll(()=>goalDetail(goal.id).then(d=>d.receipt?.outcome)).toBe('review')
        expect((await goalDetail(goal.id)).receipt?.evidence).toBe('durable-evidence')
        expect(requests.slice(previousDispatches)).toEqual([id])
      } else {
        expect((await goalDetail(goal.id)).goal).toMatchObject({state:'paused',reconcileRequestId:id})
        const resume={id:goal.id,expectedVersion:goal.version,requestId:'cannot-resume-unknown',action:'resume'}
        expect((await api('POST','/v1/standing-goal/control',resume)).status).toBe(409)
        await create('blocked-by-unknown')
        await new Promise(resolve=>setTimeout(resolve,475))
        expect(requests.slice(previousDispatches)).toEqual([id])
        expect(daemon!.query<{request_id:string}>('SELECT request_id FROM standing_goal_rounds WHERE settled_at IS NULL')).toEqual([{request_id:id}])
      }
      expect(turnCount()).toBe(previousCount+1)
      expect((await goalDetail(goal.id)).goal.remainingToday).toBe(1)
      if (outcome === 'unaccepted') {
        expect((await api('POST','/v1/standing-goal/control',{id:goal.id,expectedVersion:goal.version,requestId:'end-replayed',action:'end'})).status).toBe(200)
      }
    }
  } finally {
    await daemon?.stop()
    if(kept)removeTempDir(kept)
    removeTempDir(scratch)
  }
}, 95_000)

it.skipIf(process.platform==='win32')('Claude files: register with admission off, then read, change the worktree and review offline', async () => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(),'cc-goal-claude-repo-')))
  const requests: {previousReceipt?: {outcome:string}; reads: {path:string;content:string}[]}[] = []
  const credential = 'sk-' + 'fixtureGoalOnly'.repeat(2)
  const model = serve({hostname:'127.0.0.1',port:0,async fetch(req) {
    const body = await req.json() as {messages: {content:string}[]}
    expect(body).not.toHaveProperty('tools')
    expect(req.method).toBe('POST')
    expect(new URL(req.url).pathname).toBe('/v1/messages')
    requests.push(JSON.parse(body.messages[0]!.content))
    const call = requests.length
    const requestedRead = [2,6,7].includes(call) ? 'page.txt' : call===5 ? 'settings.txt' : undefined
    const operations = call === 1 || call === 8 ? [] : requestedRead ? [{tool:'Read',path:requestedRead}]
      : [{tool:'Write',path:call===3?'page.txt':'.git/config',content:'new homepage\n'}]
    const next = call===1 ? 'finish' : requestedRead ? 'read_more' : 'review'
    return Response.json({stop_reason:'end_turn', content:[{type:'text',text:JSON.stringify({operations,next,reason:'fixture',nextStep:'review'})}]})
  }})
  let daemon: RealShapedDaemon | undefined
  let phone: ReturnType<typeof makeProtocolClient> | undefined
  try {
    const git = (...args: string[]) => execFileSync('git',['-C',repo,'-c','user.name=Fixture','-c','user.email=fixture@example.invalid',...args],{stdio:'ignore'})
    git('init','-q')
    writeFileSync(join(repo,'page.txt'),'old homepage\n')
    writeFileSync(join(repo,'settings.txt'),`service: ${credential}\n`)
    git('add','page.txt','settings.txt')
    git('commit','-qm','fixture')
    await model.ready
    let clock = Date.parse('2026-11-30T14:00:00Z')
    const transport = makeClaudeGoalTransport({endpoint:`http://127.0.0.1:${model.port}/v1/messages`,
      apiKey:'offline-fixture',model:'claude-fixture',admitted:()=>true,check:async()=>true})
    const active = daemon = await startRealShapedDaemon({standingGoalTransport:transport,
      standingGoalsNow:()=>clock,standingGoalsIntervalMs:150,machineIdleS:600,
      standingGoalsSampleLoad:()=>({load:0,cores:4}),
      seedFiles:{
        'settings-devices.json': JSON.stringify({[PHONE_TOKEN]:{created_at:'2026-11-01T00:00:00.000Z'}}),
      },
    })
    const {baseUrl,operatorTokenFilePath} = readJsonFile<{baseUrl:string;operatorTokenFilePath:string}>(join(active.stateDir,'internal-api-info.json'))
    const token = readFileSync(operatorTokenFilePath,'utf8').trim()
    async function api<T>(path:string, body?:unknown) {
      const response = await fetch(baseUrl+path,{method:body===undefined?'GET':'POST',
        headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify(body)})
      expect(response.status).toBe(200)
      return response.json() as Promise<T>
    }
    await api('/v1/workbench/project',{path:repo,name:'claude-files',providerId:'claude'})
    const projectId = active.query<{id:string}>('SELECT id FROM workbench_projects WHERE path=?',repo)[0]!.id
    const config = join(active.stateDir,'standing-goals.json')
    writeFileSync(config,'{"enabled":true}')
    writeFileSync(join(active.stateDir,'permission-rules.json'),JSON.stringify({version:1,enabled:true,rules:
      ['Read','Write','Snapshot'].map(tool=>({id:tool,when:{tool},then:'allow'})),
    }))
    type Goal = import('@wechat-cc/protocol').StandingGoal
    type Detail = {goal:Goal;receipt?:{request_id:string;outcome:string;evidence:string}}
    const create = (requestId:string) => api<Detail>('/v1/standing-goal/create',{
      requestId,projectId,original:'改沙盒首页',definition:{title:requestId,understanding:'改沙盒首页',
        conditions:['主人看对照'],deadline:null,roundsPerDay:2,scope:'.'},
    })
    const registered = (await create('claude-review')).goal
    const detail = (id = registered.id) => api<Detail>('/v1/standing-goal?id='+id)
    expect(registered).toMatchObject({state:'queued',reason:'CC 还不能自己动手，先帮你记着。'})
    active.sendText(active.owner,'目标')
    await active.waitForOutbound(ms=>texts(ms,active.owner).some(t=>t.includes('CC 还不能自己动手')),10_000)
    await expect.poll(()=>active.health().then(h=>h.guard.safe),{timeout:12_000}).toBe(true)
    expect(requests).toHaveLength(0)
    expect((await detail()).receipt).toBeFalsy()
    writeFileSync(config,'{"enabled":true,"executors":{"claude":{"enabled":true,"model":"claude-fixture"}}}')
    await expect.poll(()=>detail().then(d=>d.receipt?.outcome),{timeout:12_000}).toBe('no_progress')
    clock += 5 * 60_000 + 1
    await expect.poll(()=>detail().then(d=>d.goal.state),{timeout:12_000}).toBe('review')
    const reviewed = await detail()
    expect(requests).toHaveLength(3)
    expect(requests[1]!.previousReceipt).toMatchObject({outcome:'no_progress',receipt:'{"calls":1,"reads":0,"writes":0}'})
    expect(requests[2]!.reads).toEqual([{path:'page.txt',content:'old homepage\n'}])
    expect(readFileSync(join(repo,'page.txt'),'utf8')).toBe('old homepage\n')
    expect(readFileSync(join(reviewed.goal.workspace!,'page.txt'),'utf8')).toBe('new homepage\n')
    expect(reviewed.receipt!.evidence).toContain('+new homepage')
    const auditDir = join(active.stateDir,'standing-goal-audit')
    const audit = readdirSync(auditDir).filter(name=>name.startsWith(reviewed.receipt!.request_id+'.')).sort()
      .map(name=>readJsonFile<{sequence:number}>(join(auditDir,name)))
    expect(audit[0]).toMatchObject({accepted:true,sequence:1,requestId:reviewed.receipt!.request_id})
    expect(audit).toContainEqual(expect.objectContaining({tool:'Write',path:'page.txt',phase:'access',rules:['Write'],decision:'allow'}))
    expect(audit.map(entry=>entry.sequence)).toEqual(audit.map((_,index)=>index+1))
    expect(JSON.stringify(audit)).not.toContain('new homepage')

    clock += 24 * 60 * 60_000
    const denied = (await create('claude-denied')).goal
    await expect.poll(()=>detail(denied.id).then(d=>d.goal.state),{timeout:12_000}).toBe('decision')
    await active.waitForOutbound(ms=>texts(ms,active.owner).some(t=>t.includes(`目标 ${denied.id} · 等你定`)),10_000)
    const stopped = await detail(denied.id)
    expect(readFileSync(join(stopped.goal.workspace!,'page.txt'),'utf8')).toBe('old homepage\n')
    expect(readFileSync(join(stopped.goal.workspace!,'.git'),'utf8')).toMatch(/^gitdir: /)
    expect(requests).toHaveLength(4)

    clock += 24 * 60 * 60_000
    const sensitive = (await create('claude-sensitive-read')).goal
    await expect.poll(()=>detail(sensitive.id).then(d=>d.goal.state),{timeout:12_000}).toBe('decision')
    const note = await active.waitForOutbound(ms=>texts(ms,active.owner).some(t=>t.includes(`目标 ${sensitive.id} · 等你定`) && t.includes('API 密钥')),10_000)
    expect(JSON.stringify(note).includes(credential)).toBe(false)
    const review = await detail(sensitive.id)
    expect(review.goal.reason).toContain('API 密钥')
    expect(JSON.stringify(review).includes(credential)).toBe(false)
    expect(requests).toHaveLength(5)
    expect(JSON.stringify(requests).includes(credential)).toBe(false)

    clock += 24 * 60 * 60_000
    writeFileSync(join(active.stateDir,'permission-rules.json'),'{"version":1,"enabled":true,"rules":[]}')
    const pending = (await create('claude-read-once')).goal
    await expect.poll(()=>detail(pending.id).then(d=>d.goal.state),{timeout:12_000}).toBe('decision')
    expect(requests).toHaveLength(6)
    phone = makeProtocolClient({open:active.phoneRelay.openPhone, token:PHONE_TOKEN})
    const phoneDetail = await phone.request({method:'GET',path:'/v1/standing-goal?id='+pending.id})
    expect(phoneDetail.status).toBe(200)
    const {goal,decision} = phoneDetail.json<import('@wechat-cc/protocol').GoalDetail>()
    expect(goal).toMatchObject({id:pending.id,state:'decision'})
    expect(decision).toMatchObject({path:'page.txt'})
    const {roundRequestId,fingerprint} = decision!
    const approved = await phone.request({method:'POST',path:'/v1/standing-goal/decide',body:JSON.stringify({
      id:goal!.id,expectedVersion:goal!.version,requestId:'approve-claude-read',roundRequestId,fingerprint,decision:'allow',
    })})
    expect(approved.status).toBe(200)
    clock += 5 * 60_000 + 1
    await expect.poll(()=>detail(pending.id).then(d=>d.goal.state),{timeout:12_000}).toBe('review')
    expect(requests).toHaveLength(8)
    expect(requests[7]!.reads).toEqual([{path:'page.txt',content:'old homepage\n'}])
    expect(active.query('SELECT consumed_by FROM standing_goal_rounds WHERE request_id=?',roundRequestId))
      .toEqual([{consumed_by:(await detail(pending.id)).receipt!.request_id}])
    expect(unexpectedOutbound(active.fence.blocked())).toEqual([])
  } finally {
    phone?.close()
    await daemon?.stop()
    model.stop(true)
    removeTempDir(repo)
  }
}, 50_000)

it('desktop and paired App name the same inherited Agy model when the owner has no pin', async () => {
  const daemon = await startRealShapedDaemon({
    modes: { [SANDBOX_OWNER]: { kind: 'solo', provider: 'agy' } },
    seedFiles: { 'settings-devices.json': JSON.stringify({ [PHONE_TOKEN]: { created_at: '2026-11-01T00:00:00.000Z' } }) },
  })
  const phone = makeLiveBackend({ open: daemon.phoneRelay.openPhone, token: PHONE_TOKEN })
  try {
    await expect.poll(async () => daemon.phoneRelay.logins()).toBeGreaterThan(0)
    const api = readApiInfo(daemon.stateDir)!
    const get = (path: string) => fetch(api.baseUrl + path, { headers: { authorization: 'Bearer ' + api.operatorToken } })
    const owner = await get('/v1/model?catalog=1&scope=owner&status=1')
    const service = await get('/v1/model?catalog=1&provider=agy&status=1')
    const inherited = DEFAULT_AGY_MODEL
    expect(owner.status).toBe(200)
    expect(service.status).toBe(200)
    expect.soft(await owner.json()).toMatchObject({ provider: 'agy', model: null, providerModel: inherited })
    expect.soft(await service.json()).toMatchObject({ provider: 'agy', model: null, defaultModel: inherited })
    expect.soft(await phone.chatModel()).toMatchObject({ provider: 'agy', model: null, globalModel: inherited })
    expect(await phone.setChatModel('codex', 'sandbox-model-1')).toMatchObject({ provider: 'codex', model: 'sandbox-model-1' })
    expect(await (await get('/v1/model?catalog=1&scope=owner&status=1')).json()).toMatchObject({ provider: 'codex', model: 'sandbox-model-1' })
  } finally {
    phone.dispose()
    await daemon.stop()
  }
})

it('standing goals: paired App previews, creates, edits and pauses the same goal, while links are denied', async () => {
  const daemon = await startRealShapedDaemon({seedFiles:{
    'settings-devices.json': JSON.stringify({[PHONE_TOKEN]:{created_at:'2026-11-01T00:00:00.000Z'}}),
  }})
  const phone = makeProtocolClient({open:daemon.phoneRelay.openPhone, token:PHONE_TOKEN})
  let link: ReturnType<typeof makeProtocolClient> | undefined
  try {
    await expect.poll(() => daemon.phoneRelay.logins(),{timeout:10_000}).toBeGreaterThan(0)
    const api = readApiInfo(daemon.stateDir)!
    const desktop = async (method: 'GET' | 'POST', path: string, body?: unknown) => {
      const response = await fetch(api.baseUrl+path,{method,headers:{
        authorization:'Bearer '+api.operatorToken,'content-type':'application/json',
      },...(body === undefined ? {} : {body:JSON.stringify(body)})})
      return {status:response.status,body:await response.json()}
    }
    const wire = async (client: typeof phone, method: 'GET' | 'POST', path: string, body?: unknown) => {
      const response = await client.request({method,path,...(body === undefined ? {} : {body:JSON.stringify(body)})})
      return {status:response.status,body:response.json<any>()}
    }
    const call = (method: 'GET' | 'POST', path: string, body?: unknown) => wire(phone,method,path,body)
    expect((await call('GET','/v1/places')).body).not.toHaveProperty('standingGoals')
    expect(await call('GET','/v1/standing-goals')).toMatchObject({status:409,body:{error:'standing_goals_off'}})
    writeFileSync(join(daemon.stateDir,'standing-goals.json'),'{"enabled":true}')
    expect((await call('GET','/v1/places')).body).toHaveProperty('standingGoals',true)
    expect((await desktop('POST','/v1/workbench/project',{path:project,name:'App goal sandbox',providerId:'claude'})).status).toBe(200)
    const projectId = daemon.query<{id:string}>('SELECT id FROM workbench_projects WHERE path=?',project)[0]!.id
    const preview = await call('POST','/v1/standing-goal/draft',{projectId,original:'改好沙盒首页'})
    expect(preview).toMatchObject({status:200,body:{projectId,executorReady:false,definition:{understanding:'改好沙盒首页'}}})
    expect(daemon.query('SELECT id FROM standing_goals')).toEqual([])
    const created = {...preview.body,requestId:'app-goal-create',definition:{...preview.body.definition,conditions:['主人检查小屏首页']}}
    const {body:{goal}} = await call('POST','/v1/standing-goal/create',created)
    expect((await call('GET','/v1/standing-goals')).body.goals).toEqual([expect.objectContaining({id:goal.id,matterId:goal.matterId,title:'改好沙盒首页'})])
    expect(goal).toMatchObject({source:'app',version:1,reason:'CC 还不能自己动手，先帮你记着。'})
    expect((await call('GET','/v1/standing-goal?requestId=app-goal-create')).body.goal).toMatchObject({id:goal.id,version:1})
    expect((await call('POST','/v1/standing-goal/create',created)).body.goal.id).toBe(goal.id)
    const edit = {id:goal.id,expectedVersion:1,requestId:'app-goal-update',patch:{understanding:'只改小屏首页'}}
    expect(await call('POST','/v1/standing-goal/update',edit)).toMatchObject({status:200,body:{goal:{version:2,definition:edit.patch}}})
    const control = {id:goal.id,expectedVersion:1,requestId:'app-goal-pause',action:'pause'}
    expect(await call('POST','/v1/standing-goal/control',control)).toMatchObject({status:409,body:{error:'goal_version_conflict',goal:{version:2}}})
    expect(await call('POST','/v1/standing-goal/control',{...control,expectedVersion:2})).toMatchObject({status:200,body:{goal:{state:'paused',version:3}}})
    expect(await desktop('GET','/v1/standing-goal?id='+goal.id)).toMatchObject({status:200,body:{goal:{matterId:goal.matterId,version:3,state:'paused'}}})
    const issued = await desktop('POST','/v1/phone/link')
    const token = new URLSearchParams(new URL(issued.body.url).hash.slice(1)).get('t')!
    expect(token).toBeTruthy()
    link = makeProtocolClient({open:daemon.phoneRelay.openPhone,token})
    for (const [method,path] of [['GET','/v1/standing-goals'],['GET','/v1/standing-goal?id='+goal.id],['POST','/v1/standing-goal/decide']] as const) {
      expect(await wire(link,method,path,method==='POST'?{id:goal.id}:undefined)).toMatchObject({status:403,body:{error:'route_not_allowed'}})
    }
    const safe = await wire(link,'GET','/v1/matter?id='+goal.matterId)
    expect(JSON.stringify(safe.body)).not.toMatch(/改好沙盒首页|只改小屏首页|主人检查小屏首页/)
    expect(daemon.query('SELECT id FROM standing_goals')).toHaveLength(1)
  } finally {
    phone.close()
    link?.close()
    await daemon.stop()
  }
})

it.skipIf(process.platform !== 'darwin')('standing goals: owner check passes with durable evidence; failure feeds the next round and changed scripts need approval', async () => {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(),'standing-check-sandbox-')))
  const repo = join(scratch,'repo')
  mkdirSync(repo)
  const git = (...args: string[]) => execFileSync('git', ['-c','core.hooksPath=/dev/null','-c','user.name=Sandbox',
    '-c','user.email=sandbox@example.invalid',...args],{cwd:repo,stdio:'pipe'})
  git('init','-q','-b','main')
  writeFileSync(join(repo,'status.txt'),'pending\n')
  writeFileSync(join(repo,'pass.js'),"import {readFileSync} from 'node:fs'; if (!readFileSync('status.txt','utf8').includes('ready')) process.exit(1);")
  writeFileSync(join(repo,'fail.js'),"console.log('fixture assertion failed'); process.exit(1)")
  git('add','.'); git('commit','-qm','check fixture')
  let clock = Date.parse('2026-11-30T16:00:00Z')
  let ownerIdle = 600
  const seen: Array<string | undefined> = []
  const transport: NonNullable<RealShapedOpts['standingGoalTransport']> = {
    provider:'claude',admit:()=>true,recover:async()=> 'unknown',
    async run(input) {
      if (input.definition.title === 'pass') input.tool({tool:'Write',path:'status.txt',content:'ready\n'})
      else {
        seen.push(input.previousCheck)
        if (input.previousCheck) input.tool({tool:'Write',path:'fail.js',content:'process.exit(0)'})
      }
      return {receipt:'fixture model round'}
    },
  }
  let daemon: RealShapedDaemon | undefined
  try {
    const active = daemon = await startRealShapedDaemon({
      standingGoalTransport:transport, standingGoalsNow:()=>clock, standingGoalsIntervalMs:150,
      machineIdleS:()=>ownerIdle, standingGoalsSampleLoad:()=>({load:0,cores:4}),
    })
    const base = readJsonFile<{baseUrl:string;operatorTokenFilePath:string}>(join(active.stateDir,'internal-api-info.json'))
    const headers = {authorization:'Bearer ' + readFileSync(base.operatorTokenFilePath,'utf8').trim(),'content-type':'application/json'}
    const api = async (path: string, body?: unknown) => {
      const response = await fetch(base.baseUrl+path,{headers,...(body === undefined ? {} : {method:'POST',body:JSON.stringify(body)})})
      return {status:response.status,body:await response.json()}
    }
    type Goal = import('@wechat-cc/protocol').StandingGoal
    const detail = async (id: number) => (await api('/v1/standing-goal?id='+id)).body as {goal:Goal;receipt:{outcome:string;evidence:string}}
    const configFile = join(active.stateDir,'standing-goals.json')
    const bun = execFileSync('/usr/bin/which',['bun'],{encoding:'utf8'}).trim()
    const configure = (executor: boolean, check: boolean) => writeFileSync(configFile,JSON.stringify({
      enabled:true,executors:{claude:{enabled:executor}},checks:{darwin:{enabled:check,bun}},
    }))
    configure(false,true)
    writeFileSync(join(active.stateDir,'permission-rules.json'),JSON.stringify({version:1,enabled:true,rules:
      ['Write','Read','Snapshot'].map(tool=>({id:tool,when:{tool},then:'allow'}))}))
    expect((await api('/v1/workbench/project',{path:repo,name:'checks',providerId:'claude'})).status).toBe(200)
    const projectId = active.query<{id:string}>('SELECT id FROM workbench_projects WHERE path=?',repo)[0]!.id
    const create = async (title: string, conditions: string[]) => {
      const response = await api('/v1/standing-goal/create',{requestId:'create-check-'+title,projectId,original:'run the fixture check',
        definition:{title,understanding:'fixture goal',conditions,scope:'.',deadline:null,roundsPerDay:2,checkCommand:'bun '+title+'.js'}})
      expect(response.status).toBe(200)
      return (response.body as {goal:Goal}).goal
    }
    const control = (goal: Goal, action: string, requestId: string, fingerprint?: string) => api('/v1/standing-goal/control',{
      id:goal.id,expectedVersion:goal.version,action,requestId,fingerprint,
    })
    const proposal = async (id: number) => {
      await expect.poll(async()=> (await detail(id)).goal.checkProposal?.fingerprint, {timeout:10_000}).toMatch(/^[a-f0-9]{64}$/)
      return (await detail(id)).goal
    }
    await expect.poll(()=>active.health().then(h=>h.guard.safe),{timeout:10_000}).toBe(true)
    const pass = await create('pass',['文件 status.txt 包含 ready'])
    expect(pass.definition.checkCommand).toBe('bun pass.js')
    expect((await control(pass,'check','exec-gated-check')).status).toBe(409)
    configure(true,true)
    const pending = await proposal(pass.id)
    expect(pending.state).toBe('decision')
    expect(pending.checkProposal?.files).toEqual([{path:'pass.js',sha256:expect.stringMatching(/^[a-f0-9]{64}$/)}])
    expect((await control(pending,'approve-check','wrong-check-fingerprint','0'.repeat(64))).status).toBe(409)
    configure(true,false)
    expect((await control(pending,'approve-check','disabled-check-approval',pending.checkProposal!.fingerprint)).status).toBe(409)
    await expect.poll(async()=> (await detail(pass.id)).goal.state,{timeout:10_000}).toBe('paused')
    const withdrawn = (await detail(pass.id)).goal
    expect(withdrawn.checkProposal).toBeUndefined()
    configure(true,true)
    ownerIdle = 0
    clock += 24 * 60 * 60_000
    expect((await control(withdrawn,'check','request-fresh-check')).status).toBe(200)
    const reissued = await proposal(pass.id)
    expect(reissued.checkProposal!.inputSha256).toBe(pending.checkProposal!.inputSha256)
    expect((await control(reissued,'approve-check','withdrawn-check-approval',pending.checkProposal!.fingerprint)).status).toBe(409)
    expect((await control(reissued,'approve-check','pass-approval',reissued.checkProposal!.fingerprint)).status).toBe(200)
    await expect.poll(async()=> (await detail(pass.id)).goal.state,{timeout:10_000}).toBe('achieved')
    const done = await detail(pass.id)
    expect(JSON.parse(done.receipt.evidence)).toMatchObject({check:{passed:true,exit:0,inputSha256:reissued.checkProposal!.inputSha256}})
    expect(readFileSync(join(done.goal.workspace!,'status.txt'),'utf8')).toBe('ready\n')

    const fail = await create('fail',[])
    expect((await control(fail,'check','check-now-fail')).status).toBe(200)
    const first = await proposal(fail.id)
    expect(seen).toEqual([]) // Checking now does not dispatch the model.
    expect((await control(first,'approve-check','fail-approval',first.checkProposal!.fingerprint)).status).toBe(200)
    await expect.poll(async()=> (await detail(fail.id)).receipt?.outcome,{timeout:10_000}).toBe('failure')
    expect(JSON.parse((await detail(fail.id)).receipt.evidence).checkFailure).toBe('fixture assertion failed')
    ownerIdle = 600
    clock += 24 * 60 * 60_000
    const changed = await proposal(fail.id)
    expect(seen).toEqual(['指定检查未通过（退出码 1）。'])
    expect(changed.checkProposal?.files).not.toEqual(first.checkProposal?.files)
    expect((await control(changed,'approve-check','old-script-fingerprint',first.checkProposal!.fingerprint)).status).toBe(409)
    expect((await control(changed,'approve-check','changed-script-approval',changed.checkProposal!.fingerprint)).status).toBe(200)
    await expect.poll(async()=> (await detail(fail.id)).goal.state,{timeout:10_000}).toBe('achieved')
  } finally {
    await daemon?.stop()
    removeTempDir(scratch)
  }
}, 60_000)
