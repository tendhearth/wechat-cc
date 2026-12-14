/**
 * 主脑卡死看门狗(设计稿 docs/superpowers/specs/2026-12-07-hub-watchdog-and-screen-design.md §2)。
 *
 * daemon 是单主线程:主线程一卡,微信轮询、手机中继、内部 API 全停,而且它自己没法报警。
 * 主线程每秒写一次心跳到共享内存(module.ts 经 ctx.interval),另起一个 Worker 线程看着;心跳停了 stallMs(缺省 30 秒)
 * ⇒ Worker 抓现场、直接给主人发微信、记事故;心跳恢复 ⇒ 再说一句「恢复了」。
 *
 * 不自动重启(v1):卡在系统权限框上时,重启只会再弹一次框。
 * 关掉:环境变量 WECHAT_STALL_WATCHDOG_MS=0。模块接线见 module.ts。
 */
import type { StallWorkerEvent, StallWorkerInit } from './protocol'
import { resolveStallScreen } from './stall-screen'

export const DEFAULT_STALL_MS = 30_000
export const BEAT_MS = 1_000
const TICK_MS = 2_000

/**
 * Worker 入口的写法两种模式不一样(2026-12-07 实测):
 *   - 源码模式(bun cli.ts):相对路径按当前工作目录解析,daemon 的 cwd 不是仓库 ⇒ 用相对本模块的 file:// URL;
 *   - 打包版(bun build --compile):URL 形式找不到,要写成构建时的相对入口路径(build-sidecar 把它列为第二个入口)。
 */
export function stallWorkerSpecifier(moduleUrl: string = import.meta.url): string {
  return moduleUrl.includes('$bunfs')
    ? './src/daemon/stall-watchdog/stall-worker.ts'
    : new URL('./stall-worker.ts', moduleUrl).href
}

export function resolveStallMs(env: Record<string, string | undefined> = process.env): number {
  const raw = env['WECHAT_STALL_WATCHDOG_MS']
  // 单测 / e2e 里一个进程要起很多台 daemon:没明确打开就不起看门狗线程(它的行为由 stall-watchdog 自己的测试覆盖)
  if ((raw === undefined || raw === '') && env['VITEST']) return 0
  if (raw === undefined || raw === '') return DEFAULT_STALL_MS
  const n = Number(raw)
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_STALL_MS
}

export interface StallWatchdogOptions {
  stateDir: string
  log: (tag: string, line: string) => void
  stallMs?: number
  /** 测试用,见 protocol.ts。 */
  outboxPath?: string
  machineName?: string
  tickMs?: number
  onEvent?: (e: StallWorkerEvent) => void
  /** 报警附屏幕截图(stall-screen.ts)。缺省:真机开(WECHAT_STALL_SCREEN=0 关);写 outbox 的测试模式和测试进程里关。 */
  screen?: boolean
}

export interface StallWatchdog {
  /** 主线程的心跳:每秒调一次(模块里经 ctx.interval,见 module.ts)。 */
  beat(): void
  /** 起看门狗线程。起不来(入口找不到等)只记日志,绝不影响 daemon。 */
  start(): void
  stop(): void
}

/** 造看门狗(不起线程、不开定时器);关掉 / 运行时不支持 ⇒ null。 */
export function createStallWatchdog(opts: StallWatchdogOptions): StallWatchdog | null {
  const stallMs = opts.stallMs ?? resolveStallMs()
  if (stallMs === 0) return null
  if (typeof Worker === 'undefined' || typeof SharedArrayBuffer === 'undefined') { opts.log('STALL', 'watchdog unavailable: no Worker / SharedArrayBuffer in this runtime'); return null }

  const sab = new SharedArrayBuffer(8)
  const beatCell = new BigInt64Array(sab)
  const beat = () => { Atomics.store(beatCell, 0, BigInt(Date.now())) }
  beat()
  let worker: Worker | null = null

  return {
    beat,
    start() {
      if (worker) return
      beat()
      try {
        worker = new Worker(stallWorkerSpecifier())
      } catch (err) {
        opts.log('STALL', `watchdog failed to start: ${err instanceof Error ? err.message : String(err)}`)
        return
      }
      worker.addEventListener('error', (e) => opts.log('STALL', `watchdog worker error: ${(e as ErrorEvent).message ?? String(e)}`))
      worker.onmessage = (e: MessageEvent<StallWorkerEvent>) => {
        if (e.data?.type === 'ready') opts.log('STALL', `watchdog armed (alerts after ${Math.round(stallMs / 1000)}s without a heartbeat)`)
        opts.onEvent?.(e.data)
      }
      ;(worker as { unref?: () => void }).unref?.()
      const init: StallWorkerInit = {
        sab, stateDir: opts.stateDir, pid: process.pid, stallMs, tickMs: opts.tickMs ?? TICK_MS, platform: process.platform,
        ...(opts.outboxPath ? { outboxPath: opts.outboxPath } : {}),
        ...(opts.machineName ? { machineName: opts.machineName } : {}),
        screen: opts.screen ?? (!opts.outboxPath && resolveStallScreen()),
      }
      worker.postMessage(init)
    },
    stop() { worker?.terminate(); worker = null },
  }
}
