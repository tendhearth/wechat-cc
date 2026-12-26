/** 主人那条对话用哪个服务 / 模型:手机、桌面、当手的电脑同一份(routes-owner-chat-model ↔ wiring/owner-chat-model)。 */
export interface OwnerChatModelView {
  /** 'solo' 才有单一的 provider / model;多人模式(parallel / chatroom …)照实报,切换会改回 solo。 */
  mode: string
  provider: string
  /** 这个对话钉的模型;null = 用这个服务的默认(globalModel)。 */
  model: string | null
  globalModel: string | null
  providers: Array<{ id: string; name: string }>
}
export interface OwnerChatModelPort {
  ownerChatId(): string | null
  current(chatId: string): OwnerChatModelView
  set(chatId: string, provider: string, model: string | null): void
}
