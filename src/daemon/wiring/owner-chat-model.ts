/**
 * 主人那条对话的服务 / 模型(手机、桌面、当手的电脑同一份)。与微信 `/api <模型>` 同一处:Mode.solo 按对话钉,
 * 下一句生效(同服务换模型时协调器自己释放旧会话)。
 */
import { loadAgentConfig, modelForProvider } from '../../lib/agent-config'
import { isKnownProviderId } from '../../lib/provider-ids'
import type { Bootstrap } from '../bootstrap'
import type { OwnerChatModelPort } from '../internal-api/routes-owner-chat-model'

export function makeOwnerChatModel(d: {
  stateDir: string
  ownerChatId: () => string | null
  boot: Pick<Bootstrap, 'coordinator' | 'registry' | 'currentModelFor'>
}): OwnerChatModelPort {
  const { stateDir, boot } = d
  return {
    ownerChatId: d.ownerChatId,
    current(chatId) {
      const mode = boot.coordinator.getMode(chatId), cfg = loadAgentConfig(stateDir)
      const provider = mode.kind === 'solo' ? mode.provider : cfg.provider
      return {
        mode: mode.kind, provider,
        model: mode.kind === 'solo' ? mode.model ?? null : null,
        globalModel: modelForProvider(cfg, provider)
          ?? (isKnownProviderId(provider) ? boot.currentModelFor?.(provider) : undefined)
          ?? (provider === 'codex' ? process.env.CODEX_MODEL || null : null),
        providers: boot.registry.list().map(id => ({ id, name: boot.registry.namesOf(id).settings })),
      }
    },
    set: (chatId, provider, model) => boot.coordinator.setMode(chatId, { kind: 'solo', provider, ...(model ? { model } : {}) }),
  }
}
