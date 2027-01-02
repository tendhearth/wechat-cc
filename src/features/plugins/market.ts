/**
 * 插件:装着哪些、能装哪些、装 / 更新 / 开关。装要几分钟,收下就回,进度在列表里看;一次只做一件。
 * Tendhearth 自己的点一下就装好、开着;别人写的只取回来、关着,主人再点一次启用才第一次跑它的代码。
 * 哪些算自己的由这里按来源地址认,目录里怎么写都不算数。开关和换版要重启才生效:等 CC 空下来它自己会重启一次。
 */
import type { PluginMarketT, PluginJobT } from '@wechat-cc/protocol'
import type { CatalogEntry } from '../../daemon/plugins/catalog'
import { cleanSource } from '../../daemon/plugins/install'
import { cmpVersion, RETIRED_PLUGINS, type LoadedPlugin } from '../../daemon/plugins/registry'

const CATALOG_MS = 10 * 60_000
const OWN = 'https://github.com/tendhearth/'

export interface MarketDeps {
  load(): LoadedPlugin[]
  catalog(): Promise<CatalogEntry[]>
  /** after 在换上以后跑;它回错误 ⇒ 更新的换回旧版。 */
  install(e: CatalogEntry, after: (() => Promise<string | null>) | undefined): Promise<{ ok: true } | { ok: false; error: string }>
  /** 从目录装的:装的时候的来源;不是 ⇒ null。 */
  origin(p: LoadedPlugin): string | null
  needsSetup(p: LoadedPlugin): boolean
  setup(p: LoadedPlugin): Promise<boolean>
  enable(name: string, on: boolean): void
  /** 和开机时接上的不一样了。 */
  waiting(): boolean
  holdBusy(label: string): () => void
  log(line: string): void
  now?: () => number
}
export type MarketAct = { ok: true } | { ok: false; error: string }

const own = (e: CatalogEntry) => e.source.url.startsWith(OWN)

export function makeMarket(d: MarketDeps) {
  const now = d.now ?? Date.now
  let got: CatalogEntry[] = [], at = 0, failed = false, job: PluginJobT | undefined
  const shown = () => d.load().filter(p => !p.manifest.hidden && !RETIRED_PLUGINS.has(p.name))
  const catalog = async (fresh = false) => {
    if (fresh || !at || now() - at > CATALOG_MS) try {
      // 没写死提交号的不给一键装:说不准装进来的是哪一份
      got = (await d.catalog()).filter(e => e.source.commit && cleanSource(e.source.url)); at = now(); failed = false
    } catch (e) { failed = true; d.log(`catalog: ${e instanceof Error ? e.message : String(e)}`) }
    return got
  }
  /** 准备好、打开。准备没做成 ⇒ 留着、关着,主人可以再点。 */
  const turnOn = async (name: string, step: (s: PluginJobT['state']) => void): Promise<string | null> => {
    let p = d.load().find(x => x.name === name)
    if (!p) return 'not_found'
    if (d.needsSetup(p)) {
      step('setting_up')
      if (!await d.setup(p)) return 'plugin_setup'
      p = d.load().find(x => x.name === name)
    }
    if (!p?.ready) return 'plugin_not_ready'
    d.enable(name, true)
    return null
  }
  const start = (name: string, first: PluginJobT['state'], update: boolean, run: (step: (s: PluginJobT['state']) => void) => Promise<string | null>): MarketAct => {
    if (job && job.state !== 'done' && job.state !== 'failed') return { ok: false, error: 'plugin_busy' }
    const mine: PluginJobT = job = { name, state: first, ...(update ? { update: true as const } : {}) }, release = d.holdBusy('plugin')
    void (async () => {
      let error: string | null
      try { error = await run(s => { mine.state = s }) } catch (e) { d.log(`${name}: ${e instanceof Error ? e.message : String(e)}`); error = 'plugin_failed' }
      if (error) { mine.error = error; mine.state = 'failed' } else mine.state = 'done'
      d.log(`${name}: ${error ?? 'done'}`)
      release()
    })()
    return { ok: true }
  }

  return {
    async view(): Promise<PluginMarketT> {
      const list = await catalog(), installed = shown(), names = new Set(d.load().map(p => p.name)), by = new Map(list.map(e => [e.name, e]))
      const newer = (p: LoadedPlugin) => { const e = by.get(p.name); return e && p.source === 'user' && d.origin(p) === e.source.url && cmpVersion(e.version, p.manifest.version ?? '0') === 1 ? e : undefined }
      const pick = (e: CatalogEntry) => ({ version: e.version, commit: e.source.commit! })
      return {
        ok: true, waiting: d.waiting(), ...(job ? { job } : {}), ...(failed ? { stale: true as const } : {}),
        installed: installed.map(p => {
          const up = newer(p)
          return { name: p.name, title: p.manifest.displayName ?? p.name, about: p.manifest.description ?? '', version: p.manifest.version ?? '', on: p.enabled, ready: p.ready,
            ...(p.enabled && !p.ready && p.notReadyReason ? { why: p.notReadyReason } : {}), ...(up ? { update: pick(up) } : {}) }
        }),
        available: list.filter(e => !names.has(e.name)).map(e => ({ name: e.name, title: e.displayName ?? e.name, about: e.description ?? '', author: e.author ?? '', from: e.source.url, own: own(e), ...pick(e) })),
      }
    },
    /** seen:主人看到的那一版。目录这会儿写的不是它 ⇒ 不装,让主人重看。 */
    async add(seen: { name: string; version: string; commit: string }): Promise<MarketAct> {
      const e = (await catalog(true)).find(x => x.name === seen.name)
      if (failed) return { ok: false, error: 'plugin_catalog' }
      if (!e) return { ok: false, error: 'not_found' }
      if (e.version !== seen.version || e.source.commit !== seen.commit) return { ok: false, error: 'plugin_moved' }
      const was = d.load().find(p => p.name === e.name)
      // 同名的是自带的、手放的、从别处装的:不覆盖,信任不跟着名字走
      if (was && (was.source === 'bundled' || d.origin(was) !== e.source.url)) return { ok: false, error: 'plugin_taken' }
      return start(e.name, 'downloading', !!was, async step => {
        // 更新:原来开着就先把新版准备好再算数,关着就还关着。新装:自己的接着准备、打开
        const r = await d.install(e, (was ? was.enabled : own(e)) ? () => turnOn(e.name, step) : undefined)
        return r.ok ? null : r.error
      })
    },
    switch(name: string, on: boolean): MarketAct {
      const p = shown().find(x => x.name === name)
      if (!p) return { ok: false, error: 'not_found' }
      if (job?.name === name && job.state !== 'done' && job.state !== 'failed') return { ok: false, error: 'plugin_busy' }
      // 自带的那些:准备步骤可能要动微信,不替主人跑,只拨开关
      if (on && p.source === 'user') return start(name, 'setting_up', false, step => turnOn(name, step))
      d.enable(name, on)
      if (job?.name === name) job = undefined
      return { ok: true }
    },
  }
}
export type Market = ReturnType<typeof makeMarket>
