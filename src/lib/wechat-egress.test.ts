import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { WECHAT_EGRESS_PROXY_ENV, describeWechatEgress, wechatEgressProxy, wechatFetch } from './wechat-egress'
import { ilinkPost } from './ilink'

// 真 HTTP,不打桩:一台「腾讯」(target)和一台「国内代理」(proxy),都是本机 Bun.serve。
// 要证明的是:配了代理时请求真的从代理走、代理不通时绝不退回直连。

type Server = ReturnType<typeof Bun.serve>
let target: Server
let proxy: Server
let targetHits = 0
let proxySeen: string[] = []

beforeAll(() => {
  target = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch() { targetHits++; return new Response('direct') } })
  proxy = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(req) { proxySeen.push(`${req.method} ${req.url}`); return new Response('via-proxy') },
  })
})
afterAll(() => { target.stop(true); proxy.stop(true) })
afterEach(() => { delete process.env[WECHAT_EGRESS_PROXY_ENV]; targetHits = 0; proxySeen = [] })

const targetUrl = () => `http://127.0.0.1:${target.port}/ilink/bot/getupdates`

/** 一个确定没人听的端口:起一个服务拿到端口再关掉。 */
function closedPort(): number {
  const s = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('') })
  const port = s.port!
  s.stop(true)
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

  it('配了代理:请求经代理出去,目标机器看不到直连', async () => {
    process.env[WECHAT_EGRESS_PROXY_ENV] = `http://127.0.0.1:${proxy.port}`
    const res = await wechatFetch(targetUrl(), { method: 'POST', body: '{}' })
    expect(await res.text()).toBe('via-proxy')
    expect(proxySeen).toHaveLength(1)
    expect(proxySeen[0]).toContain(`127.0.0.1:${target.port}/ilink/bot/getupdates`)
    expect(targetHits).toBe(0)
  })

  it('代理连不上:报错,绝不退回直连', async () => {
    process.env[WECHAT_EGRESS_PROXY_ENV] = `http://127.0.0.1:${closedPort()}`
    await expect(wechatFetch(targetUrl())).rejects.toThrow()
    expect(targetHits).toBe(0)
  })

  it('代理写错:报错,绝不退回直连', async () => {
    process.env[WECHAT_EGRESS_PROXY_ENV] = 'socks5://127.0.0.1:1080'
    await expect(wechatFetch(targetUrl())).rejects.toThrow(/只支持 http/)
    expect(targetHits).toBe(0)
  })

  it('ilinkPost 真的走这条出口', async () => {
    process.env[WECHAT_EGRESS_PROXY_ENV] = `http://127.0.0.1:${proxy.port}`
    const body = await ilinkPost(`http://127.0.0.1:${target.port}`, 'ilink/bot/getconfig', { a: 1 }, 'tok')
    expect(body).toBe('via-proxy')
    expect(proxySeen[0]).toMatch(/^POST .*\/ilink\/bot\/getconfig$/)
    expect(targetHits).toBe(0)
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
