/**
 * stall-worker.ts — 看门狗线程的入口(Worker)。
 *
 * 跑在独立线程上:daemon 主线程卡死(同步系统调用、死循环、系统权限框)时,这里照常运转,
 * 抓现场、直接经 ilink 给主人发微信、记事故。不碰主线程的任何状态,只读共享内存里的心跳。
 *
 * 打包版(bun build --compile)里它是 cli.ts 之外的第二个入口,见 apps/desktop/scripts/build-sidecar.ts。
 */
import { appendFileSync } from 'node:fs'
import { createStallDetector } from './stall-detector'
import { captureMainThreadStack } from './main-thread-stack'
import { alertRecipients, appendStallIncident, machineName, recoveredText, stalledText } from './stall-alert'
import { log } from '../../lib/log'
import { sendReplyOnce } from '../../lib/send-reply'
import type { StallWorkerInit, StallWorkerEvent } from './protocol'

declare const self: Worker

/** 两条「卡住了」之间至少隔这么久,反复卡死时别刷屏。 */
const MIN_ALERT_INTERVAL_MS = 30 * 60_000

function start(init: StallWorkerInit): void {
  const beat = new BigInt64Array(init.sab)
  const detector = createStallDetector({ stallMs: init.stallMs, tickMs: init.tickMs })
  const machine = init.machineName ?? machineName()
  let lastAlertAt = 0
  let alertedThisStall = false
  let busy = false

  const post = (e: StallWorkerEvent) => { try { self.postMessage(e) } catch { /* main gone */ } }
  const deliver = async (text: string): Promise<number> => {
    if (init.outboxPath) { appendFileSync(init.outboxPath, JSON.stringify({ text }) + '\n'); return 1 }
    let ok = 0
    for (const chatId of alertRecipients(init.stateDir)) {
      const r = await sendReplyOnce(chatId, text, init.stateDir).catch((err: unknown) => ({ ok: false as const, error: String(err) }))
      if (r.ok) ok++
      else log('STALL', `alert to ${chatId} failed: ${'error' in r ? r.error : 'unknown'}`)
    }
    return ok
  }

  const onStalled = async (stalledForMs: number) => {
    const stack = captureMainThreadStack(init.pid, { platform: init.platform })
    const waitingOnFile = stack?.waitingOnFile ?? false
    log('STALL', `main thread stalled ${Math.round(stalledForMs / 1000)}s; stack=${stack ? stack.frames.join(' > ') || '(no symbols)' : 'unavailable'}${waitingOnFile ? ' (waiting on a file open — likely a system permission prompt)' : ''}`)
    let notified = 0
    const now = Date.now()
    if (now - lastAlertAt >= MIN_ALERT_INTERVAL_MS) {
      notified = await deliver(stalledText({ machine, stalledForMs, waitingOnFile }))
      if (notified > 0) lastAlertAt = now
    } else {
      log('STALL', 'alert skipped: another stall alert went out less than 30 minutes ago')
    }
    alertedThisStall = notified > 0
    appendStallIncident(init.stateDir, { ts: new Date().toISOString(), kind: 'stalled', stalledForMs, frames: stack?.frames ?? [], waitingOnFile, notified })
    post({ type: 'stalled', stalledForMs, waitingOnFile, frames: stack?.frames ?? [], notified })
  }

  const onRecovered = async (stalledForMs: number) => {
    log('STALL', `main thread recovered after ${Math.round(stalledForMs / 1000)}s`)
    const notified = alertedThisStall ? await deliver(recoveredText({ machine, stalledForMs })) : 0
    alertedThisStall = false
    appendStallIncident(init.stateDir, { ts: new Date().toISOString(), kind: 'recovered', stalledForMs, notified })
    post({ type: 'recovered', stalledForMs, notified })
  }

  setInterval(() => {
    if (busy) return
    const ev = detector.tick(Date.now(), Number(Atomics.load(beat, 0)))
    if (!ev) return
    busy = true
    const run = ev.kind === 'stalled' ? onStalled(ev.stalledForMs) : onRecovered(ev.stalledForMs)
    void run.catch(err => log('STALL', `watchdog handler failed: ${err instanceof Error ? err.message : String(err)}`)).finally(() => { busy = false })
  }, init.tickMs)
  post({ type: 'ready' })
}

let started = false
self.onmessage = (e: MessageEvent<StallWorkerInit>) => {
  if (started) return
  started = true
  start(e.data)
}
