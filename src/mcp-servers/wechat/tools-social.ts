/**
 * 社交工具面(spec 2026-09-05-social-tools):伙伴替主人用社交层的两个 MCP 工具 —— 看认识谁、去邻居家串门。
 * (心愿 / 介绍那几个 2026-12-25 删了。)全是 internal API 的薄壳 —— 打 trusted 路由,把路由 JSON 原样
 * 交给模型,**不拼任何中文文案**;回话怎么说是模型的活(spec §1 规则)。
 * 权限:main.ts 只在 admin 会话注册;user-tier.ts 把它们归到 `social_act`
 * (admin-only);路由层按 trusted 门拒 guest;trusted 会话由注册门
 * (SESSION_IS_ADMIN)+ classify 门(social_act ∈ ADMIN_ONLY)挡住。
 */
// 默认导入:zod v4 的具名 { z } 在 vitest 进程内加载时会解析成 undefined(见 tools-federated.ts)
import z from 'zod'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { InternalApiClient } from './client'
import { passthroughErrorResult } from './tool-helpers'

type TextResult = { content: Array<{ type: 'text'; text: string }> }
const asText = (v: unknown): TextResult => ({ content: [{ type: 'text', text: JSON.stringify(v) }] })

/** 一个 GET 工具:没有参数,路由 JSON 原样返回。 */
function registerGet(server: McpServer, client: InternalApiClient, name: string, title: string, description: string, path: string): void {
  server.registerTool(name, { title, description, inputSchema: {} }, async () => {
    try { return asText(await client.request('GET', path)) }
    catch (err) { return passthroughErrorResult(err, name) }
  })
}

/**
 * 社交现在起着没有(第三批 3b 第 3 步 3-2):没起 ⇒ 这些工具不挂给模型 —— 模型看不到的就不会去试,
 * 也就不会拿一个 module_off 回来再跟主人解释一遍。开关改了要重启才生效,MCP 子进程跟着会话重起,所以开机时读一次就够。
 * **失败就放行**:读不到 / 超时 / 老 daemon 没有 social 这一项 ⇒ 照旧挂上(路由那道门仍会照实回 module_off),
 * 不能因为一次读失败把主人开着的社交弄丢。最多等 2 秒,不拖住会话启动。
 */
export async function socialIsUp(client: InternalApiClient, timeoutMs = 2_000): Promise<boolean> {
  return await socialUnavailable(client, timeoutMs) === null
}

/** Preserve the module gate's off/degraded distinction for parallel registration. */
export async function socialUnavailable(client: InternalApiClient, timeoutMs = 2_000): Promise<{ error: 'module_off' | 'module_degraded'; module: 'social'; detail?: string } | null> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const health = await Promise.race([
      client.request<{ subsystems?: Array<{ name: string; state: string; error?: string }> }>('GET', '/v1/health'),
      new Promise<null>(r => { timer = setTimeout(() => r(null), timeoutMs) }),
    ])
    const social = health?.subsystems?.find(s => s.name === 'social')
    if (!social || social.state === 'ok') return null
    return {
      error: social.state === 'off' ? 'module_off' : 'module_degraded', module: 'social',
      ...(social.state !== 'off' && social.error ? { detail: social.error } : {}),
    }
  } catch {
    return null
  } finally { if (timer) clearTimeout(timer) }
}

export function registerSocialTools(server: McpServer, client: InternalApiClient): void {
  registerGet(server, client, 'relationships',
    'List who the owner\'s companion knows',
    '伙伴认识的人(关系视图):每条有 label、kind、origin(配对 / 来找我聊过 …)、familiarity。主人问「我都认识谁」「和谁熟」先调这个。返回路由 JSON 原样。仅管理员可用。',
    '/v1/social/relationships')

  server.registerTool(
    'visit',
    {
      title: 'Send the companion to visit a neighbour',
      description: '主人说「去串个门」「去 X 家看看」:让伙伴去邻居家串门(邻居是随包附带的虚构人物;后台进行,结果之后进包袱)。target 可选,是邻居的名字;不给就由伙伴自己挑。直接调,不必再确认。返回 { ok:true, started:true }。仅管理员可用。',
      inputSchema: { target: z.string().min(1).optional().describe('可选:邻居的名字') },
    },
    async ({ target }) => {
      try { return asText(await client.request('POST', '/v1/social/visit', target === undefined ? {} : { target })) }
      catch (err) { return passthroughErrorResult(err, 'visit') }
    },
  )
}
