// 被 stall-watchdog.e2e 测试当子进程跑(放在 __e2e__ 下:不是生产代码,守卫不扫):起真的看门狗线程,然后让主线程同步卡在打开一个没有写端的 FIFO 上。
import { appendFileSync, openSync } from 'node:fs'
import { createStallWatchdog } from '../index'

const [stateDir, outbox, events, fifo] = process.argv.slice(2) as [string, string, string, string]
const w = createStallWatchdog({
  stateDir, outboxPath: outbox, machineName: 'test-mac', stallMs: 800, tickMs: 100,
  log: () => {},
  onEvent: (e) => {
    appendFileSync(events, JSON.stringify(e) + '\n')
    if (e.type === 'ready') setTimeout(block, 500) // 等看门狗报到再卡:机器慢时它可能要半秒以上才起来
  },
})!
setInterval(w.beat, 100) // daemon 里是 stall-watchdog 模块经 ctx.interval 每秒一次
w.start()
function block() {
  appendFileSync(events, JSON.stringify({ type: 'blocking' }) + '\n')
  openSync(fifo, 'r') // 同步阻塞主线程,直到测试打开写端
  appendFileSync(events, JSON.stringify({ type: 'unblocked' }) + '\n')
  setTimeout(() => process.exit(0), 1_500)
}
