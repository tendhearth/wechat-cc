import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { removeTempDir } from '../../lib/test-temp'
import type { CatalogEntry } from './catalog'
import { fetchPlugin, plainGit, type Git } from './fetch-plugin'
import { loadPlugins, pluginsPrint, setPluginEnabled } from './registry'
import { runPluginSetup } from './setup'

const URL = 'https://example.invalid/weather'
describe('从目录取一个插件', () => {
  let base: string, repo: string, state: string
  const sh = (...a: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' }).trim()
  const publish = (version: string, name = 'weather') => {
    writeFileSync(join(repo, 'wechat-cc.plugin.json'), JSON.stringify({ name, kind: 'mcp', version, spawn: { command: process.execPath }, setup: { command: process.execPath, args: ['-e', 'require("fs").writeFileSync(process.argv[1], "ok")', '${dataDir}/ready'] }, healthcheck: { requiresPaths: ['${dataDir}/ready'] } }))
    sh('add', '-A'); sh('commit', '-qm', version); return sh('rev-parse', 'HEAD')
  }
  // 真的 git,只把网址换成本机那个仓库
  const local: Git = args => new Promise((ok, no) => { try { ok(execFileSync('git', args.map(a => a === URL ? repo : a), { encoding: 'utf8', stdio: 'pipe' })) } catch (e) { no(e) } })
  const entry = (version: string, commit: string): CatalogEntry => ({ name: 'weather', version, source: { type: 'git', url: URL, commit } })
  const dir = () => join(state, 'plugins', 'weather'), load = () => loadPlugins({ stateDir: state })
  beforeEach(() => { base = mkdtempSync(join(tmpdir(), 'fetch-plugin-')); repo = join(base, 'repo'); state = join(base, 'state'); mkdirSync(repo); mkdirSync(state); execFileSync('git', ['init', '-q', repo]); sh('config', 'uploadpack.allowAnySHA1InWant', 'true') })
  afterEach(() => removeTempDir(base))

  it('取的是写死的那个提交,装好是关着的;更新换代码,插件自己存的东西还在', async () => {
    const one = publish('1.0.0'), two = publish('1.1.0')
    expect(await fetchPlugin(entry('1.0.0', one), state, { git: local })).toEqual({ ok: true })
    expect(load()).toMatchObject([{ name: 'weather', enabled: false, ready: false, manifest: { version: '1.0.0' } }])
    writeFileSync(join(dir(), 'cache.db'), 'mine')
    expect(await runPluginSetup(load()[0]!, state)).toBe(true); expect(load()[0]!.ready).toBe(true)
    const before = pluginsPrint(load()); setPluginEnabled(state, 'weather', true); const on = pluginsPrint(load()); expect(on).not.toBe(before)
    expect(await fetchPlugin(entry('1.1.0', two), state, { git: local })).toEqual({ ok: true })
    expect(load()).toMatchObject([{ enabled: true, manifest: { version: '1.1.0' } }]); expect(pluginsPrint(load())).not.toBe(on); expect(readFileSync(join(dir(), 'cache.db'), 'utf8')).toBe('mine')
  })
  it('名字或版本和目录写的对不上、取不到、不是从目录装的:不落地,不留半份', async () => {
    const one = publish('1.0.0'), other = publish('1.0.0', 'else'), no = async (e: CatalogEntry, error: string) => expect(await fetchPlugin(e, state, { git: local })).toEqual({ ok: false, error })
    await no(entry('2.0.0', one), 'plugin_mismatch'); await no(entry('1.0.0', other), 'plugin_mismatch'); await no(entry('1.0.0', 'f'.repeat(40)), 'plugin_download')
    await no({ ...entry('1.0.0', one), source: { type: 'git', url: 'git@github.com:x/y', commit: one } }, 'plugin_bad_source')
    expect(existsSync(dir())).toBe(false); expect(readdirSync(state).filter(f => f.startsWith('plugin-incoming'))).toEqual([])
    mkdirSync(dir(), { recursive: true }); await no(entry('1.0.0', one), 'plugin_taken')
  })
  it('取的时候只走 https', async () => { publish('1.0.0'); await expect(plainGit(['ls-remote', repo])).rejects.toThrow(/not allowed/) })
})
