import { execFileSync } from 'node:child_process'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { removeTempDir } from '../../lib/test-temp'
import type { CatalogEntry } from './catalog'
import { cleanSource, installPlugin, plainGit, pluginNote, recoverPlugins, type Git } from './install'
import { loadPlugins, pluginsStale, readEnabledMap, setPluginEnabled } from './registry'
import { needsSetup, runPluginSetup } from './setup'

const URL = 'https://example.invalid/weather'
describe('从目录取一个插件', () => {
  let base: string, repo: string, state: string
  const sh = (...a: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' }).trim()
  const publish = (version: string, name = 'weather', tag = true) => {
    writeFileSync(join(repo, 'wechat-cc.plugin.json'), JSON.stringify({ name, kind: 'mcp', version, spawn: { command: process.execPath }, setup: { command: process.execPath, args: ['-e', 'require("fs").writeFileSync(process.argv[1], "ok")', '${dataDir}/ready'] }, healthcheck: { requiresPaths: ['${dataDir}/ready'] } }))
    sh('add', '-A'); sh('commit', '-qm', version); if (tag) sh('tag', '-am', version, `${name}-v${version}`); return sh('rev-parse', 'HEAD')
  }
  // 真的 git,只把网址换成本机那个仓库
  const local: Git = args => new Promise((ok, no) => { try { ok(execFileSync('git', args.map(a => a === URL ? repo : a), { encoding: 'utf8', stdio: 'pipe' })) } catch (e) { no(e) } })
  const entry = (version: string, commit: string): CatalogEntry => ({ name: 'weather', version, source: { type: 'git', url: URL, commit } })
  const dir = () => join(state, 'plugins', 'weather'), load = () => loadPlugins({ stateDir: state })
  beforeEach(() => { base = mkdtempSync(join(tmpdir(), 'install-plugin-')); repo = join(base, 'repo'); state = join(base, 'state'); mkdirSync(repo); mkdirSync(state); execFileSync('git', ['init', '-q', repo]); sh('config', 'uploadpack.allowAnySHA1InWant', 'true') })
  afterEach(() => removeTempDir(base))

  const put = (version: string, commit: string, after?: () => Promise<string | null>) => installPlugin(entry(version, commit), state, { git: local, ...(after ? { after } : {}) })
  const left = () => readdirSync(state).filter(f => f.startsWith('plugin-incoming')).concat(existsSync(join(state, 'plugin-previous')) ? readdirSync(join(state, 'plugin-previous')) : [])

  it('取的是写死的那个提交;以前开过同名的也是关着的;更新整份换掉,插件存在数据目录里的还在', async () => {
    const one = publish('1.0.0'), two = publish('1.1.0')
    setPluginEnabled(state, 'weather', true)
    expect(await put('1.0.0', one)).toEqual({ ok: true })
    expect(load()).toMatchObject([{ name: 'weather', enabled: false, ready: false, manifest: { version: '1.0.0' } }]); expect(existsSync(join(dir(), '.git'))).toBe(false)
    expect(needsSetup(load()[0]!)).toBe(true); expect(await runPluginSetup(load()[0]!, state)).toBe(true); expect(load()[0]!.ready).toBe(true); expect(needsSetup(load()[0]!)).toBe(false)
    const off = load(); setPluginEnabled(state, 'weather', true); const on = load(); expect([pluginsStale(off, on), pluginsStale(on, load())]).toEqual([true, false])
    writeFileSync(join(dir(), 'junk'), 'x')
    expect(await put('1.1.0', two)).toEqual({ ok: true })
    expect(load()).toMatchObject([{ enabled: true, ready: true, manifest: { version: '1.1.0' } }]); expect(pluginsStale(on, load())).toBe(true)
    expect(existsSync(join(dir(), 'junk'))).toBe(false); expect(existsSync(join(state, 'plugin-data', 'weather', 'ready'))).toBe(true)
    // 旧版准备出来的东西还在,新版也得自己准备一遍
    expect(needsSetup(load()[0]!)).toBe(true); expect(left()).toEqual([])
  })
  it('更新:新版没准备好、取不到、断在半路 ⇒ 都还是原来那一版', async () => {
    const one = publish('1.0.0'), two = publish('1.1.0'), version = () => load()[0]!.manifest.version
    await put('1.0.0', one)
    expect(await put('1.1.0', two, async () => 'plugin_setup')).toEqual({ ok: false, error: 'plugin_setup' }); expect(version()).toBe('1.0.0')
    expect(await put('1.1.0', two, async () => { throw new Error('x') })).toEqual({ ok: false, error: 'plugin_failed' }); expect(version()).toBe('1.0.0')
    expect(await put('1.1.0', 'f'.repeat(40))).toEqual({ ok: false, error: 'plugin_download' }); expect(version()).toBe('1.0.0'); expect(left()).toEqual([])
    // 断电:新的已经换上、还在准备
    await put('1.1.0', two, async () => { cpSync(state, join(base, 'cut'), { recursive: true }); return null }); expect(version()).toBe('1.1.0')
    state = join(base, 'cut'); mkdirSync(join(state, 'plugin-incoming-x')); expect(version()).toBe('1.1.0'); recoverPlugins(state, () => {}); expect(version()).toBe('1.0.0'); expect(left()).toEqual([])
  })
  it('提交不是这个仓库发过的版本(分叉里的也取得到):不收', async () => {
    expect(await put('1.0.0', publish('1.0.0', 'weather', false))).toEqual({ ok: false, error: 'plugin_mismatch' }); expect(existsSync(dir())).toBe(false)
  })
  it.skipIf(process.platform === 'win32')('一个换不回来,别的照样换回来;换不回来的那个先关着', async () => {
    await put('1.0.0', publish('1.0.0')); setPluginEnabled(state, 'bad', true)
    mkdirSync(join(state, 'plugin-previous', 'bad'), { recursive: true }); mkdirSync(join(state, 'plugin-previous', 'weather')); writeFileSync(join(state, 'plugin-previous', 'weather', 'old'), '')
    chmodSync(join(state, 'plugin-previous', 'bad'), 0o555)   // 改不动的目录挪不走
    try { expect(recoverPlugins(state, () => {})).toEqual(['bad']) } finally { chmodSync(join(state, 'plugin-previous', 'bad'), 0o755) }
    expect(readdirSync(dir())).toEqual(['old']); expect(readEnabledMap(state)).toMatchObject({ bad: false })
    // 整个目录都读不了:也不拦开机
    chmodSync(join(state, 'plugin-previous'), 0o000); try { expect(recoverPlugins(state, () => {})).toEqual([]) } finally { chmodSync(join(state, 'plugin-previous'), 0o755) }
  })
  it('准备跑完却还是没好、后来东西又丢了 ⇒ 再点启用会再准备一遍', async () => {
    await put('1.0.0', publish('1.0.0')); await runPluginSetup(load()[0]!, state); expect(needsSetup(load()[0]!)).toBe(false)
    removeTempDir(join(state, 'plugin-data')); expect(needsSetup(load()[0]!)).toBe(true)
  })
  it('每一步都在隔离目录里跑:不读 daemon 所在仓库的 git 设置', async () => {
    const calls: string[][] = []
    await installPlugin(entry('1.0.0', publish('1.0.0')), state, { git: a => { calls.push(a); return local(a) } })
    expect(calls.slice(1).every(a => a[0] === '-C' && a[1]!.startsWith(join(state, 'plugin-incoming-')))).toBe(true); expect(calls.some(a => a.includes('ls-remote'))).toBe(true)
  })
  it('新装的没准备好:留着、关着', async () => {
    expect(await put('1.0.0', publish('1.0.0'), async () => 'plugin_setup')).toEqual({ ok: false, error: 'plugin_setup' }); expect(load()).toMatchObject([{ enabled: false }])
  })
  it('开机时开着但没准备好,后来好了 ⇒ 要重启;好好的又坏了不算', () => {
    const p = (ready: boolean) => [{ name: 'a', enabled: true, ready, source: 'user', manifest: { version: '1' } }] as never
    expect([pluginsStale(p(false), p(true)), pluginsStale(p(true), p(false)), pluginsStale(p(false), p(false))]).toEqual([true, false, false])
  })
  it('地址得是它写的那个样子;名字叫 constructor 的也默认关着', async () => {
    for (const bad of ['http://github.com/a/b', 'git@github.com:a/b', 'https://github.com/tendhearth/../a/b', 'https://github.com/tendhearth/%2e%2e/a', 'https://github.com/tendhearth//a', 'https://u:p@github.com/a/b', 'https://github.com/a/b?x', 'https://github.com/a/b#x', 'x']) expect(cleanSource(bad), bad).toBe(false)
    expect(cleanSource('https://github.com/tendhearth/wxsearch')).toBe(true)
    const at = join(state, 'plugins', 'constructor'); mkdirSync(at, { recursive: true }); writeFileSync(join(at, 'wechat-cc.plugin.json'), JSON.stringify({ name: 'constructor', kind: 'mcp', version: '1.0.0', spawn: { command: process.execPath } }))
    expect(load()).toMatchObject([{ name: 'constructor', enabled: false }])
  })
  it('仓库里放了和我们小条同名的链接:不会写到链接指的地方去', async () => {
    const victim = join(base, 'victim'); writeFileSync(victim, 'mine'); symlinkSync(victim, join(repo, '.tendhearth-plugin.json'))
    expect(await put('1.0.0', publish('1.0.0'))).toEqual({ ok: true }); expect(readFileSync(victim, 'utf8')).toBe('mine'); expect(pluginNote(dir())).toMatchObject({ url: URL, prepared: false })
  })
  it('名字或版本和目录写的对不上、取不到、不是从目录装的:不落地,不留半份', async () => {
    const one = publish('1.0.0'), other = publish('1.0.0', 'else'), no = async (e: CatalogEntry, error: string) => expect(await installPlugin(e, state, { git: local })).toEqual({ ok: false, error })
    await no(entry('2.0.0', one), 'plugin_mismatch'); await no(entry('1.0.0', other), 'plugin_mismatch'); await no(entry('1.0.0', 'f'.repeat(40)), 'plugin_download')
    await no({ ...entry('1.0.0', one), source: { type: 'git', url: 'git@github.com:x/y', commit: one } }, 'plugin_bad_source')
    expect(existsSync(dir())).toBe(false); expect(readdirSync(state).filter(f => f.startsWith('plugin-incoming'))).toEqual([])
    mkdirSync(dir(), { recursive: true }); await no(entry('1.0.0', one), 'plugin_taken')
  })
  it('取的时候只走 https', async () => { publish('1.0.0'); await expect(plainGit(['ls-remote', repo])).rejects.toThrow(/not allowed/) })
})
