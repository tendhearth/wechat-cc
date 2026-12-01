import { describe, it, expect, afterEach } from 'vitest'
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { removeTempDir } from '../../lib/test-temp'
import { makeTokenRegistry } from '../../daemon/internal-api/token-registry'
import { deviceSessionKey, makeDeviceCredentials, makeDeviceStore } from './device-store'

const dirs: string[] = []
afterEach(() => { for (const d of dirs.splice(0)) removeTempDir(d) })
const stateDir = () => { const d = mkdtempSync(join(tmpdir(), 'device-store-')); dirs.push(d); return d }
const file = (d: string) => join(d, 'settings-devices.json')
const idOf = (tok: string) => createHash('sha256').update(tok).digest('hex').slice(0, 8)

describe('makeDeviceStore', () => {
  it('旧格式 {token:{created_at}} 原地升级:补 id、last_seen_at = created_at,老令牌照认', () => {
    const d = stateDir(), tok = 'd' + 'a'.repeat(48)
    writeFileSync(file(d), JSON.stringify({ [tok]: { created_at: '2026-09-01T00:00:00.000Z' } }))
    const s = makeDeviceStore(d)
    expect(s.list()).toEqual([{ id: idOf(tok), created_at: '2026-09-01T00:00:00.000Z', last_seen_at: '2026-09-01T00:00:00.000Z' }])
    expect(s.idOf(tok)).toBe(idOf(tok))
    expect(s.tokens()).toEqual([tok])
    expect(JSON.parse(readFileSync(file(d), 'utf8'))[tok].id).toBe(idOf(tok))
  })

  it('pair:d + 48 hex,0600,上限 20', () => {
    const d = stateDir(), s = makeDeviceStore(d)
    const first = s.pair()!
    expect(first.token).toMatch(/^d[0-9a-f]{48}$/)
    expect(first.id).toBe(idOf(first.token))
    if (process.platform !== 'win32') expect(statSync(file(d)).mode & 0o777).toBe(0o600)
    for (let i = 1; i < 20; i++) expect(s.pair()).not.toBeNull()
    expect(s.pair()).toBeNull()
  })

  it('revoke 返回被删的 token;不存在的 id ⇒ null', () => {
    const s = makeDeviceStore(stateDir())
    const a = s.pair()!, b = s.pair()!
    expect(s.revoke(a.id)).toBe(a.token)
    expect(s.revoke('ffffffff')).toBeNull()
    expect(s.tokens()).toEqual([b.token])
  })

  it('touch 同一台 5 分钟内只写一次盘', () => {
    let now = Date.parse('2026-09-29T00:00:00Z')
    const d = stateDir(), s = makeDeviceStore(d, () => now)
    const a = s.pair()!
    now += 60_000; s.touch(a.id)
    const seen1 = s.list()[0]!.last_seen_at
    expect(seen1).toBe(new Date(now).toISOString())
    now += 60_000; s.touch(a.id)
    expect(JSON.parse(readFileSync(file(d), 'utf8'))[a.token].last_seen_at).toBe(seen1)
    now += 5 * 60_000; s.touch(a.id)
    expect(JSON.parse(readFileSync(file(d), 'utf8'))[a.token].last_seen_at).toBe(new Date(now).toISOString())
  })

  it('noteBuild(M6b):记下这台握手报的构建号;同一个号一天内不重写,换了号立刻写;不存在的 id 不动', () => {
    let now = Date.parse('2026-11-05T00:00:00Z')
    const d = stateDir(), s = makeDeviceStore(d, () => now)
    const a = s.pair()!
    expect(s.list()[0]).not.toHaveProperty('build')
    s.noteBuild(a.id, '2')
    expect(s.list()[0]).toMatchObject({ build: '2', build_seen_at: new Date(now).toISOString() })
    const first = new Date(now).toISOString()
    now += 60 * 60_000; s.noteBuild(a.id, '2')
    expect(JSON.parse(readFileSync(file(d), 'utf8'))[a.token].build_seen_at).toBe(first)
    now += 60_000; s.noteBuild(a.id, '3')
    expect(s.list()[0]).toMatchObject({ build: '3', build_seen_at: new Date(now).toISOString() })
    now += 25 * 60 * 60_000; s.noteBuild(a.id, '3')
    expect(s.list()[0]!.build_seen_at).toBe(new Date(now).toISOString())
    s.noteBuild('ffffffff', '9')
    expect(s.list().map(r => r.build)).toEqual(['3'])
  })

  it('label:去控制字符、首尾空白,最多 24 字;空串删标签;不存在的 id ⇒ false', () => {
    const s = makeDeviceStore(stateDir()), a = s.pair()!
    expect(s.label(a.id, '  我的\u0007手机  ')).toBe(true)
    expect(s.list()[0]!.label).toBe('我的手机')
    s.label(a.id, '长'.repeat(30))
    expect(s.list()[0]!.label).toBe('长'.repeat(24))
    s.label(a.id, '   ')
    expect(s.list()[0]!.label).toBeUndefined()
    expect(s.label('ffffffff', 'x')).toBe(false)
  })

  it('文件坏了 ⇒ 当作没有设备,不抛', () => {
    const d = stateDir(); writeFileSync(file(d), '{not json')
    expect(makeDeviceStore(d).list()).toEqual([])
  })
})

describe('makeDeviceCredentials', () => {
  const ROUTES = new Set(['GET /m'])
  const setup = () => {
    const d = stateDir(), tokens = makeTokenRegistry()
    const store = makeDeviceStore(d)
    return { d, tokens, store, creds: makeDeviceCredentials({ store, tokens, routeAllow: ROUTES }) }
  }

  it('bootRegister:文件里每台都进注册表,origin device、sessionKey device:<id>', () => {
    const { d, tokens } = setup()
    const tok = 'd' + 'b'.repeat(48)
    writeFileSync(file(d), JSON.stringify({ [tok]: { created_at: '2026-09-01T00:00:00.000Z' } }))
    const creds = makeDeviceCredentials({ store: makeDeviceStore(d), tokens, routeAllow: ROUTES })
    creds.bootRegister()
    expect(tokens.resolve(tok)).toMatchObject({ tier: 'admin', origin: 'device', sessionKey: deviceSessionKey(idOf(tok)), routeAllow: ROUTES })
  })

  it('pair 同时写文件与注册表;revoke 只撤那一台', () => {
    const { tokens, creds } = setup()
    const a = creds.pair()!, b = creds.pair()!
    expect(tokens.resolve(a.token)?.origin).toBe('device')
    expect(creds.revoke(a.id)).toBe(true)
    expect(tokens.resolve(a.token)).toBeNull()
    expect(tokens.resolve(b.token)?.origin).toBe('device')
    expect(creds.tokens()).toEqual([b.token])
    expect(creds.revoke(a.id)).toBe(false)
  })

  // 评审(2026-09-29,Important):文件与注册表一旦对不上(文件被截断 / 手改),撤销必须以注册表为准,
  // 否则登记在内存里的令牌在局域网上一直活到重启,主人还找不到它来撤。
  it('文件坏了之后 forgetAll 仍让注册表里每台都失效', () => {
    const { d, tokens, creds } = setup()
    const a = creds.pair()!, b = creds.pair()!
    writeFileSync(file(d), '{truncated')
    creds.forgetAll()
    expect(tokens.resolve(a.token)).toBeNull()
    expect(tokens.resolve(b.token)).toBeNull()
  })

  it('文件里没这一行、注册表里有 ⇒ revoke 照样撤掉并报成功', () => {
    const { d, tokens, creds } = setup()
    const a = creds.pair()!
    writeFileSync(file(d), '{}')
    expect(creds.revoke(a.id)).toBe(true)
    expect(tokens.resolve(a.token)).toBeNull()
  })

  it('写盘是原子的:不留临时文件,权限仍 0600', () => {
    const { d, creds } = setup()
    creds.pair()
    const { readdirSync } = require('node:fs') as typeof import('node:fs')
    expect(readdirSync(d)).toEqual(['settings-devices.json'])
    if (process.platform !== 'win32') expect(statSync(file(d)).mode & 0o777).toBe(0o600)
  })

  it('forgetAll:文件清空、注册表里每台都失效', () => {
    const { tokens, creds } = setup()
    const a = creds.pair()!, b = creds.pair()!
    creds.forgetAll()
    expect(tokens.resolve(a.token)).toBeNull()
    expect(tokens.resolve(b.token)).toBeNull()
    expect(creds.list()).toEqual([])
  })
})

it('binds existing and new paired devices to the owner without transferring them when the owner changes', () => {
  const d = mkdtempSync(join(tmpdir(), 'paired-owner-'))
  try {
    const old = makeDeviceStore(d).pair()!
    let owner = 'first-owner'
    const live = makeDeviceStore(d, Date.now, () => owner)
    expect(live.belongsTo(old.id, owner)).toBe(true)
    const paired = live.pair()!
    expect(live.belongsTo(paired.id, owner)).toBe(true)
    owner = 'second-owner'
    expect(live.belongsTo(old.id, owner)).toBe(false)
    expect(live.belongsTo(paired.id, owner)).toBe(false)
    expect(live.belongsTo(live.pair()!.id, owner)).toBe(true)
    live.revoke(old.id)
    expect(live.belongsTo(old.id, 'first-owner')).toBe(false)
  } finally { removeTempDir(d) }
})
