import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { WECHAT_EGRESS_PROXY_ENV, describeWechatEgress, wechatEgressProxy, wechatFetch } from './wechat-egress'
import { ilinkPost } from './ilink'

// 真 HTTP,不打桩:一台「腾讯」(target)和一台「国内代理」(proxy),都是本机 node:http(Bun 和 Node 下都能跑)。
// 要证明的是:配了代理时请求真的从代理走、代理不通时绝不退回直连。
// 经代理转发靠 Bun fetch 的 proxy 选项,只在 Bun 下测;Node 下测的是「配了代理就报错、不直连」。

const isBun = typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined'
let target: Server
let proxy: Server
let targetHits = 0
let proxySeen: string[] = []

const portOf = (s: Server) => (s.address() as AddressInfo).port
const listen = (s: Server) => new Promise<void>(r => s.listen(0, '127.0.0.1', () => r()))

beforeAll(async () => {
  target = createServer((_req, res) => { targetHits++; res.end('direct') })
  proxy = createServer((req, res) => { proxySeen.push(`${req.method} ${req.url}`); res.end('via-proxy') })
  await Promise.all([listen(target), listen(proxy)])
})
afterAll(() => { target.close(); proxy.close() })
afterEach(() => { delete process.env[WECHAT_EGRESS_PROXY_ENV]; targetHits = 0; proxySeen = [] })

const targetUrl = () => `http://127.0.0.1:${portOf(target)}/ilink/bot/getupdates`

/** 一个确定没人听的端口:起一个服务拿到端口再关掉。 */
async function closedPort(): Promise<number> {
  const s = createServer()
  await listen(s)
  const port = portOf(s)
  await new Promise<void>(r => s.close(() => r()))
  return port
}

describe('wechatEgressProxy', () => {
  it('没配就是 null(直连,单机用户行为不变)', () => {
    expect(wechatEgressProxy({})).toBeNull()
    expect(wechatEgressProxy({ [WECHAT_EGRESS_PROXY_ENV]: '  ' })).toBeNull()
  })
  it('只认 http(s) 代理,别的写法直接报错', () => {
    expect(wechatEgressProxy({ [WECHAT_EGRESS_PROXY_ENV]: 'http://100.64.0.1:8899' })).toBe('http://100.64.0.1:8899')
    expect(() => wechatEgressProxy({ [WECHAT_EGRESS_PROXY_ENV]: 'socks5://100.64.0.1:1080' })).toThrow(/只支持 http/)
    expect(() => wechatEgressProxy({ [WECHAT_EGRESS_PROXY_ENV]: 'not a url' })).toThrow(/不是合法地址/)
  })
  it('描述里不带代理的账号密码', () => {
    const d = describeWechatEgress({ [WECHAT_EGRESS_PROXY_ENV]: 'http://user:secret@100.64.0.1:8899' })
    expect(d).toBe('经代理 http://100.64.0.1:8899')
    expect(d).not.toContain('secret')
  })
})

describe('wechatFetch(真 HTTP)', () => {
  it('没配代理:直连目标', async () => {
    const res = await wechatFetch(targetUrl())
    expect(await res.text()).toBe('direct')
    expect(targetHits).toBe(1)
    expect(proxySeen).toEqual([])
  })

  it.skipIf(!isBun)('配了代理:请求经代理出去,目标机器看不到直连', async () => {
    process.env[WECHAT_EGRESS_PROXY_ENV] = `http://127.0.0.1:${portOf(proxy)}`
    const res = await wechatFetch(targetUrl(), { method: 'POST', body: '{}' })
    expect(await res.text()).toBe('via-proxy')
    expect(proxySeen).toHaveLength(1)
    expect(proxySeen[0]).toContain(`127.0.0.1:${portOf(target)}/ilink/bot/getupdates`)
    expect(targetHits).toBe(0)
  })

  it('代理连不上:报错,绝不退回直连', async () => {
    process.env[WECHAT_EGRESS_PROXY_ENV] = `http://127.0.0.1:${await closedPort()}`
    await expect(wechatFetch(targetUrl())).rejects.toThrow()
    expect(targetHits).toBe(0)
  })

  it('代理写错:报错,绝不退回直连', async () => {
    process.env[WECHAT_EGRESS_PROXY_ENV] = 'socks5://127.0.0.1:1080'
    await expect(wechatFetch(targetUrl())).rejects.toThrow(/只支持 http/)
    expect(targetHits).toBe(0)
  })

  it.skipIf(!isBun)('ilinkPost 真的走这条出口', async () => {
    process.env[WECHAT_EGRESS_PROXY_ENV] = `http://127.0.0.1:${portOf(proxy)}`
    const body = await ilinkPost(`http://127.0.0.1:${portOf(target)}`, 'ilink/bot/getconfig', { a: 1 }, 'tok')
    expect(body).toBe('via-proxy')
    expect(proxySeen[0]).toMatch(/^POST .*\/ilink\/bot\/getconfig$/)
    expect(targetHits).toBe(0)
  })
})

describe('不在 Bun 上(Node 的 fetch 会默默忽略 proxy)', () => {
  it.skipIf(isBun)('配了代理就报错,目标零直连', async () => {
    process.env[WECHAT_EGRESS_PROXY_ENV] = `http://127.0.0.1:${portOf(proxy)}`
    await expect(wechatFetch(targetUrl())).rejects.toThrow(/需要在 Bun 上运行/)
    expect(targetHits).toBe(0)
    expect(proxySeen).toEqual([])
  })
})

describe('发往腾讯的请求只走 wechatFetch', () => {
  // 以后谁在这几个文件里加了裸 fetch,海外机器就会绕过出口直连腾讯。
  const FILES = ['src/lib/ilink.ts', 'src/daemon/media.ts', 'src/cli/setup-flow.ts']
  it.each(FILES)('%s 里没有裸 fetch(', async (file) => {
    const { readFileSync } = await import('node:fs')
    const { join } = await import('node:path')
    const src = readFileSync(join(__dirname, '..', '..', file), 'utf8')
    const bare = src.split('\n').filter(l => /(^|[^\w.])fetch\(/.test(l) && !/^\s*(\/\/|\*)/.test(l))
    expect(bare).toEqual([])
  })
})
