// 被 stall-watchdog.e2e 测试当子进程跑:起真的看门狗线程,然后让主线程同步卡在打开一个没有写端的 FIFO 上。
import { appendFileSync, openSync } from 'node:fs'
import { startStallWatchdog } from '../index'

const [stateDir, outbox, events, fifo] = process.argv.slice(2) as [string, string, string, string]
startStallWatchdog({
  stateDir, outboxPath: outbox, machineName: 'test-mac', stallMs: 800, tickMs: 100, beatMs: 100,
  log: () => {},
  onEvent: (e) => appendFileSync(events, JSON.stringify(e) + '\n'),
})
setTimeout(() => {
  appendFileSync(events, JSON.stringify({ type: 'blocking' }) + '\n')
  openSync(fifo, 'r') // 同步阻塞主线程,直到测试打开写端
  appendFileSync(events, JSON.stringify({ type: 'unblocked' }) + '\n')
  setTimeout(() => process.exit(0), 1_500)
}, 500)
