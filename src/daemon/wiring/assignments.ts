/**
 * 「谁来做」(设计稿 docs/superpowers/specs/2026-12-28-who-does-what-design.md):每件活此刻真由谁做、为什么、能换成谁。
 * 挑法全用干活那边的同一份(pickJobExecutor / delegatePeers / registry.cheapEvalPlan / 默认 provider),这里不另写规则。
 */
import { providerCallTarget } from '../../app/provider-registry'
import { pickJobExecutor } from '../../features/companion'
import { canFollowCliDefault, disabledProviders, loadAgentConfig, modelForProvider, type AgentConfig } from '../../lib/agent-config'
import { isKnownProviderId, JOB_PROVIDER_IDS } from '../../lib/provider-ids'
import type { ProviderId } from '../../domain/conversation'
import type { AssignmentBase, AssignmentRow, AssignmentsPort, AssignmentWho } from '../../ports/assignments'
import type { OwnerChatModelPort } from '../../ports/owner-chat-model'
import type { Bootstrap } from '../bootstrap'
import { writeConfigKey } from '../config-surface'
import { ownerModeProvider } from './owner-session-key'

const CONFIG_KEYS = { tasks: 'task_provider', scheduled: 'job_provider', opinion: 'delegate_peer', background: 'cheap_eval_provider' } as const

export function makeAssignments(d: {
  stateDir: string
  chat: OwnerChatModelPort
  /** 工作台自己说谁能做任务、没点名时交给谁(service/entry.ts):它另有一份名单,boot.registry 说了不算。 */
  tasks: () => { available: string[]; defaultProviderId: string | null }
  boot: Pick<Bootstrap, 'coordinator' | 'registry' | 'currentModelFor' | 'defaultProviderId' | 'delegatePeers' | 'pickDelegatePeers' | 'delegateChoices'>
}): AssignmentsPort {
  const { stateDir, chat, boot } = d
  const { registry } = boot

  const name = (id: string) => registry.namesOf(id).settings
  const modelIn = (cfg: AgentConfig) => (id: string) => modelForProvider(cfg, id)
    ?? (isKnownProviderId(id) ? boot.currentModelFor?.(id) : undefined) ?? (id === 'codex' ? process.env.CODEX_MODEL : undefined) ?? null

  function base(): AssignmentBase {
    const cfg = loadAgentConfig(stateDir), model = modelIn(cfg), off = disabledProviders(cfg)
    const who = (id: string): AssignmentWho => ({ id, name: name(id), model: model(id) })
    const on = registry.list().filter(id => !off.has(id)), now = boot.defaultProviderId
    return {
      now: who(now), ...(cfg.provider !== now && registry.has(cfg.provider) ? { next: who(cfg.provider) } : {}), options: on.map(who),
      models: on.filter(isKnownProviderId).map(id => ({ ...who(id), own: modelForProvider(cfg, id) ?? null, canClear: canFollowCliDefault(id) })),
    }
  }

  function view(): AssignmentRow[] {
    const cfg = loadAgentConfig(stateDir), off = disabledProviders(cfg), fallback = boot.defaultProviderId
    const model = modelIn(cfg)
    const evalModel = (id: string) => providerCallTarget(registry.get(id)?.provider, id, 'cheapEval').model ?? null
    const who = (id: string, of = model): AssignmentWho => ({ id, name: name(id), model: of(id) })
    const maybe = (id: string | null | undefined, of = model) => id ? who(id, of) : null
    const gone = (id: string) => ({ missing: { id, name: name(id), reason: off.has(id) ? 'off' as const : registry.has(id) ? 'unavailable' as const : 'missing' as const } })
    /** 选了谁、自动会先想到谁、实际是谁 ⇒ 这一行怎么解释。 */
    const explain = (now: string | null, chosen: string | undefined, first: string | undefined, plain: 'default' | 'first') =>
      !now ? { why: 'none' as const, ...(chosen ?? first ? gone((chosen ?? first)!) : {}) }
      : now === chosen ? { why: 'chosen' as const }
      : chosen ? { why: 'instead' as const, ...gone(chosen) }
      : first && now !== first ? { why: 'instead' as const, ...gone(first) }
      : { why: plain }

    const ownerChat = chat.ownerChatId(), mode = ownerChat ? boot.coordinator.getMode(ownerChat) : { kind: 'solo' as const, provider: fallback }
    const answering = ownerModeProvider(mode, fallback), pin = mode.kind === 'solo' ? mode.model ?? null : null
    const chatOn = registry.has(answering) ? answering : fallback
    // 聊天没有另存「自动」:就是默认的那家。单独选的模型另报(ownModel),不算换了一家。
    const chatAuto = mode.kind === 'solo' && answering === fallback
    const chatRow: AssignmentRow = {
      id: 'chat', auto: chatAuto, now: { ...who(chatOn), ...(pin && chatOn === answering ? { model: pin } : {}) }, ownModel: chatOn === answering ? pin : null,
      ...(mode.kind !== 'solo' ? { why: 'multi' as const } : explain(chatOn, chatAuto ? undefined : answering, undefined, 'default')),
      automatic: who(fallback), options: registry.list().map(id => who(id)),
    }

    const { available: works, defaultProviderId: task } = d.tasks()
    const tasks: AssignmentRow = { id: 'tasks', auto: !cfg.taskProvider, now: task ? who(task) : null, ...explain(task, cfg.taskProvider, fallback, 'default'), automatic: maybe(works.find(id => id === fallback)), options: works.map(id => who(id)) }

    const job = pickJobExecutor(id => registry.has(id), cfg.jobProvider)
    const scheduled: AssignmentRow = { id: 'scheduled', auto: !cfg.jobProvider, now: job ? who(job) : null, ...explain(job, cfg.jobProvider, JOB_PROVIDER_IDS[0], 'first'), automatic: maybe(pickJobExecutor(id => registry.has(id))), options: JOB_PROVIDER_IDS.filter(id => registry.has(id)).map(id => who(id)) }

    const asked = (boot.delegateChoices ?? []).filter(id => id !== chatOn), chosenPeer = cfg.delegatePeer
    // 一家都用不了时开机仍配着声明的那家(叫它会回「用不了」),这里要照实说没人可问
    const real = (id: ProviderId | undefined) => id && asked.includes(id) ? id : null
    const peer = real(boot.delegatePeers[chatOn]), wanted = boot.pickDelegatePeers ? real(boot.pickDelegatePeers(chosenPeer)[chatOn]) : peer
    const answers = chosenPeer === chatOn && { missing: { id: chatOn, name: name(chatOn), reason: 'answering' as const } }
    const opinion: AssignmentRow = {
      id: 'opinion', auto: !chosenPeer, now: peer ? who(peer) : null,
      ...(peer !== wanted ? { why: peer ? 'first' as const : 'none' as const, next: wanted ? who(wanted) : null } : { ...explain(peer, chosenPeer, undefined, 'first'), ...answers }),
      automatic: maybe(real(boot.pickDelegatePeers?.()[chatOn])), options: asked.map(id => who(id)),
    }

    const plan = registry.cheapEvalPlan?.() ?? { order: [], private: [] }, pinned = cfg.cheapEvalProvider
    const evaluator = plan.order.find(id => id === pinned) ?? plan.order[0] ?? null, quiet = plan.private[0]
    const background: AssignmentRow = {
      id: 'background', auto: !pinned, now: evaluator ? who(evaluator, evalModel) : null, ...explain(evaluator, pinned, undefined, 'first'),
      ...(quiet && quiet !== evaluator ? { private: who(quiet, evalModel) } : {}),
      automatic: maybe(plan.order[0], evalModel), options: plan.order.map(id => who(id, evalModel)),
    }
    return [chatRow, tasks, scheduled, opinion, background]
  }

  return {
    view, base,
    async setDefault(provider) {
      if (!base().options.some(o => o.id === provider)) return 'unknown_provider'
      return (await writeConfigKey(stateDir, 'provider', provider)).ok ? null : 'write_failed'
    },
    async set(job, provider, model) {
      if (provider !== null && !view().find(r => r.id === job)!.options.some(o => o.id === provider)) return 'unknown_provider'
      if (job === 'chat') {
        const chatId = chat.ownerChatId()
        if (!chatId) return 'no_owner_chat'
        chat.set(chatId, (provider ?? boot.defaultProviderId) as ProviderId, provider ? model : null)
        return null
      }
      return (await writeConfigKey(stateDir, CONFIG_KEYS[job], provider ?? 'auto')).ok ? null : 'write_failed'
    },
  }
}
