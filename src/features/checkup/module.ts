import type { DaemonModule } from '../../daemon/modules/container'
import type { Foundation } from '../../daemon/foundation'
import type { Bootstrap } from '../../daemon/bootstrap'
import { ownerChatIdOf } from '../../daemon/owner-chat'
import { ownerModeProvider, resolveOwnerSessionKey } from '../../daemon/wiring/owner-session-key'
import { providerCallTarget } from '../../app/provider-registry'
import { loadCompanionConfig } from '../../lib/companion-config'
import { makeMtimeCachedConfigReader } from '../../lib/agent-config'
import { APP_VERSION } from '../../lib/app-version'
import { makeCheckupStore, checkupAddress } from '../../adapters/store/checkup-store'
import type { WorkbenchService } from '../workbench'
import type { MemoryFeature } from '../memory'
import { DEFAULT_CHECKUP_WINDOW } from '../../domain/butler-checkup'
import { checkupLimits } from '../../domain/checkup-budget'
import { checkupFeature, makeCheckupTurn, type CheckupService } from './index'

export function checkupModule(f:Foundation):DaemonModule<CheckupService> {
  return checkupFeature({needs:['bootstrap','memory','workbench'],deps(ctx){
    const boot=ctx.get<Bootstrap>('bootstrap'),config=makeMtimeCachedConfigReader(f.stateDir)
    const ownerChat = () => loadCompanionConfig(f.stateDir).default_chat_id ?? ownerChatIdOf(f.stateDir)
    return {
      holdBusy:boot.holdBusy,
      limits:full=>checkupLimits(full,config().checkup),
      budgetMode:target=>boot.registry.get(target.provider)?.provider.isolatedEvaluationBudgetMode?.()??'request',
      store:makeCheckupStore(f.stateDir),version:APP_VERSION,
      persona:()=>ctx.get<MemoryFeature>('memory').promptReads.personaFor(ownerChatIdOf(f.stateDir)??'checkup').content??'',
      executors:()=>ctx.get<WorkbenchService>('workbench').availableExecutors(),
      reportedModel(o, provider) {
        if (o.providerId || o.model) return undefined
        const owner = ownerChat()
        const key = owner ? resolveOwnerSessionKey(owner, {
          resolveProject: boot.resolve, getMode: id => boot.coordinator.getMode(id), defaultProviderId: boot.defaultProviderId,
        }) : null
        return key && owner && key.providerId === provider ? boot.sessionManager.reportedModel({ ...key, chatId: owner }) ?? undefined : undefined
      },
      resolveTarget(o={}) {
        const owner = ownerChat()
        const mode = owner ? boot.coordinator.getMode(owner) : null
        const provider = o.providerId ?? (mode ? ownerModeProvider(mode, boot.defaultProviderId) : boot.defaultProviderId)
        const model=o.model ?? (!o.providerId && mode?.kind==='solo'?mode.model:undefined) ?? boot.currentModelFor?.(provider)
        const entry=boot.registry.get(provider)
        const target=providerCallTarget(entry?.provider,provider,'session',model?{model}:{})
        const actualModel=o.model??target.model??model??'default',address=checkupAddress(target.baseUrl??'default')
        const configured=config().modelContextWindows?.filter(w=>w.provider===provider&&w.model===actualModel&&checkupAddress(w.address)===address)??[]
        const observed=entry?.provider.contextWindowTokens?.(actualModel)
        const capacity=Number.isSafeInteger(observed)&&observed!>=1024&&observed!<=10_000_000?observed:configured.length===1?configured[0]!.windowTokens:undefined
        return {provider,model:actualModel,address,windowTokens:capacity??DEFAULT_CHECKUP_WINDOW,windowKnown:capacity!==undefined}
      },
      async prepareTarget(o={}){
        const t=this.resolveTarget(o)
        if(!t.windowKnown)await boot.registry.get(t.provider)?.provider.prepareContextWindow?.(t.model)
      },
      run:(f.makeCheckupTurn??makeCheckupTurn)(id=>boot.registry.get(id)?.provider??null),
    }
  }})
}
