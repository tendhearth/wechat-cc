import { queuePostcardProposal } from './postcard-proposal'
import { makeTellOwner } from './social-tell'
import { overviewForOthersFromTable } from '../../adapters/store/memory-overview'
import { makeVisit, type Visit } from './wire-visit'
import { makeJournal } from '../../adapters/store/journal-store'
import { safeSvg } from '../../lib/svg-sanitize'
import { rasterizeSvgDarwin } from '../stickers'
import { join } from 'node:path'
import type { ProviderRegistry } from '../../app/provider-registry'
import type { ProviderId } from '../../domain/conversation'
import type { AgentConfig } from '../../lib/agent-config'
import type { Db } from '../../lib/db'
import type { SendAssistantText } from '../../daemon/bootstrap/fallback-reply'

/** 日志口(和 BootstrapDeps['log'] 同形;不引 bootstrap/types —— 它反过来要引这里的类型,会成环)。 */
export type SocialLog = (tag: string, line: string, fields?: Record<string, unknown>) => void

export interface SocialDeps {
  log: SocialLog
  stateDir: string
  /** 发文件给某个 chat(明信片 PNG)。缺失 ⇒ 明信片只进背包不发微信。 */
  sendFile?: (chatId: string, path: string) => Promise<unknown>
  db: Db
  configuredAgent: AgentConfig
  registry: ProviderRegistry
  defaultProviderId: ProviderId
  resolveOperatorChatId: () => string | null
  sendAssistantText: SendAssistantText | undefined
  /** CC 开口那道门(懒取,见 BootstrapDeps.speech)。 */
  speech?: () => import('../../daemon/speech/policy').SpeechPolicy | null
  /**
   * busy 登记处(`Bootstrap['holdBusy']`,bootstrap/index.ts 的 busyRegistry)。
   * 串门是**脱离用户会话**跑模型的后台活 —— 不登记的话空闲自动重启会在半程把 daemon 掐了。
   */
  holdBusy?: (label: string) => () => void
}

/** 接上了的社交:去邻居家串门 —— 路由、命令、伙伴的串门动作、桌宠用的就是这一份。 */
export type SocialService = Visit

export interface SocialWiring {
  social?: SocialService
}

export function wireSocial(deps: SocialDeps): SocialWiring {
  const { registry, configuredAgent, resolveOperatorChatId, sendAssistantText } = deps

  // Gated on BOTH social_enabled and social_disclosure_policy — absent either, the feature stays fully inert.
  if (!configuredAgent.social_enabled || !configuredAgent.social_disclosure_policy) return {}
  const cheapEval = registry.getCheapEval()
  if (!cheapEval) {
    // No registered provider implements cheapEval is exotic in practice (claude always registers one), but the
    // seam must degrade gracefully like every other optional wiring here.
    deps.log('BOOT', 'social: no cheapEval available from any registered provider — social_enabled is on but wiring is skipped (inert)')
    return {}
  }
  // 告诉主人一句社交上的事:先问 CC 开口那道门再经 sendAssistantText 发(./social-tell.ts,第三批 3a)
  const tellOwner = makeTellOwner({ resolveOperatorChatId, sendAssistantText, ...(deps.speech ? { speech: deps.speech } : {}), log: deps.log })
  return {
    social: makeVisit({
      stateDir: deps.stateDir,
      ownerOverviewForOthers: (owner) => overviewForOthersFromTable(deps.db, owner),
      // 出门时持 busy token(空闲重启不能掐在半句话中间)。
      holdBusy: deps.holdBusy,
      // 串门要有性格,不是分类任务:strongEval 优先,没有再退到 cheapEval。
      // (typeof 守卫:好几处测试夹具的 registry 只有 cheapEval 那两个方法。)
      evalText: (typeof registry.getStrongEval === 'function' ? registry.getStrongEval(deps.defaultProviderId) : null) ?? cheapEval,
      myName: configuredAgent.bot_name?.trim() || '我',
      disclosurePolicy: configuredAgent.social_disclosure_policy,
      notifyOwner: (text, kind) => { void tellOwner(kind, text) },
      // 见闻进背包。Journal 无内存态,这里另起一个实例读同一张表没问题。
      recordVisit: ({ text, peerLabel }) => {
        const op = resolveOperatorChatId()
        return op ? makeJournal(deps.db).recordVisit({ chatId: op, text, peerLabel }) : null
      },
      // 明信片:模型出 SVG → safeSvg → 存背包(桌面内联渲染)→ 栅格化发微信。
      // 栅格化只有 macOS(qlmanage);别的平台桌面端照样看得到,微信收不到图。
      postcard: {
        sanitize: (svg) => safeSvg(svg),
        attach: (rowId, svg) => makeJournal(deps.db).attachImage(rowId, svg),
        send: async (svg, story = '', ref) => {
          const op = resolveOperatorChatId(), speech = deps.speech?.()
          if (!op || !speech) return
          queuePostcardProposal({ speech, recipient: op, story, ref,
            raster: () => rasterizeSvgDarwin(svg, join(deps.stateDir, 'companion', 'postcards')),
            sendFile: deps.sendFile, log: deps.log,
          })
        },
      },
      log: deps.log,
    }),
  }
}
