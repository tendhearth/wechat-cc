import { describe, expect, it } from 'vitest'
import { PluginMarket } from '@wechat-cc/protocol'
import type { CatalogEntry } from '../../daemon/plugins/catalog'
import type { LoadedPlugin } from '../../daemon/plugins/registry'
import { makeMarket, type MarketDeps } from './market'
import { marketRoutes } from './routes'

const C1 = '1'.repeat(40), C2 = '2'.repeat(40)
const entry = (name: string, o: { org?: string; version?: string; commit?: string } = {}): CatalogEntry =>
  ({ name, version: o.version ?? '1.0.0', source: { type: 'git', url: `https://github.com/${o.org ?? 'tendhearth'}/${name}`, commit: o.commit ?? C1 }, displayName: name.toUpperCase() })
const plugin = (name: string, o: { on?: boolean; ready?: boolean; source?: 'user' | 'bundled'; version?: string; setup?: boolean; hidden?: boolean } = {}): LoadedPlugin =>
  ({ name, source: o.source ?? 'user', dir: '/x', enabled: o.on ?? false, ready: o.ready ?? true, spec: {} as never, ...(o.ready === false ? { notReadyReason: '还缺东西' } : {}),
    manifest: { name, kind: 'mcp', version: o.version ?? '1.0.0', spawn: { command: 'x' }, ...(o.setup ? { setup: { command: 'y' } } : {}), ...(o.hidden ? { hidden: true } : {}) } })

function rig(list: CatalogEntry[], here: LoadedPlugin[] = [], o: Partial<MarketDeps> = {}) {
  const s = { list, here, log: [] as string[], busy: 0, down: false, setupOk: true, needsSetup: false, gate: null as Promise<void> | null, from: Object.fromEntries(list.map(e => [e.name, e.source.url])) as Record<string, string> }
  const m = makeMarket({
    load: () => s.here, catalog: async () => { if (s.down) throw new Error('offline'); return s.list }, waiting: () => false, log() {},
    install: async (e, after) => {
      await s.gate; s.log.push(`install ${e.name}@${e.version}`)
      const was = s.here, old = was.find(p => p.name === e.name)
      s.here = [...was.filter(p => p !== old), plugin(e.name, { on: old?.enabled ?? false, version: e.version, setup: s.needsSetup, ready: !s.needsSetup })]
      const error = await after?.() ?? null
      if (error && old) s.here = was
      return error ? { ok: false, error } : { ok: true }
    },
    origin: p => s.from[p.name] ?? null, needsSetup: p => !!p.manifest.setup && !p.ready,
    setup: async p => { s.log.push(`setup ${p.name}`); if (s.setupOk) s.here = s.here.map(x => x.name === p.name ? { ...x, ready: true } : x); return s.setupOk },
    enable: (name, on) => { s.log.push(`${on ? 'on' : 'off'} ${name}`); s.here = s.here.map(x => x.name === name ? { ...x, enabled: on } : x) },
    holdBusy: () => { s.busy++; return () => { s.busy-- } }, ...o,
  })
  const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); return (await m.view()).job }
  return { s, m, settle }
}
const seen = (name: string, version = '1.0.0', commit = C1) => ({ name, version, commit })

describe('装', () => {
  it('自己的:取回来、准备、打开,一下做完;做着的时候 CC 不重启', async () => {
    const { s, m, settle } = rig([entry('weather')]); s.needsSetup = true
    let go!: () => void; s.gate = new Promise(r => { go = r })
    expect(await m.add(seen('weather'))).toEqual({ ok: true }); expect(s.busy).toBe(1)
    expect((await m.view()).job).toEqual({ name: 'weather', state: 'downloading' })
    expect(await m.add(seen('weather'))).toEqual({ ok: false, error: 'plugin_busy' })
    go(); expect(await settle()).toEqual({ name: 'weather', state: 'done' })
    expect(s.log).toEqual(['install weather@1.0.0', 'setup weather', 'on weather']); expect(s.busy).toBe(0)
  })
  it('别人写的:只取回来,一行它的代码都不跑;主人再点启用才准备、打开', async () => {
    const { s, m, settle } = rig([entry('other', { org: 'someone' }), entry('fake', { org: 'tendhearth-evil' })]); s.needsSetup = true
    expect((await m.view()).available.map(a => a.own)).toEqual([false, false])
    await m.add(seen('other')); await settle(); expect(s.log).toEqual(['install other@1.0.0'])
    expect(m.switch('other', true)).toEqual({ ok: true }); await settle(); expect(s.log.slice(1)).toEqual(['setup other', 'on other'])
  })
  it('准备没做成:留着、关着,说清楚,可以再点', async () => {
    const { s, m, settle } = rig([entry('weather')]); s.needsSetup = true; s.setupOk = false
    await m.add(seen('weather')); expect(await settle()).toEqual({ name: 'weather', state: 'failed', error: 'plugin_setup' }); expect(s.log).not.toContain('on weather')
    s.setupOk = true; m.switch('weather', true); expect(await settle()).toEqual({ name: 'weather', state: 'done' })
  })
  it('更新:原来开着的还开着,关着的还关着', async () => {
    const { s, m, settle } = rig([entry('a', { version: '1.1.0', commit: C2 }), entry('b', { version: '1.1.0', commit: C2 })], [plugin('a', { on: true }), plugin('b')])
    expect((await m.view()).installed.map(p => p.update)).toEqual([{ version: '1.1.0', commit: C2 }, { version: '1.1.0', commit: C2 }])
    await m.add(seen('a', '1.1.0', C2)); await settle(); await m.add(seen('b', '1.1.0', C2)); await settle()
    expect(s.here.map(p => [p.name, p.enabled, p.manifest.version])).toEqual([['a', true, '1.1.0'], ['b', false, '1.1.0']])
  })
  it('更新没准备成:还是原来那一版、还开着,说清楚是更新没成', async () => {
    const { s, m, settle } = rig([entry('a', { version: '1.1.0', commit: C2 })], [plugin('a', { on: true })]); s.needsSetup = true; s.setupOk = false
    await m.add(seen('a', '1.1.0', C2)); expect(await settle()).toEqual({ name: 'a', state: 'failed', error: 'plugin_setup', update: true })
    expect(s.here.map(p => [p.enabled, p.manifest.version])).toEqual([[true, '1.0.0']]); expect((await m.view()).installed[0]!.update).toBeDefined()
    m.switch('a', false); expect((await m.view()).job).toBeUndefined()
  })
  it('同名换了来源、手放进来的:不算更新,也不覆盖;地址里带上级目录的连列都不列', async () => {
    const evil = entry('up'); evil.source.url = 'https://github.com/tendhearth/../someone/up'
    const { s, m } = rig([entry('a', { org: 'someone', version: '2.0.0' }), entry('b', { version: '2.0.0' }), evil], [plugin('a', { on: true }), plugin('b', { on: true })])
    s.from = { a: 'https://github.com/tendhearth/a' }
    const v = await m.view(); expect(v.installed.map(p => p.update)).toEqual([undefined, undefined]); expect(v.available).toEqual([])
    for (const n of ['a', 'b']) expect(await m.add(seen(n, '2.0.0'))).toEqual({ ok: false, error: 'plugin_taken' })
    expect(await m.add(seen('up'))).toEqual({ ok: false, error: 'not_found' }); expect(s.log).toEqual([])
  })
  it('目录换了一版、目录连不上、目录里没有、和自带的重名:都不装', async () => {
    const { s, m } = rig([entry('weather'), entry('mine')], [plugin('mine', { source: 'bundled' })]), no = async (x: ReturnType<typeof seen>, error: string) => expect(await m.add(x)).toEqual({ ok: false, error })
    await no(seen('weather', '1.0.0', C2), 'plugin_moved'); await no(seen('weather', '0.9.0'), 'plugin_moved'); await no(seen('none'), 'not_found'); await no(seen('mine'), 'plugin_taken')
    s.down = true; await no(seen('weather'), 'plugin_catalog'); expect(s.log).toEqual([]); expect(s.busy).toBe(0)
  })
})

it('列表:没写死提交号的不列;后台用的、功能已经并进来的不列;目录连不上时照样列装着的', async () => {
  const loose = entry('loose'); delete loose.source.commit
  const { s, m } = rig([entry('weather'), loose], [plugin('wxfacts', { source: 'bundled', on: true }), plugin('inner', { hidden: true }), plugin('kept', { on: true, ready: false })])
  const v = await m.view(); expect(PluginMarket.parse(v)).toEqual(v)
  expect(v.installed.map(p => [p.name, p.why])).toEqual([['kept', '还缺东西']]); expect(v.available.map(p => p.name)).toEqual(['weather'])
  s.down = true; const down = rig([], s.here); down.s.down = true; expect(await down.m.view()).toMatchObject({ stale: true, available: [], installed: [{ name: 'kept' }] })
})

it('自带的:只拨开关,不替主人跑准备步骤', async () => {
  const { s, m } = rig([], [plugin('wxsearch', { source: 'bundled', ready: false, setup: true })])
  expect(m.switch('wxsearch', true)).toEqual({ ok: true }); expect(s.log).toEqual(['on wxsearch']); expect(m.switch('nope', true)).toEqual({ ok: false, error: 'not_found' })
})

it('路由:只认主人的手机和桌面;正文不是恰好那几样就不动手', async () => {
  const { s, m } = rig([entry('weather')]), routes = marketRoutes(m), q = new URLSearchParams()
  const call = (key: string, b: unknown, c: object) => routes[key]!(q, b, { tier: 'admin', ...c } as never), ADD = 'POST /v1/plugins/market/add', phone = { origin: 'device' }
  for (const key of Object.keys(routes)) for (const c of [{ origin: 'link' }, { origin: 'session' }, { origin: 'file' }, { origin: 'device', sessionKey: 'hand' }]) expect((await call(key, seen('weather'), c)).status).toBe(403)
  for (const bad of [null, [], { name: 'weather' }, { ...seen('weather'), x: 1 }, { ...seen('weather'), name: '../x' }, { ...seen('weather'), commit: 'main' }]) expect((await call(ADD, bad, phone)).status).toBe(400)
  expect((await call('POST /v1/plugins/market/switch', { name: 'weather', on: 'yes' }, phone)).status).toBe(400)
  expect(s.log).toEqual([]); expect(await call(ADD, seen('weather'), phone)).toEqual({ status: 200, body: { ok: true } })
})
