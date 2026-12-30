import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { prepareDeskNativeQA, prepareMotionNativeQA } from './prepare-cc-motion-native-qa.mjs'
import { createQAApi, createQAInvoke, createQAClock, captureQAObservation } from '../art/cc-v1/native-motion-qa/qa-bridge.mjs'
import * as qaBridge from '../art/cc-v1/native-motion-qa/qa-bridge.mjs'

it('stages the original dashboard and model client with a synthetic IPC boundary', () => {
  const destination = mkdtempSync(join(tmpdir(), 'cc-desk-qa-test-'))
  try {
    prepareDeskNativeQA({ destination })
    // 小岛那一页(island.html)和主窗口用的是同一份分发目录:原样进去,只有 ipc.js 被换掉。
    for (const name of ['index.html', 'api.js', 'main.js', 'modules/task-entry.js', 'island.html', 'island/island.js', 'island/island-host.js', 'island/island-app.js', 'island/island.css']) {
      const original = readFileSync(new URL('../src/' + name, import.meta.url))
      expect(readFileSync(join(destination, name)).equals(original), name).toBe(true)
    }
    const ipc = readFileSync(join(destination, 'ipc.js'), 'utf8')
    expect(ipc).toContain('export function formatInvokeError')
    expect(ipc).not.toContain('__TAURI__')
  } finally { rmSync(destination, { recursive: true, force: true }) }
})

it('answers only the local synthetic model write and fails the first options read', async () => {
  vi.stubGlobal('window', {})
  try {
    const { invoke } = await import('../art/cc-v1/native-motion-qa/desk-ipc.mjs')
    await expect(invoke('daemon_request', { method: 'GET', path: '/v1/workbench/entry-options' })).rejects.toThrow('outage')
    await expect(invoke('daemon_request', { method: 'GET', path: '/v1/workbench/entry-options' })).resolves.toMatchObject({ defaultProviderId: 'codex' })
    await expect(invoke('daemon_request', { method: 'POST', path: '/v1/matter/create', body: '{}' })).rejects.toThrow('unavailable')
    await expect(invoke('daemon_request', { method: 'GET', path: 'https://example.invalid/v1/model' })).rejects.toThrow('origin')
    await expect(invoke('daemon_request', { method: 'POST', path: '/v1/assignments', body: '{"job":"tasks","provider":"agy"}' })).rejects.toThrow('unavailable')
    await expect(invoke('daemon_request', { method: 'POST', path: '/v1/assignments', body: '{"job":"chat","provider":"agy","model":"gemini-4-hydrogen-medium"}' })).resolves.toMatchObject({ ok: true })
    await expect(invoke('daemon_request', { method: 'GET', path: '/v1/assignments' })).resolves.toMatchObject({ rows: [{ id: 'chat', ownModel: 'gemini-4-hydrogen-medium' }] })
  } finally { vi.unstubAllGlobals() }
})

// 小岛真窗口验收用的两条假路由(终端主题、跳回终端)。真的后台请求在 QA 包的宿主那一侧是关死的,页面只到得了这里。
it('serves the island a canned terminal topic with the daemon long-poll contract, and records focus requests without focusing anything', async () => {
  const stub: Record<string, any> = {}
  vi.stubGlobal('window', stub)
  // 这份模块的状态挂在它自己身上:重新装一份,和上面那条用例互不相干。
  vi.resetModules()
  try {
    const { invoke } = await import('../art/cc-v1/native-motion-qa/desk-ipc.mjs')
    const topic = (query: string) => invoke('daemon_request', { method: 'GET', path: '/v1/subscribe/terminal' + query }) as Promise<any>
    const first = await topic('?wait_ms=0')
    expect(first.cursor).toBe(1)
    expect(first.sessions.map((row: any) => [row.session_id, row.status])).toEqual([['qa-island-wait', 'waiting'], ['qa-island-run', 'running']])
    expect(first.sessions[0]).toMatchObject({ pending: { tool: 'Bash', summary: 'bun run qa-island-probe' }, can_focus: true, origin_agent: null })
    // 合成数据:会话号、项目、目录、电脑名、终端 app 都不是真的。
    for (const row of first.sessions) {
      expect([row.session_id, row.project, row.cwd, row.machine].every((value: string) => /^\/?qa(?:\b|[-/])/.test(value)), JSON.stringify(row)).toBe(true)
      expect(typeof row.last_event_at).toBe('number')
    }
    expect(first.sessions[0].terminal_app).toBe('qa.island.no-such-terminal')
    expect(stub.__ccDeskQAIsland.command).toBe('bun run qa-island-probe')
    expect(stub.__ccDeskQAIsland.receipt()).toEqual({ cursor: 1, reads: 1, focus: [], sessions: ['qa-island-wait', 'qa-island-run'] })
    // 没变:挂满 wait_ms 才回,原样回来。
    const started = Date.now()
    expect((await topic('?since=1&wait_ms=150')).cursor).toBe(1)
    expect(Date.now() - started).toBeGreaterThanOrEqual(120)
    // 旧的 cursor、不带 since:马上回。
    const quick = Date.now()
    await topic('?since=0&wait_ms=5000'); await topic('?wait_ms=5000')
    expect(Date.now() - quick).toBeLessThan(1000)
    // 变了:挂着的那一次立刻带着新的一份回来。
    const waiting = topic('?since=1&wait_ms=5000')
    stub.__ccDeskQAIsland.setSessions([{ ...first.sessions[1], status: 'idle' }])
    expect(await waiting).toMatchObject({ cursor: 2, sessions: [{ session_id: 'qa-island-run', status: 'idle' }] })
    for (const bad of [null, {}, [null], ['row'], [[]], Array.from({ length: 31 }, () => ({}))]) expect(() => stub.__ccDeskQAIsland.setSessions(bad)).toThrow('Invalid QA island sessions')
    expect(stub.__ccDeskQAIsland.receipt().cursor).toBe(2)

    const focus = (body: string, path = '/v1/cli/focus') => invoke('daemon_request', { method: 'POST', path, body })
    stub.__ccDeskQAIsland.setSessions(first.sessions)
    await expect(focus('{"session_id":"qa-island-wait"}')).resolves.toEqual({ ok: true, method: 'select' })
    await expect(focus('{"session_id":"qa-island-run"}')).resolves.toEqual({ ok: false, method: 'none', reason: 'not_found' })
    await expect(focus('{"session_id":7}')).rejects.toThrow('unavailable')
    await expect(focus('{"session_id":"qa-island-wait"}', '/v1/cli/focus?force=1')).rejects.toThrow('unavailable')
    expect(stub.__ccDeskQAIsland.receipt().focus).toEqual([{ session_id: 'qa-island-wait' }, { session_id: 'qa-island-run' }])
    // 别的写操作照旧一律拒绝。
    for (const path of ['/v1/cli/session-reply', '/v1/cli/prompt', '/v1/subscribe/terminal']) await expect(focus('{"session_id":"qa-island-wait"}', path)).rejects.toThrow('unavailable')
  } finally { vi.unstubAllGlobals() }
})

function lifeClock(now:()=>number){
  const create=(qaBridge as any).createQALifeClock
  expect(typeof create,'native QA can advance eligibility while retaining real sprite timers').toBe('function')
  return create(now)
}

it('advances only the isolated monotonic eligibility clock and keeps real frame clocks and randomness intact',()=>{
  const host={performance:performance.now,wall:Date.now,random:Math.random,schedule:setTimeout,cancel:clearTimeout}
  let time=123
  const clock=lifeClock(()=>time)
  expect(clock.now()).toBe(123);expect(clock.offset()).toBe(0)
  expect([clock.random(),clock.random()]).toEqual([0,0])
  time=456;expect(clock.now()).toBe(456)
  clock.setOffset(75_000);expect(clock.now()).toBe(75_456)
  expect({performance:performance.now,wall:Date.now,random:Math.random,schedule:setTimeout,cancel:clearTimeout}).toEqual(host)
})

it('rejects backwards, nonfinite and unbounded native eligibility offsets without changing the accepted value',()=>{
  const clock=lifeClock(()=>1000)
  clock.setOffset(75_000);clock.setOffset(75_000)
  for(const value of [-1,74_999,NaN,Infinity,'1800000',14_400_001]){
    expect(()=>clock.setOffset(value)).toThrow('clock')
    expect(clock.offset()).toBe(75_000);expect(clock.now()).toBe(76_000)
  }
  clock.setOffset(14_400_000);expect(clock.now()).toBe(14_401_000)
})

it('forwards bounded companion motion controls but never arbitrary window or backend commands',async()=>{
 const calls:unknown[]=[]
 const invoke=createQAInvoke(async(command:string,args:unknown)=>{calls.push({command,args});return command==='companion_motion_context'?{token:7,minOffset:-48,maxOffset:48}:null})
 expect(await invoke('companion_motion_context')).toEqual({token:7,minOffset:-48,maxOffset:48})
 await invoke('step_companion_motion',{token:7,offset:-24});await invoke('stop_companion_motion')
 expect(calls).toHaveLength(3)
 for(const name of ['move_other_window','wechat_cli_json','daemon_request'])await expect(invoke(name)).rejects.toThrow(/blocked/)
 expect(calls).toHaveLength(3)
})

describe('isolated native motion QA', () => {
  it('serves only synthetic presence/pet facts and rejects every other backend request', async () => {
    const api = createQAApi()
    expect((await api.invokeApi('GET', '/v1/companion/presence')).presence).toBe('ok')
    api.setScenario('away')
    expect((await api.invokeApi('GET', '/v1/companion/presence')).presence).toBe('down')
    await expect(api.invokeApi('GET', '/v1/workbench')).rejects.toThrow('blocked')
    await expect(api.invokeApi('POST', '/v1/companion/pet')).rejects.toThrow('blocked')
    expect(() => api.setScenario('unknown')).toThrow('scenario')
    api.setScenario('completed')
    expect((await api.invokeApi('GET', '/v1/companion/pet')).last_done_at).toEqual(expect.any(String))
  })

  it('serves the presence topic the companion subscribes to: same synthetic facts, cursor moves only on a scenario change', async () => {
    const api = createQAApi()
    const first = await api.invokeApi('GET', '/v1/subscribe/presence?wait_ms=0')
    expect(first).toMatchObject({ presence: { presence: 'ok' }, pet: { turn: { phase: 'idle' } } })
    // Unchanged facts with no wait come straight back with the same cursor.
    expect((await api.invokeApi('GET', `/v1/subscribe/presence?since=${first.cursor}&wait_ms=0`)).cursor).toBe(first.cursor)
    const held = api.invokeApi('GET', `/v1/subscribe/presence?since=${first.cursor}&wait_ms=20000`)
    api.setScenario('permission')
    const next = await held
    expect(next.cursor).toBe(first.cursor + 1)
    expect(next.pet.pending_permissions).toHaveLength(1)
    await expect(api.invokeApi('POST', '/v1/subscribe/presence')).rejects.toThrow('blocked')
  })

  it('simulates a suspended wall clock without changing the host clock', () => {
    const hostNow = Date.now
    const clock = createQAClock(() => 1000)
    expect(clock.now()).toBe(1000)
    clock.setOffset(2 * 60 * 60_000)
    expect(clock.now()).toBe(7_201_000)
    expect(Date.now).toBe(hostNow)
  })

  it('rejects unbounded or invalid simulated clock offsets', () => {
    const clock = createQAClock(() => 1000)
    for (const value of [-1, NaN, Infinity, '7200000', 24 * 60 * 60_000]) expect(() => clock.setOffset(value)).toThrow('clock')
    expect(clock.now()).toBe(1000)
  })

  it('does not mistake a computed expired deadline for applied quiet-off controls', () => {
    const observation = captureQAObservation({ behavior: 'done' }, false, { getAttribute: () => 'true', textContent: '恢复动作' })
    expect(observation).toMatchObject({ behavior: 'done', quiet: false, quietPressed: 'true', quietAction: '恢复动作', quietOffApplied: false })
  })

  it('requires both the actual applied quiet-off control and expired preference', () => {
    const control = { getAttribute: () => 'false', textContent: '安静一小时' }
    expect(captureQAObservation({ behavior: 'idle' }, false, control).quietOffApplied).toBe(true)
    expect(captureQAObservation({ behavior: 'idle' }, true, control).quietOffApplied).toBe(false)
    expect(captureQAObservation({ behavior: 'idle' }, false, null).quietOffApplied).toBe(false)
  })

  it('allows only trusted native window controls and never forwards operator/backend commands', async () => {
    const calls: string[] = []
    const invoke = createQAInvoke(async (command: string) => { calls.push(command); return true })
    await invoke('reset_companion_position', {})
    expect(calls).toEqual(['reset_companion_position'])
    await expect(invoke('workbench_api', {})).rejects.toThrow('blocked')
    await expect(invoke('wechat_cli_json', {})).rejects.toThrow('blocked')
    expect(await invoke('pet_permission_resolve', {})).toBe(false)
    expect(calls).toEqual(['reset_companion_position'])
  })

  it('preserves the native drag origin and forwards only scoped movement and finish controls', async () => {
    const moved: unknown[] = []
    const invoke = createQAInvoke(async (command: string, args: unknown) => {
      if (command === 'start_companion_drag') return { x: 1000, y: 500 }
      moved.push([command, args]); return null
    })
    expect(await invoke('start_companion_drag')).toEqual({ x: 1000, y: 500 })
    await invoke('move_companion_window', { x: 920, y: 460 })
    await invoke('finish_companion_drag')
    expect(moved).toEqual([['move_companion_window', { x: 920, y: 460 }], ['finish_companion_drag', {}]])
    await expect(invoke('wechat_cli_json', {})).rejects.toThrow('blocked')
  })

  it('records a native acknowledgement only after the real command settles', async () => {
    let complete!: (value: unknown) => void
    const receipts: unknown[] = []
    const invoke = createQAInvoke(() => new Promise(resolve => { complete = resolve }), () => {}, value => { receipts.push(value) })
    const pending = invoke('finish_companion_drag')
    expect(receipts).toEqual([])
    complete(null); await pending
    expect(receipts).toEqual([{ command: 'finish_companion_drag', ok: true }])
    await expect(invoke('wechat_cli_json')).rejects.toThrow('blocked')
    expect(receipts).toHaveLength(1)
  })

  it('stages real UI code with isolated boundaries and excludes private boards and unfinished art', () => {
    const temporary = mkdtempSync(join(tmpdir(), 'cc-motion-native-qa-'))
    const source = join(temporary, 'source'), destination = join(temporary, 'dist')
    const put = (path: string, text: string) => { const parts = path.split('/'); parts.pop(); mkdirSync(join(source, ...parts), { recursive: true }); writeFileSync(join(source, path), text) }
    try {
      put('companion-window.js', 'let storage = null; try { storage = window.localStorage } catch {}\nconst pet=await createPet(root,{life:true,})')
      put('companion-window.html', '<main>real companion fixture</main>')
      put('ui.test.js', 'fixture test code')
      put('ui.test.mjs', 'fixture test code')
      put('api.js', 'unsafe original API boundary')
      put('ipc.js', 'unsafe original native boundary')
      for(const path of ['pet/pet.js','pet/life/life-director.js','pet/renderer/sprite-renderer.js'])put(path,`unchanged player fixture: ${path}`)
      put('assets/pet/cc-v1/manifest.json', '\uFEFF' + JSON.stringify({ assets: { 'canonical/lit/front.png': {} } }))
      put('assets/pet/cc-v1/canonical/lit/front.png', 'accepted fixture bytes')
      put('assets/pet/cc-v1/motion/lit/unfinished.png', 'unfinished fixture bytes')
      put('assets/pet/cc-v1/CC_MASTER_V1.png', 'private fixture marker')
      put('assets/pet/cc-v1/CC_DESIGN_SHEET_V1.png', 'private fixture marker')
      prepareMotionNativeQA({ source, destination })
      expect(readFileSync(join(destination, 'companion-window.html'), 'utf8')).toBe('<main>real companion fixture</main>')
      expect(readFileSync(join(destination, 'companion-window.js'), 'utf8')).not.toContain('window.localStorage')
      expect(readFileSync(join(source, 'companion-window.js'), 'utf8')).toContain('window.localStorage')
      expect(readFileSync(join(destination, 'assets/pet/cc-v1/canonical/lit/front.png'), 'utf8')).toBe('accepted fixture bytes')
      for (const path of ['CC_MASTER_V1.png', 'CC_DESIGN_SHEET_V1.png', 'motion/lit/unfinished.png']) expect(existsSync(join(destination, 'assets/pet/cc-v1', path))).toBe(false)
      expect(existsSync(join(destination, 'ui.test.js'))).toBe(false)
      expect(existsSync(join(destination, 'ui.test.mjs'))).toBe(false)
      expect(readFileSync(join(destination, 'api.js'), 'utf8')).not.toContain('unsafe original')
      expect(readFileSync(join(destination, 'api.js'), 'utf8')).not.toContain('visibilitychange')
      expect(readFileSync(join(destination, 'api.js'), 'utf8')).toContain('cc-motion-qa-refresh')
      expect(readFileSync(join(destination, 'companion-window.js'), 'utf8')).toContain('feed.refresh().then(() => reportQAState())')
      expect(readFileSync(join(destination, 'companion-window.js'), 'utf8')).toContain('window.__ccMotionQAControl = { pet, stopPolling:')
      expect(readFileSync(join(destination,'companion-window.js'),'utf8')).toContain('life:true,random:qaLifeClock.random,monotonicNow:qaLifeClock.now,')
      expect(readFileSync(join(destination,'companion-window.js'),'utf8')).toContain('setLifeClockOffset:qaLifeClock.setOffset')
      expect(readFileSync(join(source,'companion-window.js'),'utf8')).not.toContain('qaLifeClock')
      for(const path of ['pet/pet.js','pet/life/life-director.js','pet/renderer/sprite-renderer.js'])expect(readFileSync(join(destination,path))).toEqual(readFileSync(join(source,path)))
      expect(readFileSync(join(source, 'companion-window.js'), 'utf8')).not.toContain('__ccMotionQAControl')
      expect(readFileSync(join(destination, 'api.js'), 'utf8')).toContain('Date.now = qaClock.now')
      expect(readFileSync(join(source, 'companion-window.js'), 'utf8')).not.toContain('qaClock')
      expect(readFileSync(join(destination, 'ipc.js'), 'utf8')).not.toContain('unsafe original')
    } finally { rmSync(temporary, { recursive: true, force: true }) }
  })

  for(const count of [0,2])it(`preserves existing staged output if the native life options anchor appears ${count} times`,()=>{
    const temporary=mkdtempSync(join(tmpdir(),'cc-motion-qa-anchor-'))
    const source=join(temporary,'source'),destination=join(temporary,'dist')
    try{
      mkdirSync(join(source,'assets/pet/cc-v1'),{recursive:true});mkdirSync(destination)
      writeFileSync(join(source,'assets/pet/cc-v1/manifest.json'),JSON.stringify({assets:{}}))
      writeFileSync(join(source,'companion-window.js'),`storage = window.localStorage; ${'life:true,'.repeat(count)}`)
      writeFileSync(join(destination,'keep.txt'),'preserve existing staged fixture')
      expect(()=>prepareMotionNativeQA({source,destination})).toThrow('life options boundary')
      expect(readFileSync(join(destination,'keep.txt'),'utf8')).toBe('preserve existing staged fixture')
    }finally{rmSync(temporary,{recursive:true,force:true})}
  })
})

it('provides only synthetic task targets and retains them while disconnected for stale-target checks',async()=>{
 const api=createQAApi();api.setScenario('tasks')
 const body=await api.invokeApi('GET','/v1/companion/pet')
 expect(body.activities).toMatchObject([{taskId:'deadbeef',phase:'needs_input'},{taskId:'bbbb2222',phase:'working'}])
 api.setScenario('tasks-away');expect((await api.invokeApi('GET','/v1/companion/presence')).presence).toBe('down')
 expect((await api.invokeApi('GET','/v1/companion/pet')).activities).toEqual(body.activities)
 await expect(api.invokeApi('POST','/v1/workbench/deadbeef/reply')).rejects.toThrow('blocked')
})
it('native acknowledgements keep only validated complete task destinations',async()=>{
 const receipts:unknown[]=[];const invoke=createQAInvoke(async()=>null,()=>{},receipt=>receipts.push(receipt))
 await invoke('show_main_window',{page:'workbench',taskId:'deadbeef'})
 expect(receipts).toEqual([{command:'show_main_window',ok:true,destination:{page:'workbench',taskId:'deadbeef'}}])
 await invoke('show_main_window',{page:'workbench',taskId:'../secret',token:'private'})
 expect(receipts.at(-1)).toEqual({command:'show_main_window',ok:true})
})
