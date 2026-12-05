/**
 * wire-yi.ts — 乙 v2:BRAIN 侧的 ws rendezvous(yiHub)+ HAND 侧的出站连接。
 * 从 bootstrap/index.ts 逐字搬出(2026-09-27 bootstrap 拆分,spec 2026-09-27-bootstrap-split-design)。
 *
 * 2026-10-22 起是一个 DaemonModule(第三批 3b 第 2 步,设计稿 2026-10-22-daemon-module-design):
 *  - 两段都没配 ⇒ `enabled` 为 false ⇒ off(以前是 fn 返回 null)。
 *  - 起失败 ⇒ degraded,boot 继续(`optional`,以前是 sup.start)。
 *  - hub 的监听、hand 的出站连接在 init 里造好、经 `own` 登记停法,start 段才 listen / connect。以前那两处手写的
 *    「半构造清理」(hand 侧抛了先停 hub)和 HAND_ONLY 哨兵都不要了:init 抛错时容器停掉已经登记的;只配 hand
 *    就是 ok、提供 undefined。
 *
 * 2026-12 乙 v3(durable hand):
 *  - BRAIN:`yi_reconnect_grace_ms`(缺省 120s)⇒ 手掉线后在途任务先不判失败,等它在宽限期内重连对账
 *    (completedOutbox 补交结果 / inFlightTaskIds 继续等);超时才 hand_offline。配 0 = 回到 v2 行为。
 *  - HAND:给了 stateDir ⇒ 没被大脑确认的结果落盘到 `<stateDir>/yi-outbox.json`(0600),重启也能补交。
 */
import type { A2ARegistry } from '../../ports/a2a'
import { createYiHub, type YiHub } from '../../app/yi-hub'
import { createYiWsServer } from '../yi-ws-server'
import { isYiPlatform } from '../../domain/yi-protocol'
import type { DaemonModule } from '../modules/container'
import type { DelegateDispatch } from './delegate'
import type { BootstrapCtx } from './types'

type YiConfig = {
  yi_hub_listen?: { host: string; port: number }
  yi_brain?: { url: string; handId: string; authToken: string }
  /** BRAIN: how long a dropped hand's in-flight tasks wait for it to reconnect. Default 120_000; 0 = v2 (fail at once). */
  yi_reconnect_grace_ms?: number
}

/** Default reconnect grace for the production hub (tests / embedders calling createYiHub() directly keep v2's 0). */
const DEFAULT_RECONNECT_GRACE_MS = 120_000

export function yiModule(
  configuredAgent: BootstrapCtx['configuredAgent'],
  parts: { a2aRegistry: A2ARegistry; dispatchDelegate: DelegateDispatch; stateDir?: string },
): DaemonModule<YiHub | undefined> {
  const cfg = configuredAgent as YiConfig
  return {
    name: 'yi',
    optional: true,
    enabled: () => !!cfg.yi_hub_listen || !!cfg.yi_brain,
    async init(ctx) {
      let yiHub: YiHub | undefined
      // BRAIN side: a WebSocket rendezvous that hands connect to.
      if (cfg.yi_hub_listen) {
        const listen = cfg.yi_hub_listen
        const hub = createYiHub({ reconnectGraceMs: cfg.yi_reconnect_grace_ms ?? DEFAULT_RECONNECT_GRACE_MS })
        // Registered before the server so it runs after it on shutdown: pending grace timers are
        // cancelled (their tasks settle hand_offline) instead of holding the process for 2 minutes.
        ctx.own('hub grace timers', () => hub.dispose())
        const server = createYiWsServer({
          host: listen.host,
          port: listen.port,
          hub,
          verify: (id, tok) => !!parts.a2aRegistry.verifyBearer(id, tok),
        })
        ctx.own('hub server', () => server.stop())   // 没 start 过也能停(server?.stop())
        // 端口在 init 里就占(跟 A2A 服务、internal-api 一样):占不上 ⇒ 在这里抛 ⇒ 只是 yi 降级。放到 onStart 里抛,
        // 拿了 yi 的 bootstrap(wants)会跟着降级,整个 daemon 跟着倒(架构终态 A2 评审)。
        await server.start()
        ctx.log(`hub listening on ws://${listen.host}:${server.port()}`)
        yiHub = hub
      }
      // HAND side: connect outbound to a brain's rendezvous.
      if (cfg.yi_brain) {
        const brain = cfg.yi_brain
        const { createYiWsClient } = await import('../yi-ws-client')
        let outboxStore: import('../../ports/yi-outbox').YiOutboxStore | undefined
        if (parts.stateDir) {
          const { createFileYiOutboxStore } = await import('../../adapters/yi-outbox/file-outbox')
          const { join } = await import('node:path')
          outboxStore = createFileYiOutboxStore(join(parts.stateDir, 'yi-outbox.json'))
        }
        const client = createYiWsClient({
          brainUrl: brain.url,
          handId: brain.handId,
          authToken: brain.authToken,
          capabilities: ['exec'],
          ...(isYiPlatform(process.platform) ? { platform: process.platform } : {}),
          ...(outboxStore ? { outboxStore } : {}),
          onExec: (t) => parts.dispatchDelegate(t.peer, t.prompt, t.cwd),
          log: (m) => ctx.log(m),
        })
        ctx.own('hand client', () => client.stop())
        // 同上:连不上的错(地址畸形)在 init 里抛,只让 yi 降级。
        client.start()
        ctx.log(`hand connecting to brain at ${brain.url}`)
      }
      return yiHub
    },
  }
}

