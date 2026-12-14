/**
 * wechat-egress.ts — 微信(ilink / 微信 CDN)请求的出口。
 *
 * 为什么有这个:ilink 的长轮询、发消息、传附件都是本机直接 fetch 腾讯的服务器,
 * 腾讯看到的就是这台机器的公网 IP。机器在海外(比如当备机接管微信的海外 VPS)时,
 * 微信账号会从国内 IP「跨国瞬移」到海外 IP,有风控风险。
 *
 * 配了 `WECHAT_ILINK_PROXY`(写进 daemon.env,只在需要的那台机器上配)时,
 * 所有发往腾讯的请求都经这个 HTTP 代理出去,比如放在国内另一台机器上的代理。
 * 没配就和以前一样直连,单机用户不受影响。
 *
 * 失败即关闭:配了代理但代理连不上、或者值写错了,请求直接报错,**绝不退回直连**。
 * 退回直连就等于悄悄把海外 IP 暴露给腾讯,正是这个开关要防的事。
 */
import { log } from './log.ts'

export const WECHAT_EGRESS_PROXY_ENV = 'WECHAT_ILINK_PROXY'

/** 读出并校验代理地址。没配返回 null;配了但不是 http(s) 地址就抛错(失败即关闭)。 */
export function wechatEgressProxy(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = env[WECHAT_EGRESS_PROXY_ENV]?.trim()
  if (!raw) return null
  let url: URL
  try { url = new URL(raw) } catch {
    throw new Error(`${WECHAT_EGRESS_PROXY_ENV} 不是合法地址,微信请求不发出(不会退回直连)`)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`${WECHAT_EGRESS_PROXY_ENV} 只支持 http:// 或 https:// 代理,现在是 ${url.protocol},微信请求不发出(不会退回直连)`)
  }
  return raw
}

/** 日志里只写代理的主机和端口,账号密码(如果有)不落日志。 */
export function describeWechatEgress(env: NodeJS.ProcessEnv = process.env): string {
  try {
    const proxy = wechatEgressProxy(env)
    if (!proxy) return '直连'
    const u = new URL(proxy)
    return `经代理 ${u.protocol}//${u.host}`
  } catch (err) {
    return `配置有误:${err instanceof Error ? err.message : String(err)}`
  }
}

let announced: string | null = null

/** 发往腾讯(ilink / 微信 CDN)的 fetch 都走这里。每次调用时才读环境变量和全局 fetch,方便测试替换。 */
export async function wechatFetch(input: string | URL, init: RequestInit = {}): Promise<Response> {
  const proxy = wechatEgressProxy()
  const mode = describeWechatEgress()
  if (announced !== mode) { announced = mode; log('WECHAT_EGRESS', `微信出口:${mode}`) }
  if (!proxy) return globalThis.fetch(input, init)
  // Bun 的 fetch 支持 proxy 选项;daemon 跑在 Bun 上。Node 的 fetch 会默默忽略 proxy、直接连出去,
  // 所以不在 Bun 上就报错,不能让它悄悄直连。
  if (typeof (globalThis as { Bun?: unknown }).Bun === 'undefined') {
    throw new Error(`${WECHAT_EGRESS_PROXY_ENV} 需要在 Bun 上运行才能生效,微信请求不发出(不会退回直连)`)
  }
  return globalThis.fetch(input, { ...init, proxy } as RequestInit)
}
