/**
 * 「谁来做」(设计稿 docs/superpowers/specs/2026-12-28-who-does-what-design.md):每件活此刻真由谁做、为什么、能换成谁。
 * 挑法全用干活那边的同一份(pickJobExecutor / delegatePeers / registry.cheapEvalPlan / 默认 provider),这里不另写规则。
 */
import { providerCallTarget } from '../../app/provider-registry'
import { isWorkbenchExecutorCapabilities } from '../../domain/workbench/executor-capabilities'
import { pickJobExecutor } from '../../features/companion'
import { disabledProviders, loadAgentConfig, modelForProvider } from '../../lib/agent-config'
import { isKnownProviderId, JOB_PROVIDER_IDS } from '../../lib/provider-ids'
import type { ProviderId } from '../../domain/conversation'
import type { AssignmentRow, AssignmentsPort, AssignmentWho } from '../../ports/assignments'
import type { OwnerChatModelPort } from '../../ports/owner-chat-model'
import type { Bootstrap } from '../bootstrap'
import { writeConfigKey } from '../config-surface'
import { ownerModeProvider } from './owner-session-key'

const CONFIG_KEYS = { tasks: 'task_provider', scheduled: 'job_provider', opinion: 'delegate_peer', background: 'cheap_eval_provider' } as const

export function makeAssignments(d: {
  stateDir: string
  chat: OwnerChatModelPort
  boot: Pick<Bootstrap, 'coordinator' | 'registry' | 'currentModelFor' | 'defaultProviderId' | 'delegatePeers' | 'pickDelegatePeers' | 'delegateChoices'>
}): AssignmentsPort {
  const { stateDir, chat, boot } = d
  const { registry } = boot

  function view(): AssignmentRow[] {
    const cfg = loadAgentConfig(stateDir), off = disabledProviders(cfg), fallback = boot.defaultProviderId
    const name = (id: string) => registry.namesOf(id).settings
    const model = (id: string) => modelForProvider(cfg, id)
      ?? (isKnownProviderId(id) ? boot.currentModelFor?.(id) : undefined) ?? (id === 'codex' ? process.env.CODEX_MODEL : undefined) ?? null
    const evalModel = (id: string) => providerCallTarget(registry.get(id)?.provider, id, 'cheapEval').model ?? null
    const who = (id: string, of = model): AssignmentWho => ({ id, name: name(id), model: of(id) })
    const maybe = (id: string | null | undefined, of = model) => id ? who(id, of) : null
    const gone = (id: string) => ({ missing: { id, name: name(id), reason: off.has(id) ? 'off' as const : 'missing' as const } })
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
    const chatAuto = mode.kind === 'solo' && answering === fallback && pin === null
    const chatRow: AssignmentRow = {
      id: 'chat', auto: chatAuto, now: { ...who(chatOn), ...(pin && chatOn === answering ? { model: pin } : {}) },
      ...(mode.kind !== 'solo' ? { why: 'multi' as const } : explain(chatOn, chatAuto ? undefined : answering, undefined, 'default')),
      automatic: who(fallback), options: registry.list().map(id => who(id)),
    }

    const works = registry.list().filter(id => isWorkbenchExecutorCapabilities(registry.get(id)?.opts.workbench))
    const task = [cfg.taskProvider, fallback].find(id => id && works.includes(id)) ?? null
    const tasks: AssignmentRow = { id: 'tasks', auto: !cfg.taskProvider, now: task ? who(task) : null, ...explain(task, cfg.taskProvider, fallback, 'default'), automatic: maybe(works.find(id => id === fallback)), options: works.map(id => who(id)) }

    const job = pickJobExecutor(id => registry.has(id), cfg.jobProvider)
    const scheduled: AssignmentRow = { id: 'scheduled', auto: !cfg.jobProvider, now: job ? who(job) : null, ...explain(job, cfg.jobProvider, JOB_PROVIDER_IDS[0], 'first'), automatic: maybe(pickJobExecutor(id => registry.has(id))), options: JOB_PROVIDER_IDS.filter(id => registry.has(id)).map(id => who(id)) }

    const peer = boot.delegatePeers[chatOn] ?? null, wanted = boot.pickDelegatePeers ? boot.pickDelegatePeers(cfg.delegatePeer)[chatOn] ?? null : peer
    const asked = (boot.delegateChoices ?? []).filter(id => id !== chatOn)
    // 选的那家正好就是在聊天的这家 ⇒ 不是「用不了」,是不问自己:按自动说
    const chosenPeer = cfg.delegatePeer === chatOn ? undefined : cfg.delegatePeer
    const opinion: AssignmentRow = {
      id: 'opinion', auto: !chosenPeer, now: peer ? who(peer) : null,
      ...(peer !== wanted ? { why: peer ? 'first' as const : 'none' as const, next: wanted ? who(wanted) : null } : explain(peer, chosenPeer, undefined, 'first')),
      automatic: maybe(boot.pickDelegatePeers?.()[chatOn]), options: asked.map(id => who(id)),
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
    view,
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
