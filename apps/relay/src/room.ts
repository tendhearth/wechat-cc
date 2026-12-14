/**
 * Room —— 每个 daemon 一个的 Durable Object(spec §3–§6)。
 *
 * 持有这台 daemon 唯一的已认证 WebSocket 与连进来的手机流,沿用老中继的 `{stream, frame}` 包装转发;
 * 执行限额;存推送登记并调 APNs / FCM。休眠 API:内存状态随时会丢,一切路由都能从 socket
 * attachment 重建 —— daemon socket 的 attachment 记着 authed / authedAt / replaced,手机的记着 stream。
 *
 * daemon 发 `{stream, close:true}`(认证失败之后)⇒ 房间关掉那条手机流、立刻腾名额。日流量配额只计
 * daemon→手机方向:只知道 id 的人刷上行耗不掉主人的额度。未登录 socket 满了挤最老的,不拒新来的。
 *
 * 僵尸 socket(老中继的 bug,spec §2 #2):关闭处理只在「关掉的正是当前 daemon、且没有别的当前 daemon」
 * 时才清手机流;被替换的、没登录的 socket 断开什么也不动。
 *
 * 多机 hub 的纪元护栏(epoch fencing):房间在 storage 记 `hub_epoch`(没有 ⇒ 0,单机老 daemon 一切照旧)。
 * 带纪元的主机登录:纪元 < 记录 ⇒ `epoch_stale`(4009),不动在线的主机;≥ 记录 ⇒ 落盘、顶掉旧主机。
 * 备机(hubRole=standby)登录后只旁听:不顶主机、不接手机流、不发流帧,房间给它发 primary_status /
 * primary_offline。记录 ≥ 1 之后,不带纪元的老登录一律 `epoch_stale` —— 降级回单机的老进程不能把主机挤掉。
 */
import { DurableObject } from 'cloudflare:workers'
import { b64uEncode, DaemonControl, JOIN_MAX_FRAME_BYTES, PhoneJoinFromDaemon, PhoneJoinInputFrame, pushTokenValid, RELAY_SUBPROTOCOL, relayEpochValid, verifyRelayLogin, type PushPlatformT, type RelayError, type SealedPush } from '@wechat-cc/protocol'
import { limitsFrom, makeBucket, utcDay, utf8Len, type Limits, type TokenBucket } from './limits'
import { count } from './metrics'
import { sendPush, type PushOutcome } from './push'

export type DaemonAtt = {
  role: 'daemon'; id: string; challenge: string; openedAt: number; authed: boolean; authedAt: number; replaced: boolean; generation?: string; join?: boolean
  /** 多机 hub:登录时签进去的纪元与角色。老 daemon 没有。 */
  epoch?: number; hubRole?: 'primary' | 'standby'
}
/** openedAt / established:daemon 往这条流回过一帧 = 握手完成;没完成的流到 phoneHandshakeMs 就关(2026-10-10)。 */
export type PhoneAtt = { role: 'phone'; stream: string; rejected?: boolean; openedAt?: number; established?: boolean }
type JoinAtt = {
  role: 'join'; flow: string; daemon: string; openedAt: number; idleAt: number; phaseAt: number
  phase: 'hello' | 'reply' | 'first' | 'live' | 'closed'
  budget: JoinBudget
}
type JoinBudget = { tokens: number; at: number }
export type Att = DaemonAtt | PhoneAtt | JoinAtt

/** storage 里房间记着的 hub 纪元;没有 ⇒ 0(从没有带纪元的主机登录过)。 */
const HUB_EPOCH_KEY = 'hub_epoch'

const JOIN_LIMIT = 4
const JOIN_OPENS_PER_MINUTE = 30
// Six accepted opens per source per room in 60s allows an initial attempt and
// five reconnects, while one source can spend at most one fifth of the room budget.
const JOIN_OPENS_PER_SOURCE = 6
const JOIN_OPEN_WINDOW_MS = 60_000
const JOIN_OPENS_KEY = 'join:opens'
type JoinOpen = { at: number; source: string }
type StoredJoinOpen = number | JoinOpen // Older rooms stored only the timestamp.
const openedAt = (open: StoredJoinOpen) => typeof open === 'number' ? open : open.at

const JOIN_FIRST_MS = 5_000
const JOIN_HANDSHAKE_MS = 15_000
const JOIN_IDLE_MS = 45_000
const JOIN_TOTAL_MS = 660_000

const joinDue = (a: JoinAtt) => Math.min(a.openedAt + JOIN_TOTAL_MS, a.idleAt + JOIN_IDLE_MS, a.phaseAt)
function useJoinBudget(budget: JoinBudget, now: number) {
  budget.tokens = Math.min(8, budget.tokens + Math.max(0, now - budget.at) * 0.004)
  budget.at = now
  if (budget.tokens < 1) return false
  budget.tokens--
  return true
}

export function expiredLogins(atts: readonly DaemonAtt[], now: number, timeoutMs: number): DaemonAtt[] {
  return atts.filter(a => !a.authed && a.openedAt + timeoutMs <= now)
}

/** 开着、没被拒、daemon 一帧都没回过,且 openedAt + 超时 ≤ now 的手机流。老 attachment 没有 openedAt ⇒ 不算。 */
export function expiredPhoneStreams(atts: readonly PhoneAtt[], now: number, timeoutMs: number): PhoneAtt[] {
  return atts.filter(a => !a.rejected && !a.established && a.openedAt !== undefined && a.openedAt + timeoutMs <= now)
}

export class Room extends DurableObject<Env> {
  protected limits: Limits

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    this.limits = limitsFrom(env)
    // daemon 心跳用固定串,边缘直接回、不唤醒房间(tunnel-client 发 {"ping":1})。
    this.updateHeartbeatMode()
  }

  protected att(ws: WebSocket): Att | null {
    try { return ws.deserializeAttachment() as Att | null } catch { return null }
  }

  protected sendJson(ws: WebSocket, obj: unknown): void {
    try { ws.send(JSON.stringify(obj)) } catch { /* 已经关了 */ }
  }

  protected fail(ws: WebSocket, code: RelayError, closeCode: number): void {
    count(this.env, `error_${code}`)
    this.sendJson(ws, { error: code })
    try { ws.close(closeCode, code) } catch { /* 已经关了 */ }
  }

  /** 当前 daemon:已认证、未被替换、不是备机、authedAt 最大的那条(可排除一条正在关的)。 */
  protected currentDaemon(exclude?: WebSocket): WebSocket | null {
    let best: WebSocket | null = null
    let bestAt = -1
    for (const ws of this.ctx.getWebSockets('daemon')) {
      if (ws === exclude) continue
      const a = this.att(ws)
      if (a?.role !== 'daemon' || !a.authed || a.replaced || a.hubRole === 'standby') continue
      if (a.authedAt > bestAt) { best = ws; bestAt = a.authedAt }
    }
    return best
  }

  protected async hubEpoch(): Promise<number> {
    return (await this.ctx.storage.get<number>(HUB_EPOCH_KEY)) ?? 0
  }

  /** 已认证、没被关掉的备机 socket。 */
  protected standbySockets(): WebSocket[] {
    return this.ctx.getWebSockets('daemon').filter(ws => {
      const a = this.att(ws)
      return a?.role === 'daemon' && a.authed && !a.replaced && a.hubRole === 'standby'
    })
  }

  protected notifyStandbys(frame: unknown): void {
    for (const ws of this.standbySockets()) this.sendJson(ws, frame)
  }

  async fetch(req: Request): Promise<Response> {
    const role = req.headers.get('x-relay-role')
    const id = req.headers.get('x-relay-id') ?? ''
    if (role === 'daemon') return this.openDaemon(id)
    if (role === 'phone') return this.onPhoneOpen()
    if (role === 'join') return this.ctx.blockConcurrencyWhile(() => this.openJoin(req.headers.get('cf-connecting-ip')))
    return new Response('bad role', { status: 400 })
  }

  private async openDaemon(id: string): Promise<Response> {
    const pair = new WebSocketPair()
    const server = pair[1]
    // 未登录名额满了 ⇒ 挤掉最老的那条,新来的照常走挑战。拒新来的会让知道 id 的人占满 4 个名额、
    // 把真 daemon 的重连永远挡在外面;挤最老的则攻击者得不停开新连接,真 daemon 总能插进来签名登录。
    const pending: Array<[WebSocket, DaemonAtt]> = []
    for (const w of this.ctx.getWebSockets('daemon')) { const x = this.att(w); if (x?.role === 'daemon' && !x.authed && !x.replaced) pending.push([w, x]) }
    while (pending.length >= this.limits.maxPendingLogins) {
      let oldest = 0   // openedAt 相同(workerd 的时钟在 I/O 之间不走)时取先接受的那条
      for (let i = 1; i < pending.length; i++) if (pending[i]![1].openedAt < pending[oldest]![1].openedAt) oldest = i
      const [victim, va] = pending.splice(oldest, 1)[0]!
      // 标 replaced:关闭握手完成前它还在 getWebSockets 里,别再算进名额;challenge 清空 ⇒ 迟到的签名也登不上。
      victim.serializeAttachment({ ...va, challenge: '', replaced: true })
      this.fail(victim, 'rate_limited', 4008)
    }
    this.ctx.acceptWebSocket(server, ['daemon'])
    const challenge = b64uEncode(crypto.getRandomValues(new Uint8Array(32)))
    const a: DaemonAtt = { role: 'daemon', id, challenge, openedAt: Date.now(), authed: false, authedAt: 0, replaced: false }
    server.serializeAttachment(a)
    this.sendJson(server, { challenge, ts: a.openedAt })
    const due = a.openedAt + this.limits.loginTimeoutMs
    const cur = await this.ctx.storage.getAlarm()
    if (cur === null || cur > due) await this.ctx.storage.setAlarm(due)
    return new Response(null, { status: 101, webSocket: pair[0], headers: { 'Sec-WebSocket-Protocol': RELAY_SUBPROTOCOL } })
  }

  async alarm(): Promise<void> {
    const now = Date.now()
    const socks = this.ctx.getWebSockets('daemon')
    const pending: Array<[WebSocket, DaemonAtt]> = []
    for (const ws of socks) { const a = this.att(ws); if (a?.role === 'daemon' && !a.authed && !a.replaced) pending.push([ws, a]) }
    const expired = new Set(expiredLogins(pending.map(p => p[1]), now, this.limits.loginTimeoutMs))
    let next: number | null = null
    for (const [ws, a] of pending) {
      if (expired.has(a)) this.fail(ws, 'login_failed', 4001)
      else next = Math.min(next ?? Infinity, a.openedAt + this.limits.loginTimeoutMs)
    }
    // 握手没完成的手机流(只知道 id 的人开满空流挡住主人的手机)
    const phones: Array<[WebSocket, PhoneAtt]> = []
    for (const ws of this.ctx.getWebSockets('phone')) { const a = this.att(ws); if (a?.role === 'phone' && !a.rejected && !a.established && a.openedAt !== undefined) phones.push([ws, a]) }
    const stale = new Set(expiredPhoneStreams(phones.map(p => p[1]), now, this.limits.phoneHandshakeMs))
    for (const [ws, a] of phones) {
      if (stale.has(a)) {
        ws.serializeAttachment({ ...a, rejected: true } satisfies PhoneAtt)   // 关闭握手完成前别再占名额
        this.buckets.delete(`p:${a.stream}`)
        this.fail(ws, 'handshake_timeout', 1008)
      } else next = Math.min(next ?? Infinity, a.openedAt! + this.limits.phoneHandshakeMs)
    }
    for (const [ws, a] of this.joinSockets()) {
      const due = joinDue(a)
      if (due <= now) this.closeJoin(ws, a, this.currentDaemon())
      else next = Math.min(next ?? Infinity, due)
    }
    await this.ctx.blockConcurrencyWhile(async () => {
      const opens = await this.ctx.storage.get<StoredJoinOpen[]>(JOIN_OPENS_KEY)
      if (opens) {
        const recent = this.recentJoinOpens(opens, now)
        if (recent.length === 0) await this.ctx.storage.delete(JOIN_OPENS_KEY)
        else {
          if (recent.length !== opens.length) await this.ctx.storage.put(JOIN_OPENS_KEY, recent)
          next = Math.min(next ?? Infinity, openedAt(recent[0]!) + JOIN_OPEN_WINDOW_MS)
        }
      }
      if (next !== null) await this.scheduleAlarm(next)
    })
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const a = this.att(ws)
    if (!a) return
    if (a.role === 'join') { await this.onJoinMessage(ws, a, message); return }
    if (typeof message !== 'string') return   // 协议全是 JSON 文本
    if (message === '{"ping":1}') { this.sendJson(ws, { pong: 1 }); return }
    if (a.role === 'phone') { await this.onPhoneMessage(ws, a, message); return }
    if (!a.authed) { if (!a.replaced) await this.onLogin(ws, a, message); return }   // 被挤掉的未登录 socket:什么也不做
    if (a.hubRole === 'standby') { this.onStandbyData(ws, message); return }
    await this.onDaemonData(ws, message)
  }

  private async onLogin(ws: WebSocket, a: DaemonAtt, raw: string): Promise<void> {
    let obj: unknown
    try { obj = JSON.parse(raw) } catch { this.fail(ws, 'login_failed', 4001); return }
    const m = DaemonControl.safeParse(obj)
    if (!m.success || !('pub' in m.data)) { this.fail(ws, 'login_failed', 4001); return }
    const { pub, sig, epoch, hubRole } = m.data
    // 纪元只能是 ≥ 1 的安全整数;角色不带纪元没有意义(签名里也没它)⇒ 当坏登录。
    if (epoch !== undefined ? !relayEpochValid(epoch) : hubRole !== undefined) { this.fail(ws, 'login_failed', 4001); return }
    if (!verifyRelayLogin(a.id, a.challenge, pub, sig, epoch !== undefined ? { epoch, hubRole } : undefined)) {
      this.fail(ws, 'login_failed', 4001)
      return
    }
    const storedEpoch = await this.hubEpoch()
    // 已认证的 socket 在等 storage 的时候不会被别的事件插进来(输入闸),但被挤掉的未登录 socket 要再看一眼。
    const cur = this.att(ws)
    if (cur?.role !== 'daemon' || cur.replaced || cur.authed) return

    if (epoch !== undefined && hubRole === 'standby') {
      ws.serializeAttachment({ ...a, authed: true, authedAt: Date.now(), challenge: '', epoch, hubRole: 'standby' } satisfies DaemonAtt)
      count(this.env, 'daemon_login_standby')
      this.sendJson(ws, { login_ok: true })
      this.sendJson(ws, { primary_status: { online: !!this.currentDaemon(ws), epoch: storedEpoch } })
      return
    }
    // 主机(或老 daemon):纪元比房间记着的小 ⇒ 拒;在线的主机原样不动。
    if ((epoch ?? 0) < storedEpoch) { this.fail(ws, 'epoch_stale', 4009); return }
    const nextEpoch = epoch ?? storedEpoch
    if (nextEpoch !== storedEpoch) await this.ctx.storage.put(HUB_EPOCH_KEY, nextEpoch)
    // 新的已认证连接替换旧的:先把旧的标成 replaced 再关,它的 close 回调就什么也不动。备机不动。
    for (const old of this.ctx.getWebSockets('daemon')) {
      if (old === ws) continue
      const oa = this.att(old)
      if (oa?.role === 'daemon' && oa.authed && !oa.replaced && oa.hubRole !== 'standby') {
        for (const [join, ja] of this.joinSockets()) {
          if (ja.daemon === oa.generation) this.closeJoin(join, ja, null, 'daemon_offline')
        }
        old.serializeAttachment({ ...oa, replaced: true, join: false })
        // 被更高纪元顶掉的旧主机直接收到 epoch_stale(它重连也只会拿到这个),好立刻停手;同纪元重连照旧 replaced。
        if (nextEpoch > (oa.epoch ?? 0)) this.fail(old, 'epoch_stale', 4009)
        else { try { old.close(4000, 'replaced') } catch { /* 已经关了 */ } }
      }
    }
    const fields = epoch !== undefined ? { epoch, hubRole: 'primary' as const } : {}
    ws.serializeAttachment({ ...a, authed: true, authedAt: Date.now(), challenge: '', generation: this.joinId(), ...fields } satisfies DaemonAtt)
    count(this.env, 'daemon_login')
    this.sendJson(ws, { login_ok: true })
    this.notifyStandbys({ primary_status: { online: true, epoch: nextEpoch } })
  }

  /** 备机只旁听:除了心跳一概不理(不许它往手机流里写、不许动推送登记)。 */
  private onStandbyData(ws: WebSocket, raw: string): void {
    let msg: unknown
    try { msg = JSON.parse(raw) } catch { return }
    if (msg && typeof msg === 'object' && 'ping' in msg) this.sendJson(ws, { pong: (msg as { ping: unknown }).ping })
  }

  async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    try { ws.close(code === 1005 ? 1000 : code) } catch { /* 已经关了 */ }
    const a = this.att(ws)
    if (!a) return
    if (a.role === 'phone') { this.onPhoneClose(ws, a); return }
    if (a.role === 'join') { this.closeJoin(ws, a, this.currentDaemon()); return }
    if (a.authed && !a.replaced && a.hubRole !== 'standby' && !this.currentDaemon(ws)) {
      for (const [join, ja] of this.joinSockets()) this.closeJoin(join, ja, null, 'daemon_offline')
      this.onDaemonGone()
      if (this.standbySockets().length) this.notifyStandbys({ primary_offline: { epoch: await this.hubEpoch(), at: Date.now() } })
    }
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    await this.webSocketClose(ws, 1011)
  }

  // Cloudflare's automatic reply covers every socket in the object. While
  // joins are open, handle the legacy heartbeat here so they receive only join frames.
  private updateHeartbeatMode() {
    if (this.joinSockets().length) this.ctx.setWebSocketAutoResponse()
    else this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('{"ping":1}', '{"pong":1}'))
  }

  private joinId() {
    return b64uEncode(crypto.getRandomValues(new Uint8Array(16)))
  }

  private async scheduleAlarm(due: number) {
    const current = await this.ctx.storage.getAlarm()
    if (current === null || current > due) await this.ctx.storage.setAlarm(due)
  }

  private joinSockets(tag = 'join'): Array<[WebSocket, JoinAtt]> {
    return this.ctx.getWebSockets(tag).flatMap(ws => {
      const a = this.att(ws)
      return a?.role === 'join' && a.phase !== 'closed' ? [[ws, a]] : []
    })
  }

  private recentJoinOpens(opens: StoredJoinOpen[], now: number) {
    return opens.filter(open => openedAt(open) > now - JOIN_OPEN_WINDOW_MS)
  }

  private async openJoin(ip: string | null) {
    const pair = new WebSocketPair()
    const response = new Response(null, { status: 101, webSocket: pair[0] })
    const reject = (error: RelayError, closeCode: number) => {
      this.ctx.acceptWebSocket(pair[1])
      this.fail(pair[1], error, closeCode)
      return response
    }
    const daemon = this.currentDaemon()
    const da = daemon && this.att(daemon)
    if (!daemon) return reject('daemon_offline', 1011)
    if (da?.role !== 'daemon' || !da.join || !da.generation) return reject('join_unsupported', 1008)
    if (this.joinSockets().length >= JOIN_LIMIT) return reject('too_many_streams', 1013)

    // Persist bounded rolling budgets across hibernation. The room ID scopes
    // the source digest and the original address stays in the request.
    const source = b64uEncode(new Uint8Array(await crypto.subtle.digest('SHA-256',
      new TextEncoder().encode(da.id + ':' + (ip ?? '')))))
    const now = Date.now()
    const recent = this.recentJoinOpens(await this.ctx.storage.get<StoredJoinOpen[]>(JOIN_OPENS_KEY) ?? [], now)
    if (recent.filter(open => typeof open !== 'number' && open.source === source).length >= JOIN_OPENS_PER_SOURCE ||
        recent.length >= JOIN_OPENS_PER_MINUTE) return reject('rate_limited', 1008)

    const flow = this.joinId()
    const a: JoinAtt = { role: 'join', flow, daemon: da.generation, openedAt: now, idleAt: now,
      phaseAt: now + JOIN_FIRST_MS, phase: 'hello', budget: { tokens: 8, at: now } }
    await this.scheduleAlarm(Math.min(joinDue(a), (recent.length ? openedAt(recent[0]!) : now) + JOIN_OPEN_WINDOW_MS))
    await this.ctx.storage.put(JOIN_OPENS_KEY, [...recent, { at: now, source } satisfies JoinOpen])
    this.ctx.acceptWebSocket(pair[1], ['join', flow])
    pair[1].serializeAttachment(a)
    this.updateHeartbeatMode()
    return response
  }

  private sameJoinDaemon(daemon: WebSocket | null, a: JoinAtt) {
    const da = daemon && this.att(daemon)
    return da?.role === 'daemon' && da.join === true && da.generation === a.daemon
  }

  private closeJoin(ws: WebSocket, a: JoinAtt, daemon: WebSocket | null, error?: RelayError) {
    if (a.phase === 'closed') return
    ws.serializeAttachment({ ...a, phase: 'closed' } satisfies JoinAtt)
    this.updateHeartbeatMode()
    if (daemon && this.sameJoinDaemon(daemon, a)) this.sendJson(daemon, { join_close: { flow: a.flow } })
    if (error) this.fail(ws, error, 1008)
    else { try { ws.close(1000) } catch { /* already closing */ } }
  }

  private async onJoinMessage(ws: WebSocket, a: JoinAtt, raw: string | ArrayBuffer) {
    if (a.phase === 'closed') return
    const now = Date.now()
    const daemon = this.currentDaemon()
    if (!daemon || !this.sameJoinDaemon(daemon, a)) { this.closeJoin(ws, a, null, 'daemon_offline'); return }
    if (joinDue(a) <= now || typeof raw !== 'string') { this.closeJoin(ws, a, daemon); return }
    if (utf8Len(raw) > JOIN_MAX_FRAME_BYTES) { this.closeJoin(ws, a, daemon, 'frame_too_large'); return }
    if (!useJoinBudget(a.budget, now)) { this.closeJoin(ws, a, daemon, 'rate_limited'); return }
    let parsed: unknown
    try { parsed = JSON.parse(raw) } catch { this.closeJoin(ws, a, daemon); return }
    const frame = PhoneJoinInputFrame.safeParse(parsed)
    if (!frame.success || a.phase === 'reply' || (a.phase === 'hello') !== (frame.data.type === 'hello')) {
      this.closeJoin(ws, a, daemon)
      return
    }
    if (a.phase === 'hello') { a.phase = 'reply'; a.phaseAt = now + JOIN_HANDSHAKE_MS }
    else { a.phase = 'live'; a.phaseAt = a.openedAt + JOIN_TOTAL_MS }
    a.idleAt = now
    ws.serializeAttachment(a)
    this.sendJson(daemon, { join_in: { flow: a.flow, frame: frame.data } })
    await this.scheduleAlarm(joinDue(a))
  }

  private async onJoinControl(ws: WebSocket, msg: Record<string, unknown>) {
    const da = this.att(ws)
    if (da?.role !== 'daemon' || ws !== this.currentDaemon() || !da.generation) return
    const outer = msg.join_out as { flow?: unknown; frame?: unknown } | undefined
    if (typeof outer?.flow === 'string' && /^[\w-]{22}$/.test(outer.flow) && outer.frame !== undefined &&
        utf8Len(JSON.stringify(outer.frame)) > JOIN_MAX_FRAME_BYTES) {
      const match = this.joinSockets(outer.flow).find(([, a]) => a.flow === outer.flow && this.sameJoinDaemon(ws, a))
      if (match) this.closeJoin(...match, ws, 'frame_too_large')
      return
    }
    const parsed = PhoneJoinFromDaemon.safeParse(msg)
    if (!parsed.success) return
    const control = parsed.data
    if ('join_cap' in control) {
      ws.serializeAttachment({ ...da, join: true })
      return
    }
    const flow = 'join_close' in control ? control.join_close.flow : control.join_out.flow
    const match = this.joinSockets(flow).find(([, a]) => a.flow === flow && this.sameJoinDaemon(ws, a))
    if (!match) return
    const [phone, a] = match
    const now = Date.now()
    if ('join_close' in control) { this.closeJoin(phone, a, null); return }
    if (joinDue(a) <= now) { this.closeJoin(phone, a, ws); return }
    const { frame } = control.join_out
    if (!useJoinBudget(a.budget, now)) { this.closeJoin(phone, a, ws, 'rate_limited'); return }
    if (frame.type === 'hello_ok' && a.phase === 'reply') {
      a.phase = 'first'
      a.phaseAt = now + JOIN_HANDSHAKE_MS
    } else if (frame.type !== 'sealed' || a.phase !== 'live') {
      this.closeJoin(phone, a, ws)
      return
    }
    a.idleAt = now
    phone.serializeAttachment(a)
    this.sendJson(phone, frame)
    await this.scheduleAlarm(joinDue(a))
  }

  // ── 用量与限额 ────────────────────────────────────────────────────
  private buckets = new Map<string, TokenBucket>()
  private usageCache: { day: string; bytes: number; pushes: number; flushedBytes: number } | null = null
  private lastDaemonRateErr = 0
  private streamSeq = 0

  /** 模拟休眠:扔掉全部内存状态(测试用;真休眠由运行时做)。 */
  forgetMemory(): void {
    this.buckets.clear()
    this.usageCache = null
    this.lastDaemonRateErr = 0
  }

  private bucket(key: string, rate: { capacity: number; refillPerSec: number }): TokenBucket {
    let b = this.buckets.get(key)
    if (!b) { b = makeBucket(rate.capacity, rate.refillPerSec); this.buckets.set(key, b) }
    return b
  }

  protected async usage(): Promise<{ day: string; bytes: number; pushes: number }> {
    const day = utcDay(Date.now())
    if (!this.usageCache || this.usageCache.day !== day) {
      const stored = await this.ctx.storage.get<{ bytes: number; pushes: number }>(`usage:${day}`)
      this.usageCache = { day, bytes: stored?.bytes ?? 0, pushes: stored?.pushes ?? 0, flushedBytes: stored?.bytes ?? 0 }
    }
    return this.usageCache
  }

  private async flushUsage(): Promise<void> {
    const u = this.usageCache
    if (!u) return
    u.flushedBytes = u.bytes
    await this.ctx.storage.put(`usage:${u.day}`, { bytes: u.bytes, pushes: u.pushes })
  }

  /** daemon→手机字节计数:内存累加,每多 1 MiB 落一次盘(休眠丢掉的最多 1 MiB,可接受)。 */
  protected async addBytes(n: number): Promise<void> {
    const u = await this.usage()
    ;(u as { bytes: number }).bytes += n
    if (this.usageCache && this.usageCache.bytes - this.usageCache.flushedBytes >= 1024 * 1024) await this.flushUsage()
  }

  /** 推送计数:超额返回 false;每条都落盘(推送量小)。 */
  protected async bumpPushes(): Promise<boolean> {
    const u = await this.usage()
    if (u.pushes >= this.limits.dailyPushes) return false
    ;(u as { pushes: number }).pushes += 1
    await this.flushUsage()
    return true
  }

  // ── 手机流 / daemon 数据 ──────────────────────────────────────────
  protected async onPhoneOpen(): Promise<Response> {
    const pair = new WebSocketPair()
    const server = pair[1]
    const stream = `s${Date.now().toString(36)}${(this.streamSeq++).toString(36)}${b64uEncode(crypto.getRandomValues(new Uint8Array(3)))}`
    const others = this.ctx.getWebSockets('phone').filter(w => { const x = this.att(w); return x?.role === 'phone' && !x.rejected }).length
    let reject: RelayError | null = null
    let closeCode = 1013
    if (!this.currentDaemon()) { reject = 'daemon_offline'; closeCode = 1011 }
    else if (others >= this.limits.maxPhoneStreams) reject = 'too_many_streams'
    else if ((await this.usage()).bytes >= this.limits.dailyBytes) reject = 'quota_exceeded'
    this.ctx.acceptWebSocket(server, ['phone', stream])
    const openedAt = Date.now()
    server.serializeAttachment(reject ? { role: 'phone', stream, rejected: true } satisfies PhoneAtt : { role: 'phone', stream, openedAt } satisfies PhoneAtt)
    if (reject) this.fail(server, reject, closeCode)
    else {
      const due = openedAt + this.limits.phoneHandshakeMs
      const cur = await this.ctx.storage.getAlarm()
      if (cur === null || cur > due) await this.ctx.storage.setAlarm(due)
    }
    return new Response(null, { status: 101, webSocket: pair[0] })
  }

  protected async onPhoneMessage(ws: WebSocket, a: PhoneAtt, raw: string): Promise<void> {
    if (a.rejected) return
    const size = utf8Len(raw)
    if (size > this.limits.maxFrameBytes) { this.fail(ws, 'frame_too_large', 1009); return }
    if (!this.bucket(`p:${a.stream}`, this.limits.phoneRate).take(Date.now())) { this.fail(ws, 'rate_limited', 1008); return }
    const daemon = this.currentDaemon()
    if (!daemon) { this.fail(ws, 'daemon_offline', 1011); return }
    let frame: unknown
    try { frame = JSON.parse(raw) } catch { return }   // 必须是 JSON 信封,内容不透明
    this.sendJson(daemon, { stream: a.stream, frame })
    // 上行不计日流量配额:只知道 id 的人能开手机流,若上行也计,他刷满配额就能把主人的手机全挡在外面。
    // 上行已有每流速率 + 帧大小 + 流数上限;配额只管 daemon 主动下发的量。
  }

  protected onPhoneClose(_ws: WebSocket, a: PhoneAtt): void {
    if (a.rejected) return
    this.buckets.delete(`p:${a.stream}`)
    const daemon = this.currentDaemon()
    if (daemon) this.sendJson(daemon, { stream: a.stream, closed: true })
  }

  protected onDaemonGone(): void {
    for (const p of this.ctx.getWebSockets('phone')) this.fail(p, 'daemon_offline', 1011)
  }

  protected async onDaemonData(ws: WebSocket, raw: string): Promise<void> {
    const size = utf8Len(raw)
    if (size > this.limits.maxFrameBytes) { this.sendJson(ws, { error: 'frame_too_large' }); return }
    let msg: Record<string, unknown> | null = null
    try { msg = JSON.parse(raw) as Record<string, unknown> } catch { /* Invalid frames still use the daemon budget. */ }
    if (msg && typeof msg === 'object' && ('join_cap' in msg || 'join_out' in msg || 'join_close' in msg)) {
      await this.onJoinControl(ws, msg)
      return
    }
    const now = Date.now()
    if (!this.bucket('daemon', this.limits.daemonRate).take(now)) {
      if (now - this.lastDaemonRateErr >= 1000) { this.lastDaemonRateErr = now; this.sendJson(ws, { error: 'rate_limited' }) }
      return
    }
    if (!msg || typeof msg !== 'object') return
    if (msg.ping !== undefined) { this.sendJson(ws, { pong: msg.ping }); return }   // 非固定串的老式 ping
    if (typeof msg.stream === 'string') {
      // tag 名('daemon' / 'phone')也能被 getWebSockets 命中 —— 必须核对 attachment。
      const phone = this.ctx.getWebSockets(msg.stream).find(w => {
        const x = this.att(w)
        return x?.role === 'phone' && x.stream === msg.stream && !x.rejected
      })
      if (!phone) return   // 未知 / 已关 / 被拒的流 —— 丢
      if (msg.close === true) {
        // daemon 认不出这条流(auth_failed 已作为帧发过去了)⇒ 关掉它、立刻腾名额。标 rejected:关闭握手
        // 完成前它还在 getWebSockets 里,别占名额;它的 close 回调也就不再回头通知 daemon。
        phone.serializeAttachment({ role: 'phone', stream: msg.stream, rejected: true } satisfies PhoneAtt)
        this.buckets.delete(`p:${msg.stream}`)
        count(this.env, 'stream_closed_by_daemon')
        try { phone.close(1008, 'closed_by_daemon') } catch { /* 已经关了 */ }
        return
      }
      const pa = this.att(phone)
      if (pa?.role === 'phone' && !pa.established) phone.serializeAttachment({ ...pa, established: true } satisfies PhoneAtt)
      this.sendJson(phone, msg.frame ?? {})
      await this.addBytes(size)
      return
    }
    await this.onDaemonControl(ws, msg)
  }

  /** 测试替换点:真实现是 sendPush(env, …)。 */
  protected pushSend = (reg: { platform: PushPlatformT; token: string }, sealed: SealedPush, collapseId: string | undefined): Promise<PushOutcome> =>
    sendPush(this.env, reg, sealed, collapseId)

  protected async onDaemonControl(ws: WebSocket, msg: Record<string, unknown>): Promise<void> {
    const m = DaemonControl.safeParse(msg)
    if (!m.success) return
    const c = m.data
    if ('push_reg' in c) {
      const { device, platform, token } = c.push_reg
      if (!pushTokenValid(platform, token)) { this.sendJson(ws, { push_result: { device, ok: false, code: 'invalid_token' } }); return }
      const existing = await this.ctx.storage.get(`reg:${device}`)
      if (!existing) {
        const n = (await this.ctx.storage.list({ prefix: 'reg:' })).size
        if (n >= this.limits.maxPushRegistrations) { this.sendJson(ws, { push_result: { device, ok: false, code: 'too_many_devices' } }); return }
      }
      await this.ctx.storage.put(`reg:${device}`, { platform, token, at: Date.now() })
      return
    }
    if ('push_unreg' in c) { await this.ctx.storage.delete(`reg:${c.push_unreg.device}`); return }
    if ('push_sync' in c) {
      // 权威清单:daemon 漏发过的 unreg(离线时撤销的设备)在下次登录时一并清掉。
      const keep = new Set(c.push_sync.devices.map(d => `reg:${d}`))
      const stale = [...(await this.ctx.storage.list({ prefix: 'reg:' })).keys()].filter(k => !keep.has(k))
      if (stale.length) await this.ctx.storage.delete(stale)
      return
    }
    if ('push' in c) {
      const { device, sealed, collapseId, ref } = c.push
      const reply = (ok: boolean, code: string) => this.sendJson(ws, { push_result: { device, ok, code, ...(ref !== undefined ? { ref } : {}) } })
      const reg = await this.ctx.storage.get<{ platform: PushPlatformT; token: string }>(`reg:${device}`)
      if (!reg) { reply(false, 'not_registered'); return }
      if (!(await this.bumpPushes())) { count(this.env, 'push_quota'); reply(false, 'quota_exceeded'); return }
      // Provider collapse scope includes the registration token, which can be shared across rooms.
      const scopedCollapse = collapseId === undefined ? undefined : b64uEncode(new Uint8Array(
        await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify([this.ctx.id.toString(), collapseId]))),
      ))
      const r = await this.pushSend(reg, sealed as SealedPush, scopedCollapse)
      count(this.env, r.ok ? 'push_ok' : 'push_fail')
      if (!r.ok && r.invalid) {
        await this.ctx.storage.delete(`reg:${device}`)
        this.sendJson(ws, { push_invalid: { device } })
      }
      reply(r.ok, r.code)
    }
    // 登录帧({pub,sig})在已认证之后再来:忽略。
  }
}
