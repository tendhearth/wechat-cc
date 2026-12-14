// 等一步跑完,再把它留在同一进程组里的后台进程收掉;给了 timeoutMs 就到点把整组结束。
// child 必须是 detached 起的(自己一个进程组)。主进程退出后还活着的那些不该拖到下一步:
// Maestro 每条流程留一个 `simctl spawn … log stream`,录屏留一个 `simctl io recordVideo`,后者连模拟器关机都不退。
export async function waitForStep(child, { timeoutMs, kill = (pid, signal) => process.kill(pid, signal),
  setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  const signalGroup = signal => { if (child.pid) try { kill(-child.pid, signal) } catch {} }
  let timedOut = false
  let escalation
  const budget = timeoutMs === undefined ? undefined : setTimer(() => {
    timedOut = true
    signalGroup('SIGTERM')
    escalation = setTimer(() => signalGroup('SIGKILL'), 5000)
  }, timeoutMs)
  try {
    const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve) })
    return { code, timedOut }
  } finally {
    clearTimer(budget)
    clearTimer(escalation)
    signalGroup('SIGTERM')
  }
}

// Keep the machine lock until owned process groups have stopped, including on signals.
export function jobLifecycle({ processRef = process, setTimer = setTimeout, clearTimer = clearTimeout,
  timeoutMs = Number(process.env.CC_UI_JOB_TIMEOUT_MS ?? 14400000) } = {}) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw Error('Invalid job timeout')
  const children = new Map()
  let cleanup = async () => {}
  let release = async () => {}
  let stopping = false
  let stopPromise
  let watchdog
  const handlers = []
  const finish = async () => {
    clearTimer(watchdog)
    for (const [signal, handler] of handlers) processRef.removeListener(signal, handler)
    await release()
  }
  const terminate = owned => {
    if (owned.terminating) return
    owned.terminating = true
    const kill = signal => { try { processRef.kill(-owned.child.pid, signal) } catch {} }
    kill('SIGTERM')
    owned.escalation = setTimer(() => kill('SIGKILL'), 5000)
  }
  const drain = async () => {
    while (children.size) await Promise.all([...children.values()].map(owned => owned.done))
  }
  const stop = async code => {
    if (stopping) return
    stopping = true
    for (const owned of children.values()) terminate(owned)
    await drain()
    try { await cleanup() } finally { await drain(); await finish() }
    processRef.exit(code)
  }
  const requestStop = code => { stopPromise ??= stop(code); return stopPromise }
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]]) {
    const handler = () => { void requestStop(code) }
    handlers.push([signal, handler])
    processRef.on(signal, handler)
  }
  // 客户端没了(SSH 断线)之后往 stdout/stderr 写会 EPIPE;这个 error 没人接,Node 当场崩,锁和自有模拟器都留在机器上。
  // 当成挂断:整组结束、收尾、放锁,退出码和 SIGHUP 一样。监听一直留着,收尾途中再写也不会崩。
  for (const stream of [processRef.stdout, processRef.stderr]) stream?.on?.('error', () => { void requestStop(129) })
  const deadline = performance.now() + timeoutMs
  const armWatchdog = ms => {
    const slice = Math.min(ms, 2147483647)
    watchdog = setTimer(ms > slice ? () => armWatchdog(Math.ceil(deadline - performance.now()))
      : () => { void requestStop(124) }, slice)
    watchdog.unref?.()
  }
  armWatchdog(timeoutMs)
  return {
    onStop: value => { cleanup = value },
    assertRunning: () => { if (stopping) throw Error('Mini job is stopping') },
    acquired: value => { release = value },
    track: child => {
      const owned = { child, done: null, terminating: false, escalation: null }
      owned.done = new Promise(resolve => child.once('close', () => {
        clearTimer(owned.escalation)
        children.delete(child)
        resolve()
      }))
      children.set(child, owned)
      // A late spawn is never admitted as new work while stopping. Keep its
      // close receipt only so the machine lock cannot outlive its process group.
      if (stopping) terminate(owned)
      return child
    },
    finish: () => stopping ? stopPromise : finish(),
  }
}
