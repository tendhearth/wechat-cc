/**
 * fake-credentials.ts — 本机账号凭据是系统边界:e2e 里一律「没有凭据」。
 *
 * 订阅额度监视器(features/workbench/wire.ts)读本机 Claude Code 的 OAuth 凭据去问 usage 接口;不换掉的话,
 * 开发机上跑 e2e 会拿开发者自己的凭据真连 api.anthropic.com(真机形状沙盒 #736 的网络围栏抓到的)。
 * harness 里副作用 import,跟 fake-media 一样,各测试文件不用自己登记。
 *
 * Codex 同理(2026-12-07):额度监视器起真的 `codex app-server` 问 account/rateLimits/read,子进程用的是开发机
 * 自己的 ~/.codex 登录,进程内的网络围栏拦不到子进程。开发者的 ChatGPT 5 小时额度用满时,沙盒里的 codex 就被判
 * 「额度用完」,并行计划卡被拒、真实形状沙盒「compares two independently executed versions」只在本机红(CI 没登录,不红)。
 */
import { vi } from 'vitest'

vi.mock('../../adapters/executors/claude/claude-oauth-credential', () => ({
  readLocalClaudeOAuth: () => null,
}))

vi.mock('../../adapters/executors/codex/codex-history-rpc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../adapters/executors/codex/codex-history-rpc')>()),
  readCodexRateLimits: async () => null,
}))
