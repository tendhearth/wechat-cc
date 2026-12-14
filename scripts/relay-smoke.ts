/**
 * 中继冒烟:拿一个现造的身份,经一台**已部署**的中继走一个来回。
 * 用的是 daemon 真正的隧道客户端(src/features/phone/tunnel-client.ts)和手机侧的协议库(packages/protocol),
 * 所以它验的是「现在这份客户端代码,和那台中继上跑着的代码,对不对得上」。
 *
 * 什么时候跑:给正式环境上线之前对着 staging 跑一遍;上线之后对着正式环境再跑一遍(步骤见 docs/maintainer/relay.md 第 3 节)。
 * 它不碰任何真实的 daemon、设备和数据:身份和设备令牌都是现造现扔的,请求由脚本自己的假路由回。
 * 会在那台中继上留下一个再也没人用的空房间(一条公钥记录)。
 *
 * 跑:bun scripts/relay-smoke.ts wss://relay-staging.tendhearth.com
 * 退出码:0 三项都过;1 有没过的;2 用法不对。
 *
 * 它新建的房间一上来就跑新代码;老房间最多 5 分钟后才换(Cloudflare 推迟更新 Durable Object 的代码),
 * 所以「带着旧数据的老房间在新代码上好不好」这件事它验不了,那要在日常那台 daemon 上跑 `wechat-cc selftest phone`。
 */
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeProtocolClient, type ProtocolSocket } from '../packages/protocol/src/index'
import { loadOrCreateRelayIdentity } from '../src/features/phone/relay-identity'
import { makeTunnelClient } from '../src/features/phone/tunnel-client'

const base = process.argv[2] ?? ''
if (!/^wss:\/\/[a-z0-9.-]+$/.test(base)) {
  console.error('用法:bun scripts/relay-smoke.ts wss://<中继主机>   (只要主机,不带路径)')
  process.exit(2)
}

const steps: Array<{ name: string; ok: boolean; detail: string }> = []
const step = (name: string, ok: boolean, detail = ''): void => { steps.push({ name, ok, detail }) }
const message = (e: unknown): string => (e instanceof Error ? e.message : String(e)).slice(0, 120)
const adapt = (ws: WebSocket): ProtocolSocket => ({
  send: s => ws.send(s),
  close: () => { try { ws.close() } catch { /* 已经关了 */ } },
  onOpen: cb => { ws.onopen = () => cb() },
  onMessage: cb => { ws.onmessage = ev => cb(String(ev.data)) },
  onClose: cb => { ws.onclose = () => cb() },
})
async function until(what: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms
  while (Date.now() < end) { if (what()) return true; await new Promise(resolve => setTimeout(resolve, 100)) }
  return what()
}

const dir = mkdtempSync(join(tmpdir(), 'cc-relay-smoke-'))
const logs: string[] = []
try {
  const identity = loadOrCreateRelayIdentity(dir)
  const deviceToken = 'd' + randomBytes(24).toString('hex')
  const nonce = randomBytes(8).toString('hex')
  const phoneUrl = `${base}/v2/phone?id=${encodeURIComponent(identity.id)}`
  const hub = makeTunnelClient({
    daemonId: identity.id,
    relayUrl: `${base}/v2/daemon`,
    login: identity,
    knownDeviceTokens: () => [deviceToken],
    handleRequest: async req => Response.json({ path: new URL(req.url).pathname, nonce }),
    log: (tag, line) => { logs.push(`[${tag}] ${line}`) },
  })
  hub.start()
  try {
    const loggedIn = await until(() => hub.connected(), 20_000)
    step('电脑这头登录(单机登录,不带主备纪元)', loggedIn, loggedIn ? '' : logs.slice(-3).join(' | '))
    if (loggedIn) {
      const phone = makeProtocolClient({ open: () => adapt(new WebSocket(phoneUrl)), token: deviceToken, build: 'relay-smoke', requestTimeoutMs: 15_000 })
      try {
        const res = await phone.request({ method: 'GET', path: '/smoke/echo' })
        let echoed: { path?: string; nonce?: string } = {}
        try { echoed = res.json<{ path?: string; nonce?: string }>() } catch { /* 不是 JSON:下面判不过 */ }
        step('手机的请求经中继到达电脑、原样带回', res.status === 200 && echoed.nonce === nonce && echoed.path === '/smoke/echo', `status ${res.status}`)
      } catch (e) { step('手机的请求经中继到达电脑、原样带回', false, message(e)) } finally { phone.close() }

      const stranger = makeProtocolClient({ open: () => adapt(new WebSocket(phoneUrl)), token: 'd' + randomBytes(24).toString('hex'), build: 'relay-smoke', requestTimeoutMs: 8_000 })
      try {
        await stranger.request({ method: 'GET', path: '/smoke/echo' })
        step('电脑不认识的令牌进不来', false, '请求居然成功了')
      } catch (e) { step('电脑不认识的令牌进不来', true, message(e)) } finally { stranger.close() }
    }
  } finally { hub.stop() }
} catch (e) {
  step('脚本自己出错了', false, message(e))
} finally {
  rmSync(dir, { recursive: true, force: true })
}

const health = await fetch(`${base.replace('wss://', 'https://')}/healthz`).then(r => r.text()).catch(e => `读不到 /healthz:${message(e)}`)
console.log(`${base}  ${health}`)
for (const s of steps) console.log(`  ${s.ok ? '✓' : '✗'} ${s.name}${s.detail ? ` —— ${s.detail}` : ''}`)
const passed = steps.length === 3 && steps.every(s => s.ok)
console.log(passed ? '冒烟通过' : '冒烟没过')
process.exit(passed ? 0 : 1)
