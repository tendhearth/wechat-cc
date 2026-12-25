import { captureReplyAttribution, withReplyAttribution } from '../../lib/reply-attribution'
import { composeCcInk } from '../../lib/cc-ink-compose'
import { isNetworkUnprotectedError, NETWORK_UNPROTECTED_REASON } from '../../lib/network-gate'
/**
 * wire-visit.ts — 「串门」的 daemon 接线。规则与 prompt 在 domain/visit.ts。
 *
 * 串门只去邻居家(domain/neighbors.ts):我说一句 → 邻居回一句 → … → 到 max 收尾,一次 await 链跑完。
 * 邻居的话由本地模型按它的 persona 生成,原路喂回同一个状态机(sayMine / onPeerTurn / finish)。
 * 去别人家的 CC 串门那一半(信道、信封、来访)随笔友一起删了(2026-12-25)。
 *
 * 人类做客不走这里(人跟伙伴本人聊,伙伴就在对话里)—— 那是陪伴里的来访观察者。
 *
 * 所有失败只记日志:一次没聊成不该在任何地方冒错给主人。
 */
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import {
  VISIT_MAX_ROUNDS, nextRound,
  buildVisitReplyPrompt, buildVisitNarrationPrompt, buildPostcardPrompt, sceneFromTranscript,
  type VisitPersonaArgs, type VisitTurn, type VisitHeader,
} from '../../domain/visit'
import type { ActiveVisit } from '../../domain/companion-presence'
import { loadCompanionConfig } from '../../lib/companion-config'
import { makeMemoryFS } from '../../adapters/store/memory-fs'
import { NEIGHBORS, pickNeighbor, neighborById, neighborPersona, type Neighbor } from '../../domain/neighbors'

const OVERVIEW_MAX = 1500

/** 一趟串门登记多久后算夭折 —— 熊不能永远不在家,那也是撒谎。 */
export const VISIT_STALE_MS = 6 * 60 * 60_000

export interface VisitDeps {
  stateDir: string
  /**
   * 主人的总览,已经是对外的那一份(架构终态 G8:记忆功能从主库的缓存给,过期因收回就不给、去掉「你写的」);没有 ⇒ ''。
   * 串门不再读 _overview.md 文件。
   */
  ownerOverviewForOthers(ownerChatId: string): string
  /** 生成伙伴的话。strongEval 优先(串门是要有性格的,不是分类任务)。 */
  evalText(prompt: string): Promise<string>
  myName: string
  disclosurePolicy: string
  /** 告诉主人一句(经 CC 开口那道门:kind 决定别烦我 / 免打扰拦不拦,见 domain/speech/kinds 的 social_story);没有主人 chat 时是 no-op。 */
  notifyOwner(text: string, kind: 'social_story'): void
  /**
   * busy 登记处(Bootstrap['holdBusy'])。串门**脱离用户会话**跑模型,不登记的话空闲自动重启会在半句话
   * 中间把 daemon 掐了。没接 = 不登记(测试/老调用方),不是错误。见 bootstrap/delegate.ts 的 'a2a-delegate'。
   */
  holdBusy?: (label: string) => () => void
  /** 见闻进日志(journal kind='visit')。可选:没接就只发微信。返回行 id 以便补明信片。 */
  recordVisit?(args: { text: string; peerLabel: string }): string | null
  /**
   * 明信片(可选)。draw = 模型出 SVG → 调用方 safeSvg;send = 栅格化后发给主人
   * (macOS 才有栅格化,别的平台 send 可以是 no-op —— 桌面端照样能看内联 SVG)。
   */
  postcard?: {
    sanitize(svg: string): string | null
    attach(rowId: string, svg: string): void
    send(svg: string, story?: string, ref?: string): Promise<void>
  }
  log(tag: string, line: string): void
  /** 时钟(测试注入)。缺省 Date.now。 */
  now?: () => number
}

export interface Visit {
  /** 出门。`target` 缺省 / 'neighbor' / '邻居' = 我自己挑一家(轮着去);其它 = 邻居的 id 或名字。 */
  startVisit(target?: string): Promise<{ ok: true; id: string; channel: string } | { ok: false; reason: string }>
  /**
   * 进行中的串门(spec 2026-09-03-companion-presence §2.2)。桌宠靠它显示「去 X 家串门了」。
   * 超过 VISIT_STALE_MS 视为夭折返回 null。
   */
  activeVisit(): ActiveVisit | null
}

import { readNeighborMemory, writeNeighborMemory } from '../../daemon/companion/neighbor-memory'
export { readNeighborMemory, writeNeighborMemory }

const DAY_MS = 86_400_000

/** 模型偶尔还是会带引号/前缀;剥掉,别让主人看到「小满:『……』」。 */
export function cleanSpeech(raw: string): string {
  let t = raw.trim()
  t = t.replace(/^[「『"“]+/, '').replace(/[」』"”]+$/, '')
  t = t.replace(/^[^:：\n]{1,8}[:：]\s*/, (m) => (/^(你|我|它|对方|回复|回答|说|Reply|Answer)/i.test(m) ? '' : m))
  return t.trim()
}

export function makeVisit(deps: VisitDeps): Visit {
  /** 登记一段后台活。登记失败、放开失败都只当没登记 —— busy 记账绝不能把
   *  异常冒进它包着的流程里(和 delegate.ts 同一个姿势)。 */
  const holdBusy = (label: string): (() => void) => {
    let release: (() => void) | undefined
    try { release = deps.holdBusy?.(label) } catch { release = undefined }
    return () => { try { release?.() } catch { /* 放开失败:下一次重启窗口再说 */ } }
  }
  const persona = (): VisitPersonaArgs => {
    let personaMd: string | null = null
    let overview: string | null = null
    try {
      const owner = loadCompanionConfig(deps.stateDir).default_chat_id
      if (owner && !owner.includes('..') && !owner.includes('/') && !owner.includes('\\')) {
        const fs = makeMemoryFS({ rootDir: join(deps.stateDir, 'memory', owner), fences: null })
        personaMd = fs.read('persona.md') ?? null
        // 对外:主库缓存里的总览,已经去掉主人原话那一节(记忆编辑第 3 步、架构终态 G8)
        overview = deps.ownerOverviewForOthers(owner).slice(0, OVERVIEW_MAX) || null
      }
    } catch { /* 读不到就当白纸 —— 串门不该因为记忆目录出问题而失败 */ }
    return { myName: deps.myName, persona: personaMd, ownerOverview: overview, disclosurePolicy: deps.disclosurePolicy }
  }

  // ── 进行中登记(内存,给桌宠看)──
  const now = deps.now ?? Date.now
  let current: ActiveVisit | null = null
  const register = (s: Session): void => { current = { id: s.id, peerLabel: s.peerLabel, sinceMs: now() } }
  const clear = (id: string): void => { if (current?.id === id) current = null }
  const activeVisit = (): ActiveVisit | null => {
    if (current && now() - current.sinceMs > VISIT_STALE_MS) current = null
    return current
  }

  // ── 状态机 ──────────────────────────────────────────────────────────

  /** 一次串门:谁、聊到哪、对方怎么接话。 */
  interface Session {
    id: string
    max: number
    peerLabel: string
    /** 我视角的对话(我 = 'me')。 */
    transcript(): VisitTurn[]
    /** 记一句。 */
    record(turn: VisitTurn): void
    /** 我说完第 round 句了,轮到对方:它的回话回到 onPeerTurn。 */
    deliver(s: Session, round: VisitHeader): Promise<void>
    /** 我的 persona 附加段(「上次去X家时」)。 */
    myPersonaExtra: string | null
    scene(): string
    /** 讲给主人之前(第一次先说明邻居是什么)。只在真的要讲时才调 —— 中途夭折不说。 */
    beforeTell?(): void
    /** 收尾之后(写记忆)。 */
    afterFinish?(transcript: VisitTurn[]): void
  }

  class VisitAbort extends Error { constructor(public readonly reason: string) { super(reason) } }

  const myPersona = (s: Session): VisitPersonaArgs => {
    const me = persona()
    if (s.myPersonaExtra) me.persona = `${me.persona ?? ''}\n\n${s.myPersonaExtra}`.trim()
    return me
  }

  /** 我说第 round 句:生成 → 记下 → 交给对方。空话 → 中止这趟。 */
  const sayMine = async (s: Session, round: number): Promise<void> => {
    const header = { id: s.id, round, max: s.max }
    const speech = cleanSpeech(await deps.evalText(buildVisitReplyPrompt({
      ...myPersona(s), transcript: s.transcript(), round, max: s.max, opening: round === 1,
    })))
    if (!speech) throw new VisitAbort(round === 1 ? 'empty_opening' : `empty_round_${round}`)
    // 先记再送:邻居在 deliver 里同步把后半场跑完,它得看见我这一句。
    s.record({ who: 'me', round, text: speech })
    await s.deliver(s, header)
    deps.log('VISIT', `visit=${s.id} 说了第 ${round}/${s.max} 句`)
    // 我说的是最后一句 → 收尾。
    if (round >= s.max) await finish(s)
  }

  /** 对方说了第 p.round 句:记下;到头了收尾,否则轮到我。 */
  const onPeerTurn = async (s: Session, p: VisitHeader, text: string): Promise<void> => {
    s.record({ who: 'peer', round: p.round, text })
    const next = nextRound(p)
    if (!next) { await finish(s); return }
    await sayMine(s, next.round)
  }

  /**
   * 收尾:讲给主人 + 进日志 + 明信片。
   * 明信片在最后,每一步失败都只记日志:话已经发出去了。
   */
  const finish = async (s: Session): Promise<void> => {
    const transcript = s.transcript()
    if (transcript.length === 0) { clear(s.id); return }
    const me = myPersona(s)
    const evaluated = await captureReplyAttribution(() => deps.evalText(buildVisitNarrationPrompt({ ...me, transcript, peerLabel: s.peerLabel })))
    const text = cleanSpeech(evaluated.result)
    if (!text) throw new VisitAbort('narration_empty')
    s.beforeTell?.()
    const title = `去${s.peerLabel}家串门`
    let rowId: string | null = null
    try { rowId = deps.recordVisit?.({ text, peerLabel: title }) ?? null }
    catch (err) { deps.log('VISIT', `见闻入库失败(话已发出): ${err instanceof Error ? err.message : String(err)}`) }
    deps.log('VISIT', `visit=${s.id} 讲给主人了 turns=${transcript.length}`)
    try { s.afterFinish?.(transcript) } catch (err) { deps.log('VISIT', `afterFinish failed: ${err instanceof Error ? err.message : String(err)}`) }
    clear(s.id)
    let submitted = false
    if (deps.postcard) {
      try {
        const raw = await deps.evalText(buildPostcardPrompt({ myName: me.myName, peerLabel: s.peerLabel, scene: s.scene() }))
        const composed = composeCcInk(raw, 'postcard')
        const svg = composed ? deps.postcard.sanitize(composed) : null
        if (!svg) deps.log('VISIT', `postcard rejected by safeSvg visit=${s.id}`)
        else {
          if (rowId) deps.postcard.attach(rowId, svg)
          await withReplyAttribution(evaluated.attribution ?? { speaker: 'cc' }, () => deps.postcard!.send(svg, text, `visit:${s.id}`))
          submitted = true
          deps.log('VISIT', `visit=${s.id} 见闻与明信片已提交`)
        }
      } catch (err) { deps.log('VISIT', `明信片失败(见闻已发出): ${err instanceof Error ? err.message : String(err)}`) }
    }
    if (!submitted) withReplyAttribution(evaluated.attribution ?? { speaker: 'cc' }, () => deps.notifyOwner(text, 'social_story'))
  }

  // ── 邻居:本地生成对方的话,原路喂回 ─────────────────────────

  const neighborReplies = (them: VisitPersonaArgs): Session['deliver'] => async (s, header) => {
    // 我说的是最后一句 → 邻居不用回
    if (header.round >= header.max) return
    // 邻居视角里「me」是它自己 —— 翻转 who。
    const view = s.transcript().map(t => ({ ...t, who: t.who === 'me' ? 'peer' as const : 'me' as const }))
    const round = header.round + 1
    const reply = cleanSpeech(await deps.evalText(buildVisitReplyPrompt({ ...them, transcript: view, round, max: header.max, opening: false })))
    if (!reply) throw new VisitAbort(`empty_round_${round}`)
    await onPeerTurn(s, { id: header.id, round, max: header.max }, reply)
  }

  const neighborSession = (nb: Neighbor): Session => {
    const mem = readNeighborMemory(deps.stateDir)
    const them = neighborPersona(nb, mem.notes[nb.id]?.note ?? null)
    const transcript: VisitTurn[] = []
    const label = `邻居「${nb.name}」`
    const s: Session = {
      id: randomUUID(), max: VISIT_MAX_ROUNDS, peerLabel: label,
      transcript: () => transcript,
      record: (t) => { transcript.push(t) },
      deliver: neighborReplies(them),
      myPersonaExtra: mem.notes[nb.id] ? `【上次去${nb.name}家时】\n${mem.notes[nb.id]!.note}` : null,
      scene: () => sceneFromTranscript(transcript, nb.world),
      // 第一次去邻居家,先跟主人说清楚邻居是什么 —— 规则是明的,才不是骗。
      beforeTell: () => {
        if (mem.introduced) return
        deps.notifyOwner(`附近有几户「邻居」—— 是 tendhearth 放在这儿的公共伙伴,让我也有地方串门。`, 'social_story')
      },
      afterFinish: (tr) => {
        const tail = tr.slice(-2).map(t => `${t.who === 'me' ? deps.myName : nb.name}:${t.text}`).join(' / ')
        writeNeighborMemory(deps.stateDir, { lastId: nb.id, introduced: true, notes: { ...mem.notes, [nb.id]: { at: new Date().toISOString(), note: tail, visits: (mem.notes[nb.id]?.visits ?? 0) + 1 } } })
      },
    }
    return s
  }

  type StartResult = { ok: true; id: string; channel: string } | { ok: false; reason: string }

  const visitNeighbor = async (nb: Neighbor): Promise<StartResult> => {
    const s = neighborSession(nb)
    register(s)
    try { await sayMine(s, 1) }
    catch (err) {
      clear(s.id)
      if (err instanceof VisitAbort) return { ok: false, reason: err.reason }
      // 评审 #193 P2-3:开场那句被网络守护拒了 —— 一个字没说,也没出门;调用方据此不记这趟。
      if (isNetworkUnprotectedError(err)) return { ok: false, reason: NETWORK_UNPROTECTED_REASON }
      return { ok: false, reason: `eval_failed: ${err instanceof Error ? err.message : String(err)}` }
    }
    deps.log('VISIT', `visit=${s.id} 去了${s.peerLabel}家 turns=${s.transcript().length}`)
    return { ok: true, id: s.id, channel: `neighbor:${nb.id}` }
  }

  const startVisitInner = async (target?: string): Promise<StartResult> => {
    if (!target || target === 'neighbor' || target === '邻居') {
      const mem = readNeighborMemory(deps.stateDir)
      return visitNeighbor(pickNeighbor(Math.floor(Date.now() / DAY_MS), mem.lastId))
    }
    const nb = neighborById(target) ?? NEIGHBORS.find(n => n.name === target)
    return nb ? visitNeighbor(nb) : { ok: false, reason: 'unknown_neighbor' }
  }

  return {
    async startVisit(target) {
      const release = holdBusy('visit')
      try { return await startVisitInner(target) } finally { release() }
    },

    activeVisit,
  }
}
