import { describe, expect, it } from 'vitest'
import { makeDemoBackend } from '../backend/demo'
import { availableLine, installedLine, pluginBusy, pluginJob, pluginNote } from './plugins'

const base = { waiting: false, installed: [{ name: 'weather', title: '天气', about: '', version: '1.0.0', on: true, ready: true }], available: [] }
describe('插件页', () => {
  it('一行说开没开、哪一版、有没有更新', () => {
    const p = base.installed[0]!
    expect(installedLine(p, 'zh-Hans')).toBe('开着 · 1.0.0'); expect(installedLine({ ...p, on: false }, 'zh-Hans')).toContain('关着')
    expect(installedLine({ ...p, ready: false, update: { version: '1.1.0', commit: 'a' } }, 'zh-Hans')).toMatch(/还没准备好 · 1\.0\.0 · 更新到 1\.1\.0/)
    expect(availableLine({ name: 'x', title: 'X', about: '', author: 'someone', from: '', own: false, version: '0.3.0', commit: '' }, 'zh-Hans')).toBe('someone 写的 · 0.3.0')
  })
  it('正在装的说到哪了,没成的说为什么;用的是插件给人看的名字', () => {
    const say = (state: 'downloading' | 'setting_up' | 'done' | 'failed', error?: string) => pluginJob({ ...base, job: { name: 'weather', state, ...(error ? { error } : {}) } }, 'zh-Hans')
    expect(pluginJob(base, 'zh-Hans')).toBeNull()
    expect([say('downloading'), say('setting_up'), say('done')]).toEqual(['正在下载「天气」…', '正在准备「天气」…', '「天气」弄好了。'])
    expect(say('failed', 'plugin_setup')).toContain('先关着'); expect(say('failed', 'plugin_mismatch')).toContain('没有装'); expect(say('failed', '没见过的')).toContain('没弄成')
    expect(pluginJob({ ...base, job: { name: 'weather', state: 'failed', error: 'plugin_setup', update: true } }, 'zh-Hans')).toContain('还是原来那一版')
    expect([pluginBusy({}), pluginBusy({ job: { name: 'x', state: 'setting_up' } }), pluginBusy({ job: { name: 'x', state: 'done' } })]).toEqual([false, true, false])
  })
  it('电脑回的每种错各有一句', () => { expect(['plugin_moved', 'plugin_taken', 'busy', 'plugin_catalog', 'x'].map(pluginNote)).toEqual(['plugins.moved', 'plugins.taken', 'plugins.busy', 'plugins.stale', 'plugins.notDone']) })
  it('演示:自己的装上就开着,别人的装上是关着的,更新以后不再提示', async () => {
    const d = makeDemoBackend(), on = async () => Object.fromEntries((await d.plugins()).installed.map(p => [p.name, p.on]))
    for (const p of (await d.plugins()).available) await d.pluginAdd(p)
    expect(await on()).toMatchObject({ recipes: true, trains: false }); await d.pluginSwitch('trains', true); expect(await on()).toMatchObject({ trains: true })
    await d.pluginAdd({ name: 'weather', version: '1.1.0', commit: '' }); const now = await d.plugins()
    expect(now.installed.find(p => p.name === 'weather')).toMatchObject({ version: '1.1.0' }); expect(now.installed.some(p => p.update)).toBe(false); expect(now.available).toEqual([]); expect(now.waiting).toBe(true)
  })
})
