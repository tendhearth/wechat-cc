/**
 * brain-forward.ts — 手那边:本机终端会话的事件 / 权限请求不在本机决定,转给脑
 * (spec 2026-09-09-cli-hook-push §6.5)。脑有微信、有全局视角;手只有键盘和屏幕。
 *
 * 在场判断留在信号所在的机器上:人就在这只手前(本机空闲短),直接落本机桌面通知、
 * 权限交给终端自己问 —— 不用绕到脑。人不在,才转。
 */
import type { A2AAgentRecord } from '../../lib/agent-config'
import type { A2AClient } from '../../ports/a2a'
import type { YiCliClient } from '../../app/yi-hand'
import { CliEventResponse, CliPermissionOpenResponse, CliPermissionStatusResponse } from '@wechat-cc/protocol/desktop-api'
import type { CliEvent, CliEventAction } from '../../app/cli-events'
import { redactSecrets } from '../../domain/cli-transcript'
import { PRESENT_IDLE_S, formatCliHeader, stripMarkdown, summarizeOneLine } from '../../app/cli-events'
import { CLI_PERMISSION_MAX_WAIT_MS, HOOK_ABSENT_MS, type CliPermissionRequest, type CliPermissionOpen, type CliPermissionStatus } from '../../app/cli-permission-relay'

export interface BrainLink { id: string; url: string; key: string }

interface A2aDeps {
  registry: { list(): readonly A2AAgentRecord[] }
  client: Pick<A2AClient, 'send'>
  /** 本机在脑那里登记的 id(agent_id)。 */
  selfId: string
}

interface LocalDeps {
  onSettled?: (sessionId: string, status: CliPermissionStatus, hash: string) => void
  notifyDesktop?: (title: string, body: string) => Promise<boolean>
  projectName: (cwd: string) => string
  /** 主人说「只留在这台」的项目:停下的通知和权限请求也不出这台电脑。查不出来 ⇒ 当是。没有这种项目时当场回 false。 */
  keepsLocal?: (cwd: string) => boolean | Promise<boolean>
  log: (tag: string, line: string) => void
}

/** 配了中继但没连上时也不把终端内容改送 A2A。 */
export type BrainForwarderDeps = LocalDeps & (A2aDeps | { relay: YiCliClient | null })

interface BrainTransport {
  ready(): boolean
  event(ev: CliEvent): Promise<CliEventAction> | void
  permission(req: CliPermissionRequest | { hash: string; wait_ms: number; abandon?: '1' }, timeoutMs: number): Promise<unknown>
}

export interface BrainForwarder {
  /** 给 A2A 的 /notify 用，和终端消息走哪条路无关。 */
  brain(): BrainLink | null
  ready(): boolean
  event(ev: CliEvent): Promise<CliEventAction>
  permissionOpen(req: CliPermissionRequest): Promise<CliPermissionOpen | null>
  permissionWait(hash: string, waitMs: number): Promise<CliPermissionStatus>
  /** 这个 hash 是不是在脑那边开的(轮询要去脑那儿问)。 */
  ownsHash(hash: string): boolean
  /** 这个码还在等主人(没收、没答)。 */
  waiting(hash: string): boolean
  expire(hash: string): void
  expireSession(sessionId: string): void
  dispose(): void
}

const PLACEHOLDER_URL = 'http://brain.local/a2a'

/** 脑的 a2a 地址可能带着 /a2a 尾巴(hand 记录的都是 …/a2a);去掉再拼路径。 */
function baseOf(url: string): string {
  return url.replace(/\/+$/, '').replace(/\/a2a$/, '')
}

function a2aTransport(deps: A2aDeps & LocalDeps) {
  function brain(): BrainLink | null {
    for (const a of deps.registry.list()) {
      if (!a.may_exec || a.paused) continue
      if (!a.url || a.url === PLACEHOLDER_URL) continue
      if (!a.outbound_api_key || a.outbound_api_key === 'unused') continue
      return { id: a.id, url: baseOf(a.url), key: a.outbound_api_key }
    }
    return null
  }

  async function post(path: string, body: object, timeoutMs?: number) {
    const link = brain()
    if (!link) return null
    const r = await deps.client.send({ url: `${link.url}${path}`, bearer: link.key, body: { ...body, agent_id: deps.selfId }, timeoutMs })
    if (!r.ok) { deps.log('CLI_FORWARD', `发往 ${link.id} 的 ${path} 失败了（${r.error ?? r.http_status ?? '?'}）`); return null }
    return r.response
  }

  return {
    brain,
    ready: () => brain() !== null,
    async event(ev: CliEvent): Promise<CliEventAction> {
      const result = CliEventResponse.safeParse(await post('/a2a/cli/event', ev))
      return result.success ? result.data.action : 'noop'
    },
    permission: (params: object, ms: number) => post('/a2a/cli/permission', params, ms),
  }
}

/** 连不上家里时,隔这么久再试一次。 */
const RETRY_MS = 3000
/** 有了结果再留多久(同中继那头 RETAIN_MS)。 */
const DONE_KEEP_MS = 5 * 60_000

export function makeBrainForwarder(deps: BrainForwarderDeps): BrainForwarder {
  /** done:有了结果还留一会儿 —— 回给 hook 的那一下丢了,它再来问还答得上。 */
  interface Remote { sessionId: string; timer: ReturnType<typeof setTimeout>; absent?: ReturnType<typeof setTimeout>; polling: number; lostAt?: number; done?: CliPermissionStatus }
  const remoteHashes = new Map<string, Remote>()
  /** 正在向家里登记、还没拿到码的。 */
  const opening = new Set<{ sessionId: string; moved: boolean }>()
  function finish(hash: string, status: CliPermissionStatus) {
    const entry = remoteHashes.get(hash)
    if (!entry || entry.done) return
    entry.done = status
    clearTimeout(entry.timer)
    clearTimeout(entry.absent)
    entry.timer = setTimeout(() => { remoteHashes.delete(hash) }, DONE_KEEP_MS)
    entry.timer.unref?.()
    deps.onSettled?.(entry.sessionId, status, hash)
  }
  /** hook 被杀了不会说一声:没人来问满这么久,这台也收卡(家里那头按同样久收)。 */
  function watchAbsence(hash: string, entry: Remote): void {
    clearTimeout(entry.absent)
    if (entry.done || entry.polling > 0 || remoteHashes.get(hash) !== entry) return
    entry.absent = setTimeout(() => withdraw(hash), HOOK_ABSENT_MS)
    entry.absent.unref?.()
  }
  /** 不等了,也告诉家里收卡:人在这台前时,「做完了」只在这台说、不送回家,家里没别的办法知道。 */
  function withdraw(hash: string): void {
    const entry = remoteHashes.get(hash)
    if (!entry || entry.done) return
    finish(hash, 'timeout')
    if (transport?.ready()) void transport.permission({ hash, wait_ms: 0, abandon: '1' }, 4000).catch(() => { /* 没送到 ⇒ 家里没人来问,自己会收 */ })
  }
  const stays = (cwd: string): boolean | Promise<boolean> => {
    try { const kept = deps.keepsLocal?.(cwd) ?? false; return typeof kept === 'boolean' ? kept : kept.catch(() => true) } catch { return true }
  }
  const a2a = 'registry' in deps ? a2aTransport(deps) : null
  const transport: BrainTransport | null = 'relay' in deps ? deps.relay : a2a
  return {
    brain: () => a2a?.brain() ?? null,
    ready: () => transport?.ready() ?? false,
    async event(ev) {
      if (!transport?.ready()) return 'noop'
      // 人就在这只手前:本机桌面说一声就够,不必惊动脑(脑也够不着这块屏幕)。
      if (ev.kind === 'stop' && typeof ev.idle_s === 'number' && ev.idle_s < PRESENT_IDLE_S) {
        const body = ev.text ? summarizeOneLine(stripMarkdown(ev.text), 120) : ''
        const ok = deps.notifyDesktop ? await deps.notifyDesktop(formatCliHeader(ev, safeName(deps.projectName, ev.cwd)), body).catch(() => false) : false
        deps.log('CLI_FORWARD', `主人在这台电脑前，${ev.session_id.slice(0, 6)} 完成了，${ok ? '已在桌面提醒' : '跳过提醒'}`)
        return 'noop'
      }
      // 人在这台前,批准在终端里点:那条「等你批准」带着命令原文,没有理由送出去。
      if (ev.kind === 'permission' && typeof ev.idle_s === 'number' && ev.idle_s < PRESENT_IDLE_S) return 'noop'
      const kept = stays(ev.cwd)
      if (kept && await kept) return 'noop'
      // 记录文件在这台电脑上,那边打不开,不用说在哪
      const { transcript_path: _here, ...rest } = ev
      // 说不清人在不在:只说要用哪个工具
      if (rest.kind === 'permission' && typeof rest.idle_s !== 'number' && rest.text) rest.text = rest.text.split(':')[0]!
      return (await transport.event(rest.text ? { ...rest, text: redactSecrets(rest.text) } : rest)) ?? 'noop'
    },
    async permissionOpen(req) {
      if (!transport?.ready()) return null
      if (typeof req.idle_s === 'number' && req.idle_s < PRESENT_IDLE_S) {
        // 和脑那边同一句。人刚走开的也算「在」,手机就不会被问:这种有多少,靠这行和会话记录对着看(2026-12-30)。
        deps.log('CLI_PERMISSION', `owner present for ${req.session_id.slice(0, 6)}: leave it to the terminal (${req.source} ${req.tool_name}, idle ${Math.round(req.idle_s)}s)`)
        return { status: 'owner_present' }
      }
      const kept = stays(req.cwd)
      if (kept && await kept) return null
      // 钩子只给登记五秒，留一秒给本机接手。
      const ms = Math.min(4000, (req.deadline_at ?? Infinity) - Date.now())
      if (ms <= 0) return null
      const mine = { sessionId: req.session_id, moved: false }
      opening.add(mine)
      const result = CliPermissionOpenResponse.safeParse(await transport.permission(req, ms).finally(() => { opening.delete(mine) }))
      if (!result.success) return null
      if (result.data.status === 'pending') {
        // 钩子可能在下一次轮询之前退出，工位的待批项也要按原定期限收掉。
        const hash = result.data.hash
        const remaining = Math.min(CLI_PERMISSION_MAX_WAIT_MS, (req.deadline_at ?? Infinity) - Date.now())
        const timer = setTimeout(() => finish(hash, 'unknown'), Math.max(0, remaining))
        timer.unref?.()
        const entry: Remote = { sessionId: req.session_id, timer, polling: 0 }
        remoteHashes.set(hash, entry)
        watchAbsence(hash, entry)
        if (mine.moved) withdraw(hash)   // 码还没回来,会话已经往前走了:马上收,hook 来问时知道是收掉的
      }
      return result.data
    },
    async permissionWait(hash, waitMs) {
      // 主脑等满一轮才回 pending，给往返留一秒，仍在钩子留的五秒内。
      const entry = remoteHashes.get(hash)
      if (entry?.done) return entry.done
      if (entry) { clearTimeout(entry.absent); entry.polling++ }
      const reply = transport?.ready() ? await transport.permission({ hash, wait_ms: waitMs }, waitMs + 1000).catch(() => null) : null
      if (entry) { entry.polling--; watchAbsence(hash, entry) }
      const result = CliPermissionStatusResponse.safeParse(reply)
      if (entry?.done) return entry.done
      if (reply === null && entry) {
        // 连不上家里 ≠ 主人没答:中继断一下很常见。先当还在等,连不上太久才算了 —— 家里那头也按同样久收卡。
        entry.lostAt ??= Date.now()
        if (Date.now() - entry.lostAt < HOOK_ABSENT_MS) {
          await new Promise<void>(r => { setTimeout(r, Math.min(waitMs, RETRY_MS)) })
          return entry.done ?? 'pending'
        }
      } else if (entry) delete entry.lostAt
      const status = result.success && result.data.hash === hash ? result.data.status : 'unknown'
      if (status !== 'pending') finish(hash, status)
      return status
    },
    waiting(hash) { const e = remoteHashes.get(hash); return !!e && !e.done },
    ownsHash(hash) { return remoteHashes.has(hash) },
    expire: withdraw,
    expireSession(sessionId) {
      for (const o of opening) if (o.sessionId === sessionId) o.moved = true
      for (const [hash, entry] of remoteHashes) if (entry.sessionId === sessionId) withdraw(hash)
    },
    dispose() {
      for (const entry of remoteHashes.values()) { clearTimeout(entry.timer); clearTimeout(entry.absent) }
      remoteHashes.clear()
    },
  }
}

function safeName(fn: (cwd: string) => string, cwd: string): string {
  try { return fn(cwd) } catch { return cwd }
}
