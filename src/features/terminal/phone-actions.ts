/**
 * phone-actions.ts — 手机上对终端会话做的两件事(2026-10-14):拍板等批准的那一项、接着说一句。
 *
 * 不另起一套:拍板走微信「y/n 码」同一条路(ilink 的 PendingPermissions,consume 之后中继
 * 自己 settle、登记处自己回 running);说一句走微信「@码」同一个 makeCliReplyCore(同样的
 * 网络闸门、工作台冲突、busy 登记、10 分钟上限)。结果不回推,而是成为这条会话的下一句
 * last_summary(core 自己记 running → idle)。
 */
import type { LocalTerminalTranscript } from '../../lib/terminal-record'
import { randomBytes } from 'node:crypto'
import { rowInfo, type CliEventHub, type CliSessionInfo } from '../../app/cli-events'
import type { CliSessionView } from '../../ports/cli-session'
import type { TerminalStepPayload } from '../../ports/terminal-steps'
import type { CliReplyCore } from './reply-handler'
import type { CliHelperT } from '@wechat-cc/protocol/desktop-api'
import { ACTIVITY_MAX_ITEMS } from './cli-activity'
import type { makeHelpers } from './helpers'
import { dropSaidPictures } from './said-pictures'
import type { TerminalSteps } from './terminal-steps'
import type { PictureStep, SessionImage, SessionImageChunk } from './session-pictures'

/** 手机上说一句最多这么长(终端那头是一句 prompt,不是贴文件)。 */
export const PHONE_CLI_SAY_MAX = 4000
/** 一句最多带这么多张、一张最多这么大(同跟 CC 说)。 */
export const SAY_PICTURES_MAX = 4
export const SAY_PICTURE_MAX_BYTES = 5 * 1024 * 1024

export type CliPhonePermissionResult = { ok: true; rule?: string } | { ok: false; error: 'not_found' | 'cli_not_actionable' | 'cli_permission_stale' }
export type CliPhoneActivityResult = { ok: true; items: Array<TerminalStepPayload & { id?: string }>; earlier?: string | null; source?: 'live' | 'archive' } | { ok: false; error: 'not_found' | 'cli_session_remote' | 'no_transcript' | 'invalid' }
/** 列表里「此刻那一步」看最近这么多步。 */
const NOW_STEPS = 20
const WHEREABOUTS_MS = 60_000
type SessionFile = { session_id: string; source: string; transcript_path?: string | null | undefined }

/** 送进开着的窗口那一句的结果(10-20 真机:手机先说「已送进」,其实 relay 在后台、失败了也没人告诉它)。只记每条会话最近一句。 */
export interface CliPhoneSayState { id: string; state: 'sending' | 'sent' | 'failed'; error?: string; at: number }
/** say_id 只在送进开着的窗口时给(那条路是后台的,要回头看结果);resume 那条路收下就是开跑了。 */
export type CliPhoneSayResult = { ok: true; say_id?: string } | { ok: false; error: 'not_found' | 'cli_session_busy' | 'cli_session_ended' | 'cli_session_remote' | 'cli_computer_offline' | 'cli_session_gone' | 'cli_folder_gone' | 'invalid_attachment' }
/** 这句要带的图:定了能说才去取,取来的是这台上的文件。 */
export type SayPictures = () => string[]

export type CliPhoneSayError = Extract<CliPhoneSayResult, { ok: false }>['error']
/** 交给另一台电脑去说(away-say.ts)。silent = 送出去了,没等到回音。 */
export type AwaySayOutcome = { state: 'accepted'; say_id?: string } | { state: 'refused'; error: CliPhoneSayError } | { state: 'silent' }
export interface AwaySay {
  /** images:这台上的图文件,先送到那台再说。 */
  say(s: CliSessionInfo, text: string, images?: readonly string[]): Promise<AwaySayOutcome>
  /** 那台现在收不收得了图。 */
  takesPictures?(handId: string): boolean
  /** 送进窗口那一句后来怎样了;连接断了 / 等不到 ⇒ null。 */
  settled(s: CliSessionInfo, sayId: string): Promise<Pick<CliPhoneSayState, 'state' | 'error'> | null>
}

export type CliPhoneImageError = 'not_found' | 'cli_session_remote' | 'cli_computer_offline' | 'too_large' | 'unavailable'
export type CliPhoneImageChunk = { ok: true; chunk: SessionImageChunk } | { ok: false; error: CliPhoneImageError }
/** 去会话所在的那台取一块图(away-picture.ts)。 */
export type AwayImage = (s: Pick<CliSessionInfo, 'session_id'> & { origin_agent?: string | null | undefined }, key: string, index: number, offset: number) => Promise<CliPhoneImageChunk>
/**
 * 跟到这里存着的步,编号前面带这个记号。同一步在两台电脑上编号不同:那台的桌面问图时先问家里、再读自己的,
 * 不带记号就可能拿着家里的编号在自己那份里取到另一张图。
 */
export const KEPT_STEP = 'h.'

export interface CliPhoneActions {
  activeRun?(sessionId:string):string|null
  stop?(sessionId:string,runId:string):boolean
  /** 这条会话挂着的、手机能拍的码(中继开出去的那个);没有 ⇒ null。 */
  pendingHash(sessionId: string, ask?: string | null): string | null
  rememberRule?(hash: string): string | undefined
  permission(target: { hash?: string; session_id?: string }, decision: 'allow' | 'deny', remember?: true): CliPhonePermissionResult
  /** 会话在另一台电脑上 ⇒ 经那台收下才回,所以是 Promise;这台上的当场回。 */
  say(sessionId: string, text: string, pictures?: SayPictures): CliPhoneSayResult | Promise<CliPhoneSayResult>
  /** 手机传到这台暂存的图 ⇒ 落成这台上的文件。没接(没有工作台)⇒ 缺席。 */
  pictures?(staged: { draftId: string; attachmentIds: string[] }): SayPictures
  /** 这条会话现在能不能连图一起说。 */
  takesPictures?(s: { source: string; origin_agent?: string | null | undefined; machine?: string | null | undefined }): boolean
  /** 这条会话最近一句送进窗口的结果;没有 ⇒ null。 */
  lastSay?(sessionId: string): CliPhoneSayState | null
  /** 最近几步(跑了什么、改了哪、说了什么)—— 从这件事的步读(M6d:第一次看时建那件事、导入一次),手机上看着它跑(2026-10-17)。 */
  activity(sessionId: string, page?: { limit: number; before?: string }, operator?: boolean): CliPhoneActivityResult
  /** 主人在这条会话的这一步贴的第几张图;记录不在这台上 ⇒ cli_session_remote。 */
  image?(sessionId: string, at: PictureStep, index: number): { ok: true; image: SessionImage } | { ok: false; error: 'not_found' | 'cli_session_remote' | 'too_large' }
  /** 会话在主人另一台电脑上:去那台取一块。stepId 是这里给出去的、带 KEPT_STEP 的编号。 */
  awayImage?(sessionId: string, stepId: string, index: number, offset: number): Promise<CliPhoneImageChunk>
  /** 这台上的这条会话,还有几个小助手在做;别的电脑上的、读不出来的 ⇒ 0。 */
  helpersRunning?(sessionId: string): number
  /** 这条会话派出去的小助手(helpers.ts);带 helperId 时另给它做的每一步。 */
  helpers?(sessionId: string, helperId?: string): { ok: true; helpers: CliHelperT[]; items?: Array<TerminalStepPayload & { id: string }>; cut?: boolean } | { ok: false; error: 'not_found' | 'cli_session_remote' | 'no_transcript' }
  /** 列表一眼(2026-10-17):在跑的会话此刻在做的那一步(从步读)。读不到 / 没有步骤 ⇒ null。 */
  currentStep(sessionId: string): TerminalStepPayload | null
  /** 开在电脑窗口里的 Claude 会话 id(2026-10-18);没接 ⇒ 空。 */
  liveWindows(): Set<string>
}

export interface CliPhoneActionsDeps {
  hub: { lookup(code: string): CliSessionInfo | null; list(opts?: { includeEnded?: boolean; limit?: number; sessionId?: string }): CliSessionView[] } & Partial<Pick<CliEventHub, 'observe'>>
  relay: { pendingHash(sessionId: string, ask?: string | null): string | null; owns(hash: string): boolean; rememberRule?(hash: string): string | undefined }
  /** = ilink.resolvePermission(微信「y/n 码」、桌宠权限卡用的同一个)。 */
  resolve(hash: string, decision: 'allow' | 'deny' | 'allow_always'): boolean | string
  recordReference?(sessionId:string,text:string):void
  core: Pick<CliReplyCore, 'resume'> & Partial<Pick<CliReplyCore, 'live'|'activeRun'|'stop'>>
  /** 会话在主人另一台电脑上时交给那台去说(away-say.ts)。缺席 ⇒ 照旧 cli_session_remote。 */
  away?: AwaySay
  /** 同上,取那台会话里贴的图。缺席 ⇒ cli_session_remote。 */
  awayImage?: AwayImage
  localMachine?: string
  log: (tag: string, line: string) => void
  pictures?: CliPhoneActions['pictures']
  /** 开着窗口的会话 id(live-window.ts liveSessionIds);缺席 ⇒ 空。 */
  liveIds?: () => Set<string>
  /** 这件事的步(M4b):增量读进来再从步里拿;还没有那件事 ⇒ view 当场建、导入一次(M6d,不再直接解析记录)。 */
  steps: Pick<TerminalSteps, 'view' | 'page'> & Partial<Pick<TerminalSteps, 'storedPage' | 'image' | 'pictureKey'>>
  exactSession?: import('../../ports/cli-session').CliSessionStore['get']
  helpers?: ReturnType<typeof makeHelpers>
  /** 这条会话的记录在哪(transcript-file.ts):登记里没记路径、或文件挪过的按会话号找。缺席 ⇒ 照登记的。 */
  transcriptOf?: (s: SessionFile) => string | null
  /** 结束了的会话接着说之前:记录、文件夹还在不在。缺席 ⇒ 不查,直接接。 */
  reopen?: (s: CliSessionInfo) => { ok: true; session: CliSessionInfo } | { ok: false; error: 'cli_session_gone' | 'cli_folder_gone' }
}

const UNSURE = '这句发过去了，但那台电脑没回话，不确定送到没有。先看看会话里有没有，再决定要不要重发。'
/** 带图的是先收下再送,被拒了手机只看得到这一句。 */
const PICTURE_SAY_FAILED: Partial<Record<CliPhoneSayError, string>> = {
  cli_computer_offline: '那台电脑没连上，没送到。', cli_session_busy: '它还在跑，没送进去。这一轮做完再发。',
  cli_session_ended: '这个会话接不回去了，没送到。', cli_session_gone: '那台电脑上已经没有这个会话的记录了，没送到。', cli_folder_gone: '会话的文件夹不在了，没送到。',
}
/** 没带图 ⇒ 空;带了却取不到 ⇒ null(不只发文字)。 */
const take = (pictures: SayPictures | undefined): string[] | null => { try { return pictures ? pictures() : [] } catch { return null } }

export function makeCliPhoneActions(deps: CliPhoneActionsDeps): CliPhoneActions {
  const lastSays = new Map<string, CliPhoneSayState>()
  /** 图还在往那台送的会话:后说的一句不许抢到前面去。 */
  const carrying = new Set<string>()
  const whereabouts = new Map<string, { recorded: string | null | undefined; path: string | null; at: number }>()
  /** 找一遍可能要翻整个记录目录,会话页又每几秒来问一次:找到没找到都记一分钟;登记里的路径变了就重找。 */
  const locate = (s: SessionFile): string | null => {
    const recorded = s.transcript_path
    if (!deps.transcriptOf) return recorded ?? null
    const known = whereabouts.get(s.session_id)
    if (known && known.recorded === recorded && Date.now() - known.at < WHEREABOUTS_MS) return known.path
    const path = deps.transcriptOf(s)
    whereabouts.delete(s.session_id); whereabouts.set(s.session_id, { recorded, path, at: Date.now() })
    if (whereabouts.size > 200) whereabouts.delete(whereabouts.keys().next().value!)
    return path
  }
  const elsewhere = (s: { origin_agent?: string | null | undefined; machine?: string | null | undefined }): boolean => !!s.origin_agent || !!(s.machine && deps.localMachine && s.machine !== deps.localMachine)
  const settleSay = (sessionId: string, id: string, next: Omit<CliPhoneSayState, 'id' | 'at'>) => {
    // 同一条会话又说了一句:旧的那句的结果不覆盖新的
    if (lastSays.get(sessionId)?.id === id) lastSays.set(sessionId, { id, at: Date.now(), ...next })
  }
  const noteSay = (sessionId: string, id: string) => {
    lastSays.set(sessionId, { id, state: 'sending', at: Date.now() })
    if (lastSays.size > 200) lastSays.delete(lastSays.keys().next().value!)
  }
  /** 带图的:传过去可能要好一会儿,手机不干等 —— 先收下,送到没有走「最近一句」那条路说。 */
  function sayAwayWithPictures(away: AwaySay, s: CliSessionInfo, text: string, images: readonly string[]): CliPhoneSayResult {
    const id = s.session_id, sayId = randomBytes(6).toString('hex')
    noteSay(id, sayId); carrying.add(id)
    void (async () => {
      const r = await away.say(s, text, images)
      deps.log('CLI_REPLY', `phone say +${images.length} picture(s) → ${s.source}/${id.slice(0, 6)} on ${s.origin_agent}: ${r.state === 'refused' ? r.error : r.state}`)
      if (r.state === 'refused') return settleSay(id, sayId, { state: 'failed', error: PICTURE_SAY_FAILED[r.error] ?? '没送到那台电脑，请再发一次。' })
      if (r.state === 'silent') return settleSay(id, sayId, { state: 'failed', error: UNSURE })
      const o = r.say_id ? await away.settled(s, r.say_id) : { state: 'sent' as const }
      if (o) settleSay(id, sayId, o)
    })().catch(() => settleSay(id, sayId, { state: 'failed', error: '没送到那台电脑，请再发一次。' }))
      // 会话在那台,图那台自己留着;这里的只是过路
      .finally(() => { carrying.delete(id); dropSaidPictures(images) })
    return { ok: true, say_id: sayId }
  }
  async function sayAway(away: AwaySay, s: CliSessionInfo, text: string): Promise<CliPhoneSayResult> {
    const id = s.session_id, r = await away.say(s, text)
    deps.log('CLI_REPLY', `phone say → ${s.source}/${id.slice(0, 6)} on ${s.origin_agent}: ${r.state === 'refused' ? r.error : r.state}`)
    if (r.state === 'refused') return { ok: false, error: r.error }
    if (r.state === 'accepted' && !r.say_id) return { ok: true }
    const sayId = r.state === 'accepted' ? r.say_id! : randomBytes(6).toString('hex')
    noteSay(id, sayId)
    // 送出去了没回音:可能已经送到。说「没送到」主人会重发,就成了两遍
    if (r.state === 'silent') settleSay(id, sayId, { state: 'failed', error: UNSURE })
    // 等不到结果就一直是「在送」,手机自己会说还没确认
    else void away.settled(s, sayId).then(o => { if (o) settleSay(id, sayId, o) }, () => {})
    return { ok: true, say_id: sayId }
  }
  const view = (sessionId: string): CliSessionView | null =>
    deps.hub.list({ sessionId, includeEnded: true }).find(v => v.session_id === sessionId) ?? null

  const actions:CliPhoneActions = {
    activeRun:id=>deps.core.activeRun?.(id)??null,
    stop:(id,runId)=>deps.core.stop?.(id,runId)??false,
    pendingHash: (sessionId, ask) => deps.relay.pendingHash(sessionId, ask),
    liveWindows() { try { return deps.liveIds?.() ?? new Set() } catch { return new Set() } },
    rememberRule: hash => deps.relay.rememberRule?.(hash),
    permission(target, decision, remember) {
      const hash = target.hash
      if (!hash) {
        // 只说了会话、没说是哪一条:主人看的那条和现在挂着的可能不是同一条,不猜。
        if (target.session_id && deps.relay.pendingHash(target.session_id)) return { ok: false, error: 'cli_permission_stale' }
        // 会话在等批准、可这台 daemon 没开码(主人在场,终端自己问;或转给了脑)⇒ 手机拍不了。
        const v = target.session_id ? view(target.session_id) : null
        return { ok: false, error: v?.status === 'waiting' ? 'cli_not_actionable' : 'not_found' }
      }
      // 只认终端中继开的码:手机这一口不能顺手批掉自改流水线 / 工作台的待批。
      if (!deps.relay.owns(hash)) return { ok: false, error: 'cli_permission_stale' }
      if (target.session_id && deps.relay.pendingHash(target.session_id, hash) !== hash) return { ok: false, error: 'cli_permission_stale' }
      if (remember && (!target.hash || !target.session_id || decision !== 'allow' || !deps.relay.rememberRule?.(hash)))
        return { ok: false, error: 'cli_permission_stale' }
      const receipt = deps.resolve(hash, remember ? 'allow_always' : decision)
      if (!receipt) return { ok: false, error: 'cli_permission_stale' }
      deps.log('CLI_PERMISSION', `${decision} from phone hash=${hash}`)
      return { ok: true, ...(typeof receipt === 'string' ? { rule: receipt } : {}) }
    },
    ...(deps.pictures ? { pictures: deps.pictures } : {}),
    takesPictures: s => !!deps.pictures && s.source !== 'agy' && (!elsewhere(s) || !!s.origin_agent && deps.away?.takesPictures?.(s.origin_agent) === true),
    say(sessionId, text, pictures) {
      const v = view(sessionId)
      if (!v) return { ok: false, error: 'not_found' }
      // agy 的对话是读它的库记下来的,没有钩子、也接不着说
      if (v.source === 'agy') return { ok: false, error: 'cli_session_ended' }
      const source = v.source
      // 结束了的不在「码」的查找里,按确切的会话号取
      const row = v.status === 'ended' ? deps.exactSession?.(sessionId) : null
      // 开在电脑的窗口里(2026-10-18):在跑也能说,它下一步就读到。登记说结束、窗口其实还开着的也送进窗口,不另起一份。
      const s0 = row ? rowInfo(row) : deps.hub.lookup(sessionId)
      const local0 = !!s0 && s0.session_id === sessionId && !s0.origin_agent && !(s0.machine && deps.localMachine && s0.machine !== deps.localMachine)
      // 在跑没在跑、窗口开没开着,只有那台知道:交给它按同一套规矩定
      if (deps.away && s0 && s0.session_id === sessionId && !local0) {
        if (carrying.has(sessionId)) return { ok: false, error: 'cli_session_busy' }
        // 先看那台收不收得了,再动手机传来的图:没连上就当场说,图还在、能再发
        if (pictures && !actions.takesPictures!(s0)) return { ok: false, error: 'cli_computer_offline' }
        const images = take(pictures)
        return !images ? { ok: false, error: 'invalid_attachment' } : images.length ? sayAwayWithPictures(deps.away, s0, text, images) : sayAway(deps.away, s0, text)
      }
      const w = local0 ? deps.core.live?.(s0!) ?? null : null
      if (w) {
        const images = take(pictures)
        if (!images) return { ok: false, error: 'invalid_attachment' }
        deps.log('CLI_REPLY', `phone say → live window ${w.name} for ${s0!.source}/${sessionId.slice(0, 6)}`)
        const sayId = randomBytes(6).toString('hex')
        noteSay(sessionId, sayId)
        // 已经回了「收下」:没送进去(网络闸门 / 超时 / 窗口名失效)不能只进日志 —— 会话歇着就记成这条会话的下一句,
        // 手机列表上看得见(同非窗口那条路的「没跑起来」);在跑 / 在等批准就不记,免得把它说成歇着(评审 10-19 #3)。
        void deps.core.resume(s0!, text, ...(images.length ? [{ images }] : [])).then(r => {
          if (r.kind !== 'failed') { settleSay(sessionId, sayId, { state: 'sent' }); return }
          settleSay(sessionId, sayId, { state: 'failed', error: r.text })
          deps.log('CLI_REPLY', `phone relay failed for ${s0!.source}/${sessionId.slice(0, 6)}: ${r.text}`)
          const now = view(sessionId)
          if (!now || now.status === 'running' || now.status === 'waiting') return
          try { deps.hub.observe?.({ source, session_id: s0!.session_id, cwd: s0!.cwd, ...(s0!.machine ? { machine: s0!.machine } : {}), kind: 'stop', text: `手机上那句没送到:${r.text}` }) } catch { /* 登记处出错只少一行提示 */ }
        }, err => {
          settleSay(sessionId, sayId, { state: 'failed', error: '没送进电脑上开着的窗口' })
          deps.log('CLI_REPLY', `phone relay failed: ${err instanceof Error ? err.message : String(err)}`)
        })
        return { ok: true, say_id: sayId }
      }
      // 在跑或在等批准:终端那头这一轮还没完,再起一个 resume 会和它抢同一条会话。
      if (v.status === 'running' || v.status === 'waiting') return { ok: false, error: 'cli_session_busy' }
      // 30 分钟没事件被折算成 idle 的(stale):可能只是一步长构建 / 长工具调用还在跑,
      // 这时 resume 会和终端那一轮抢同一条会话 —— 宁可拒(评审 10-15 #2)。
      if (v.stale) return { ok: false, error: 'cli_session_busy' }
      let s = v.status === 'ended' ? row && rowInfo(row) : deps.hub.lookup(sessionId)
      if (!s || s.session_id !== sessionId) return { ok: false, error: v.status === 'ended' ? 'cli_session_ended' : 'not_found' }
      // 那边(别的机器)的会话:微信「@码」转给那只手,结果回微信;手机这一口 v1 不转。
      if (s.origin_agent || (s.machine && deps.localMachine && s.machine !== deps.localMachine)) return { ok: false, error: 'cli_session_remote' }
      if (v.status === 'ended' && deps.reopen) {
        const r = deps.reopen(s)
        if (!r.ok) return r
        s = r.session
      }
      const images = take(pictures)
      if (!images) return { ok: false, error: 'invalid_attachment' }
      deps.log('CLI_REPLY', `phone say → ${s.source}/${sessionId.slice(0, 6)}${v.status === 'ended' ? ' (reopened)' : ''}`)
      void deps.core.resume(s, text, ...(images.length ? [{ images }] : [])).catch(err => deps.log('CLI_REPLY', `phone resume failed: ${err instanceof Error ? err.message : String(err)}`))
      return { ok: true }
    },
    lastSay(sessionId) { return lastSays.get(sessionId) ?? null },
    activity(sessionId, page, operator) {
      const exact = operator && deps.exactSession
      const row = exact ? exact(sessionId) : null
      const s = exact ? row && { ...row, machine: row.machine ?? undefined, origin_agent: row.origin_agent ?? undefined }
        : deps.hub.lookup(sessionId)
      if (!s || s.session_id !== sessionId) return { ok: false, error: 'not_found' }
      const stored = (local?: LocalTerminalTranscript): CliPhoneActivityResult => {
        const kept = deps.steps.storedPage?.(sessionId, page?.limit ?? ACTIVITY_MAX_ITEMS, page?.before, local)
        if (!kept) return { ok: false, error: 'invalid' }
        const result = elsewhere(s) ? { ...kept, items: kept.items.map(item => item.images ? { ...item, id: KEPT_STEP + item.id } : item) } : kept
        return page ? { ok: true, ...result, source: 'archive' }
          : { ok: true, items: result.items.filter(item => !item.notice).map(({ id, full: _full, codexInstructions: _instructions, codexUserAuthored: _authored, ...item }) => item.images ? { ...item, id } : item) }
      }
      if (row?.status === 'ended') {
        // Archived rows stay read-only. Only the exact local registration can supply a transcript to corroborate them.
        const local = !row.origin_agent && (!row.machine || row.machine === deps.localMachine)
        return stored(page && local && row.transcript_path && (row.source === 'claude' || row.source === 'codex')
          ? { source: row.source, path: row.transcript_path } : undefined)
      }
      // 主人另一台电脑上的会话:原始记录在那台,说过的话和每一步已经跟到这里存着(#1245)⇒ 手机看这一份。
      // 要整页的是桌面:当手的那台听到 remote 就读自己的原始记录(更全,带图),照旧。没跟过来的也照旧。
      if (s.origin_agent || (s.machine && deps.localMachine && s.machine !== deps.localMachine)) {
        const kept = page ? null : stored()
        return kept?.ok && kept.items.length ? kept : { ok: false, error: 'cli_session_remote' }
      }
      if (!s.transcript_path) return row ? stored() : { ok: false, error: 'no_transcript' }
      try {
        if (!page) return { ok: true, items: deps.steps.view(s, ACTIVITY_MAX_ITEMS) }
        const result = deps.steps.page(s, page.limit, page.before)
        return result ? { ok: true, ...result, ...(operator ? { source: 'live' as const } : {}) } : { ok: false, error: 'invalid' }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code
        if (row && (code === 'ENOENT' || code === 'ENOTDIR')) return stored()
        return { ok: false, error: 'no_transcript' }
      }
    },
    image(sessionId, at, index) {
      const s = deps.exactSession?.(sessionId) ?? deps.hub.lookup(sessionId)
      if (!s || s.session_id !== sessionId) return { ok: false, error: 'not_found' }
      if (s.origin_agent || (s.machine && deps.localMachine && s.machine !== deps.localMachine)) return { ok: false, error: 'cli_session_remote' }
      if (!s.transcript_path || (s.source !== 'claude' && s.source !== 'codex')) return { ok: false, error: 'not_found' }
      const image = deps.steps.image?.(sessionId, at, index, { source: s.source, path: s.transcript_path })
      return image === 'too_large' ? { ok: false, error: 'too_large' } : image ? { ok: true, image } : { ok: false, error: 'not_found' }
    },
    async awayImage(sessionId, stepId, index, offset) {
      const s = deps.exactSession?.(sessionId) ?? deps.hub.lookup(sessionId)
      // 这台自己的会话不带记号:带着记号来问的不是这里给出去的
      if (!s || s.session_id !== sessionId || !elsewhere(s) || !stepId.startsWith(KEPT_STEP)) return { ok: false, error: 'not_found' }
      const key = deps.steps.pictureKey?.(sessionId, stepId.slice(KEPT_STEP.length), index)
      if (!key) return { ok: false, error: 'not_found' }
      return deps.awayImage ? deps.awayImage(s, key, index, offset) : { ok: false, error: 'cli_session_remote' }
    },
    helpers(sessionId, helperId) {
      const s = deps.exactSession?.(sessionId) ?? deps.hub.lookup(sessionId)
      if (!deps.helpers || !s || s.session_id !== sessionId) return { ok: false, error: 'not_found' }
      if (s.origin_agent || (s.machine && deps.localMachine && s.machine !== deps.localMachine)) return { ok: false, error: 'cli_session_remote' }
      const path = locate(s)
      if (!path) return { ok: false, error: 'no_transcript' }
      const session = { session_id: s.session_id, source: s.source, transcript_path: path }
      if (helperId === undefined) return { ok: true, helpers: deps.helpers.list(session) }
      const one = deps.helpers.open(session, helperId)
      return one ? { ok: true, helpers: [one.helper], items: one.items, cut: one.cut } : { ok: false, error: 'not_found' }
    },
    helpersRunning(sessionId) {
      const s = deps.exactSession?.(sessionId) ?? deps.hub.lookup(sessionId)
      if (!deps.helpers || !s || s.session_id !== sessionId || s.origin_agent || (s.machine && deps.localMachine && s.machine !== deps.localMachine)) return 0
      const path = locate(s)
      try { return path ? deps.helpers.running({ session_id: s.session_id, source: s.source, transcript_path: path }) : 0 } catch { return 0 }
    },
    currentStep(sessionId) {
      const s = deps.hub.lookup(sessionId)
      if (!s || s.session_id !== sessionId) return null
      return currentStepOf(s, { localMachine: deps.localMachine, steps: deps.steps })
    },
  }
  return {...actions,say(id,text,pictures){
    const noted=(result:CliPhoneSayResult)=>{if(result.ok)deps.recordReference?.(id,text);return result}
    const result=actions.say(id,text,pictures)
    return result instanceof Promise?result.then(noted):noted(result)
  }}
}

/**
 * 这条会话此刻在做的那一步(从这件事最近的步读)。手机列表与 CC 的 terminal_sessions(2026-10-24)共用这一份判法。
 * 没跟到这里的那边的会话 / 没报记录路径 / 读不到 / 主人刚说完还没动手 ⇒ null。
 */
export function currentStepOf(s: CliSessionInfo, opts: { localMachine?: string | undefined; steps: Pick<TerminalSteps, 'view'> & Partial<Pick<TerminalSteps, 'storedPage'>> }): TerminalStepPayload | null {
  // 另一台电脑上的:看跟到这里存着的那份
  const away = !!s.origin_agent || !!(s.machine && opts.localMachine && s.machine !== opts.localMachine)
  if (!away && !s.transcript_path) return null
  try {
    const items = away ? (opts.steps.storedPage?.(s.session_id, NOW_STEPS)?.items ?? []).filter(i => !i.notice).map(({ id: _id, ...i }) => i) : opts.steps.view(s, NOW_STEPS)
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i]!
      if (it.kind === 'you') return null   // 主人刚说完、还没动手
      if (it.kind === 'step') { const { detail: _d, full: _full, ...rest } = it; return rest }
    }
    return null
  } catch { return null }

}
