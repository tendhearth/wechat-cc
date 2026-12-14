/**
 * 工作台起的每一个子进程(Codex app-server、ACP 执行者,以及它们自己再 spawn 出去的 MCP 子进程)
 * 共用的环境变量过滤:供应商鉴权与代理照留,daemon 自己的凭据与状态指针一律摘掉 ——
 * 它们在工作台子进程里没有任何用途,留着只是把主人的微信凭据递给一个外部 CLI。
 */
import { childEnvironment, isGoalKeyName } from '../../lib/child-environment'

const CLI_ENV = /^(?:(?:ANTHROPIC|CLAUDE|OPENAI|CODEX|CURSOR|GROK|XAI|GEMINI|GOOGLE|AWS|AZURE|VERTEX|CC_TASK)_|DISABLE_(?:AUTO_)?COMPACT$|SSH_AUTH_SOCK$|BASH_ENV$)/

export function privateWorkbenchEnv(name: string): boolean {
  return /^(WECHAT_|HEARTH_|WXVAULT_|WXGRAPH_)/i.test(name) || isGoalKeyName(name)
}

/** Conversation credentials belong only to explicitly configured core MCP clients. */
export function sessionSubprocessEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = { ...base }
  for (const name of Object.keys(env)) if (/^WECHAT_SESSION_(TOKEN|TIER)$/i.test(name) || isGoalKeyName(name)) delete env[name]
  return env
}

export function workbenchSubprocessEnv(base: NodeJS.ProcessEnv = process.env, explicit: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const approved = new Set(Object.keys(explicit).filter(name=>!privateWorkbenchEnv(name)).map(name=>name.toUpperCase()))
  return childEnvironment(base,name=>CLI_ENV.test(name) || approved.has(name))
}
