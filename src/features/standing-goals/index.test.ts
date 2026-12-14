import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { openTestDb } from '../../lib/db'
import { removeTempDir } from '../../lib/test-temp'
import { makeMatterStore } from '../../adapters/store/matters-store'
import { createModules } from '../../daemon/modules/container'
import { standingGoalsFeature } from './index'
import { STANDING_GOALS_CONFIG, standingGoalsEnabled } from './config'

it('registers no goal timer without config and cancels it when the switch goes off', async () => {
  const state = mkdtempSync(join(tmpdir(),'goal-config-'))
  const db = openTestDb()
  let modules: ReturnType<typeof createModules> | undefined
  let changed = () => {}
  vi.useFakeTimers()
  const schedule = vi.fn((fn: () => void, ms: number) => setInterval(fn,ms))
  try {
    const feature = standingGoalsFeature({
      needs:['internal-api'], intervalMs:100,
      options:()=>({
        db, matters:makeMatterStore(db), owner:()=>null, projects:()=>[], resolveProject:()=>'/fixture',
        enabled:()=>standingGoalsEnabled(state), idle:async()=>true, driver:()=>undefined,
      }),
      watchConfig(sync) { changed = sync; return () => {} },
      reply:()=>async()=>{},
    })
    modules = createModules([{name:'internal-api',init:()=>({mount(){}})},feature],{
      log() {},
      timers:{setInterval:schedule,clearInterval:handle=>clearInterval(handle as ReturnType<typeof setInterval>)},
    })
    await modules.start()
    expect(schedule).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
    writeFileSync(join(state,STANDING_GOALS_CONFIG),'{"enabled":true}')
    changed()
    expect(schedule).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(1)
    writeFileSync(join(state,STANDING_GOALS_CONFIG),'{"enabled":false}')
    changed()
    expect(vi.getTimerCount()).toBe(0)
    await modules.stopAll()
    writeFileSync(join(state,STANDING_GOALS_CONFIG),'{"enabled":true}')
    changed()
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    await modules?.stopAll()
    vi.useRealTimers()
    db.close()
    removeTempDir(state)
  }
})
