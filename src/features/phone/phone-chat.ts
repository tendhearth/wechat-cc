import type { SayReceipts } from '../../ports/matters'
import { sayTextHash } from '../../lib/content-hash'
/**
 * phone-chat.ts — 手机「跟 CC 说」(spec 2026-10-01 §1.1、§3):收下即回,companionConverse 在后台跑,
 * 回复经 matter/<聊天> 主题唤醒手机去拉。隧道约 15 秒没流量就断,所以不能同步等回复。
 * 表只在内存:daemon 重启就忘(手机按「可能没送到」处理,见 apps/app/src/view/chat.ts)。
 *
 * `converse` 由接线方给,必须走既有的回合串行入口(和微信 / 桌面「跟 CC 说」同一条),
 * 这里不管串行,只管:一次一句、按 requestId 去重、失败不自动重发(重试 = 同一 requestId 再发)。
 * 上一句还在答时又来一句(2026-12-28):手机说了 wait 就先替它拿着,答完按顺序接着说 —— 手机切到后台就停了,
 * 拿在手机上等于没发。没说 wait 的(旧版 App、手桌面)照旧 chat_busy。拿着的句子轮到时才记回执:
 * 重启丢了它,手机按「可能没送到」同一个 requestId 再发一次就能真的说出去。
 * 超时判了 failed 之后回复才到 ⇒ 翻成 replied(重试不会再跑一轮)。
 */
export type ChatJobStatus = 'pending' | 'replied' | 'failed'
export type ChatJobError = 'busy' | 'unavailable' | 'not_configured'
export interface ChatJob { requestId: string; matterId: string; text: string; status: ChatJobStatus; since: number; error?: ChatJobError }
/** 这一句带的图(2026-10-06):手机先把图分块传成材料暂存,再用草稿 id + 材料 id 引用。 */
export interface PhoneChatMaterials { draftId: string; attachmentIds: string[] }
export interface PhoneChatImage { mime: string; bytes: Uint8Array }
export interface PhoneChat {
  /** 收下即回。抛 'no_owner_chat' | 'chat_busy' | 'input_conflict'(同一 requestId 换了正文或图)| 取图的错误(invalid_attachment 等)。 */
  say(requestId: string, text: string, materials?: PhoneChatMaterials, opts?: { wait?: boolean }): ChatJob
  /** 拿着、还没轮到的那几句(先来的在前)。 */
  waiting?(): ChatJob[]
  /** 还没轮到的那句拿回来(原话交还,当它没说过);已经开口 / 不认识 / 带图(图拿不回去)⇒ null。 */
  takeBack?(requestId: string): string | null
  state(): { pending: ChatJob | null; failed: ChatJob | null }
  receipt?(requestId: string): { requestId: string; status: 'pending' | 'replied' | 'failed'; since: number } | null
  /** 正在等回复的那件事的 matterId(给主题来源)。 */
  pendingMatter(): string | null
}
export const PHONE_CHAT_JOB_TTL_MS = 3_600_000
/** converse 挂住超过这么久就判失败,免得一个卡死的回合让手机永远 chat_busy。 */
export const PHONE_CHAT_TIMEOUT_MS = 600_000
const MAX_JOBS = 50
/** 最多替手机拿着几句;再多就 chat_busy。 */
export const PHONE_CHAT_MAX_WAITING = 5
/** 微信那轮正在答:隔这么久再试一次(只对说了 wait 的句子;reply_sink_busy 在这一句开口之前就抛,没有说过半句)。 */
export const PHONE_CHAT_BUSY_RETRY_MS = 2_000

const errorOf = (e: unknown): ChatJobError => {
  const m = e instanceof Error ? e.message : ''
  if (m === 'reply_sink_busy' || m === 'owner_chat_in_chatroom_mode') return 'busy'
  if (m === 'companion_owner_chat_not_configured') return 'not_configured'
  return 'unavailable'
}

export function makePhoneChat(d: {
  receipts?: SayReceipts
  converse(text: string, images?: PhoneChatImage[]): Promise<{ reply: string; historyReply?: string }>
  /** 按主人校验并取出这一句引用的图(读出字节后暂存即删)。没接 ⇒ 带图的一句 409 不收。 */
  takeImages?(materials: PhoneChatMaterials): PhoneChatImage[]
  peekOwnerMatterId?(): string | null
  ownerMatterId(): string | null
  /** 这一句开始等回复(pendingMatter 变成它):手机主题据此马上算出 working,不等兜底轮询。 */
  onPending?(matterId: string): void
  onSettled?(matterId: string): void
  now?: () => number
  log?: (tag: string, line: string) => void
}): PhoneChat {
  const now = d.now ?? (() => Date.now())
  const jobs = new Map<string, ChatJob>()
  let pending: ChatJob | null = null
  let failed: ChatJob | null = null
  /** 结束时刻(只内部用,不进回包):过期按它算,不按收下时刻。 */
  const settledAt = new WeakMap<ChatJob, number>()
  // 图只在内存里跟着这一句:失败后同一 requestId 重试要用同一组图(暂存已经删了,不能再取一次)。
  const imagesOf = new WeakMap<ChatJob, PhoneChatImage[]>()
  const materialKey = new WeakMap<ChatJob, string>()
  const waiting: ChatJob[] = []
  const hashes = new WeakMap<ChatJob, string>()
  const patient = new WeakSet<ChatJob>()
  const keyOf = (m?: PhoneChatMaterials) => JSON.stringify(m?.attachmentIds ?? [])
  const ageFrom = (j: ChatJob) => settledAt.get(j) ?? j.since
  const sweep = () => {
    const cutoff = now() - PHONE_CHAT_JOB_TTL_MS
    for (const [k, j] of jobs) if (j.status !== 'pending' && (ageFrom(j) < cutoff || jobs.size > MAX_JOBS)) jobs.delete(k)
  }
  const wake = (job: ChatJob) => {
    try { d.onSettled?.(job.matterId) } catch { /* 唤醒失败不影响结果 */ }
  }
  const log = (line: string) => {
    try { d.log?.('PHONE_CHAT', line) } catch { /* 日志坏了不影响结果 */ }
  }
  const run = (job: ChatJob) => {
    pending = job
    try { d.onPending?.(job.matterId) } catch { /* 唤醒失败不影响结果 */ }
    let done = false
    /** 微信那轮还没答完,这一句还没开口。 */
    let holding = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const finish = (e: unknown | null) => {
      if (done) return
      done = true
      if (timer) clearTimeout(timer)
      settledAt.set(job, now())
      if (e === null) job.status = 'replied'
      else { job.status = 'failed'; job.error = errorOf(e); failed = job }
      // 先放开 pending 再做任何可能抛的事:主人对话不能被卡成永远 busy。
      if (pending === job) pending = null
      // 先接上下一句再叫醒:叫醒里看到的不能是「没人在答」,也不能让别的话插到拿着的前面。
      runNext()
      wake(job)
      if (e !== null) log(`say ${job.requestId.slice(0, 8)} failed: ${job.error}`)
    }
    const dropReceipt = () => { try { d.receipts?.drop(job.requestId) } catch { log('failed receipt could not be cleared') } }
    timer = setTimeout(() => {
      if (holding) dropReceipt()   // 一直没开口 ⇒ 重试是安全的
      finish(new Error(holding ? 'reply_sink_busy' : 'phone_chat_timeout'))
    }, PHONE_CHAT_TIMEOUT_MS)
    ;(timer as { unref?: () => void }).unref?.()
    // Promise.resolve().then:converse 同步抛错也落成 failed,不会让 pending 卡死。
    const attempt = (): void => void Promise.resolve().then(() => { const images = imagesOf.get(job); return images?.length ? d.converse(job.text, images) : d.converse(job.text) }).then(
      result => {
        try { d.receipts?.settle(job.requestId, result.historyReply ?? result.reply) } catch { log('reply receipt could not be settled; keep the reservation') }
        if (!done) return finish(null)
        // 超时后才回来的成功(终审 I2):这句其实办成了、回复已落进对话 ⇒ 翻成 replied,
        // 同一 requestId 的重试去重成 replied、不起第二轮;它若还挂在 failed 上就撤掉(别人的 failed 不动)。
        // 再唤醒一次手机去拉。promise 只会 resolve 一次,所以至多多发这一次。
        job.status = 'replied'; delete job.error
        settledAt.set(job, now())
        if (failed === job) failed = null
        log(`say ${job.requestId.slice(0, 8)} late reply`)
        wake(job)
      },
      e => {
        if (!done && patient.has(job) && e instanceof Error && e.message === 'reply_sink_busy') {
          holding = true
          const again = setTimeout(() => { if (done) return; holding = false; attempt() }, PHONE_CHAT_BUSY_RETRY_MS)
          ;(again as { unref?: () => void }).unref?.()
          return
        }
        // Only a settled rejection is retryable; timeout/transport uncertainty keeps its reservation.
        dropReceipt()
        finish(e)
      },
    )
    attempt()
  }
  const hashOf = (text: string, materials?: PhoneChatMaterials) => sayTextHash(JSON.stringify([text, materials ?? null]))
  /** 上一句落定 ⇒ 接着说拿着的下一句。别的句子的 failed 留着,免得它悄悄消失。 */
  const runNext = (): void => {
    const next = waiting.shift()
    if (!next) return
    try {
      if ((d.peekOwnerMatterId ?? d.ownerMatterId)() !== next.matterId) throw new Error('owner_changed')
      if (d.receipts && !d.receipts.reserve({ requestId: next.requestId, matterId: next.matterId, textHash: hashes.get(next)! }).fresh) throw new Error('already_reserved')
    } catch {
      next.status = 'failed'; next.error = 'unavailable'; settledAt.set(next, now()); failed = next
      log(`say ${next.requestId.slice(0, 8)} could not start after waiting`)
      runNext()
      return wake(next)
    }
    next.since = now()   // 从开口算:它排在 CC 上一句回复的后面
    run(next)
  }
  const visibleFailed = () => (failed && ageFrom(failed) >= now() - PHONE_CHAT_JOB_TTL_MS ? failed : null)
  return {
    say(requestId, text, materials, opts) {
      const seen = jobs.get(requestId)
      // 同一 requestId 换了正文或图 = 客户端的 bug(app 正文一改就换 id):不当成重试 / 去重,409 说清楚(与工作台补充同一个码)。
      if (seen && (seen.text !== text || materialKey.get(seen) !== keyOf(materials))) throw new Error('input_conflict')
      if (seen && seen.status !== 'failed') return { ...seen }
      const held = !!pending && pending.requestId !== requestId
      if (held && (!opts?.wait || waiting.length >= PHONE_CHAT_MAX_WAITING)) throw new Error('chat_busy')
      const matterId = d.ownerMatterId()
      if (!matterId) throw new Error('no_owner_chat')
      // Reserve before dispatch. A restart must never re-run an uncertain accepted turn.
      // 拿着的那句只查不占:轮到它开口才占(runNext)。
      const textHash = hashOf(text, materials)
      if (d.receipts) {
        const reserved = held ? null : d.receipts.reserve({ requestId, matterId, textHash })
        const prior = reserved ? (reserved.fresh ? null : reserved.receipt) : d.receipts.get(requestId)
        if (prior) {
          if (prior.matterId !== matterId || prior.textHash !== textHash) throw new Error('input_conflict')
          return { requestId, matterId, text, status: prior.status === 'replied' ? 'replied' : 'pending', since: prior.createdAt }
        }
      }
      // 取图放在所有「不收」的判断之后:取出来就删暂存,不能取了又不收。重试沿用上一次取到的图。
      let images: PhoneChatImage[] = []
      if (seen) images = imagesOf.get(seen) ?? []
      else if (materials?.attachmentIds.length) {
        if (!d.takeImages) { d.receipts?.drop(requestId); throw new Error('images_not_wired') }
        try { images = d.takeImages(materials) } catch (error) { d.receipts?.drop(requestId); throw error }
      }
      const job: ChatJob = { requestId, matterId, text, status: 'pending', since: now() }
      imagesOf.set(job, images); materialKey.set(job, keyOf(materials)); hashes.set(job, textHash)
      if (opts?.wait) patient.add(job)
      // 先删再放:重试的那条挪到队尾,不会因为第一次收下得早而被当成最旧的挤掉。
      jobs.delete(requestId); jobs.set(requestId, job); sweep()
      if (held) {
        if (failed?.requestId === requestId) failed = null
        waiting.push(job)
        wake(job)
      } else { failed = null; run(job) }
      return { ...job }
    },
    state: () => {
      const f = visibleFailed()
      return { pending: pending ? { ...pending } : null, failed: f ? { ...f } : null }
    },
    waiting: () => waiting.map(j => ({ ...j })),
    takeBack: requestId => {
      const i = waiting.findIndex(j => j.requestId === requestId)
      if (i < 0 || imagesOf.get(waiting[i]!)?.length) return null
      const [job] = waiting.splice(i, 1)
      jobs.delete(requestId)
      wake(job!)
      return job!.text
    },
    receipt: requestId => {
      const owner = d.peekOwnerMatterId ? d.peekOwnerMatterId() : d.ownerMatterId(), job = jobs.get(requestId)
      if (job && job.matterId === owner) return { requestId, status: job.status, since: job.since }
      const receipt = d.receipts?.get(requestId)
      return receipt && receipt.matterId === owner ? { requestId, status: receipt.status, since: receipt.createdAt } : null
    },
    pendingMatter: () => pending?.matterId ?? null,
  }
}
