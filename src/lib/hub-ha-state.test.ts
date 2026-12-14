import { afterEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  HUB_HA_STATE_FILE, parseHubHaState, readHubHaState, resolveBootHubHaState, writeHubHaState,
  type HubHaPersistedState,
} from './hub-ha-state'

const dirs: string[] = []
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })
function dir(): string {
  const d = mkdtempSync(join(tmpdir(), 'hub-ha-state-'))
  dirs.push(d)
  return d
}

const st = (over: Partial<HubHaPersistedState> = {}): HubHaPersistedState =>
  ({ v: 1, ownedEpoch: 3, role: 'primary', wechatPromoted: false, updatedAt: '2026-12-06T00:00:00.000Z', ...over })

describe('readHubHaState / writeHubHaState', () => {
  it('文件不在 ⇒ ok + null', () => {
    expect(readHubHaState(dir())).toEqual({ ok: true, state: null })
  })
  it('写了再读 ⇒ 原样(0600)', () => {
    const d = dir()
    writeHubHaState(d, st({ role: 'fenced', ownedEpoch: 7 }))
    expect(readHubHaState(d)).toEqual({ ok: true, state: st({ role: 'fenced', ownedEpoch: 7 }) })
    expect(JSON.parse(readFileSync(join(d, HUB_HA_STATE_FILE), 'utf8'))).toEqual(st({ role: 'fenced', ownedEpoch: 7 }))
    if (process.platform !== 'win32') expect(statSync(join(d, HUB_HA_STATE_FILE)).mode & 0o777).toBe(0o600)
  })
  it('带 BOM 也能读;多余的键丢掉', () => {
    const d = dir()
    writeFileSync(join(d, HUB_HA_STATE_FILE), '﻿' + JSON.stringify({ ...st(), extra: 1 }))
    expect(readHubHaState(d)).toEqual({ ok: true, state: st() })
  })
  it('不是 JSON / 形状不对 / 是个目录 ⇒ corrupt', () => {
    const bad: unknown[] = [
      '{not json', 'null', '[]', '"x"',
      { ...st(), v: 2 }, { ...st(), ownedEpoch: -1 }, { ...st(), ownedEpoch: 1.5 }, { ...st(), ownedEpoch: '3' },
      { ...st(), ownedEpoch: Number.MAX_SAFE_INTEGER + 1 }, { ...st(), role: 'boss' }, { ...st(), wechatPromoted: 'no' },
      { ...st(), updatedAt: 0 }, { v: 1, ownedEpoch: 1, role: 'primary', wechatPromoted: false },
    ]
    for (const b of bad) {
      const d = dir()
      writeFileSync(join(d, HUB_HA_STATE_FILE), typeof b === 'string' ? b : JSON.stringify(b))
      expect(readHubHaState(d), JSON.stringify(b)).toEqual({ ok: false, error: 'corrupt' })
    }
    const d = dir()
    mkdirSync(join(d, HUB_HA_STATE_FILE))
    expect(readHubHaState(d)).toEqual({ ok: false, error: 'corrupt' })
  })
  it('parseHubHaState 接受三种身份与纪元 0', () => {
    for (const role of ['primary', 'standby', 'fenced'] as const) expect(parseHubHaState(st({ role, ownedEpoch: 0 }))).toEqual(st({ role, ownedEpoch: 0 }))
  })
  it('appPromoted / primaryOfflineAt 是可选的:老文件读回来不多出这两个键', () => {
    const parsed = parseHubHaState(st())
    expect(parsed).toEqual(st())
    expect(parsed).not.toHaveProperty('appPromoted')
    expect(parsed).not.toHaveProperty('primaryOfflineAt')
  })
  it('appPromoted / primaryOfflineAt 写了就原样带回(primaryOfflineAt 可以是 null)', () => {
    const d = dir()
    const s = st({ appPromoted: true, primaryOfflineAt: 1_000_000 })
    writeHubHaState(d, s)
    expect(readHubHaState(d)).toEqual({ ok: true, state: s })
    expect(parseHubHaState(st({ appPromoted: false, primaryOfflineAt: null }))).toEqual(st({ appPromoted: false, primaryOfflineAt: null }))
    expect(parseHubHaState(st({ primaryOfflineAt: 0 }))).toEqual(st({ primaryOfflineAt: 0 }))
  })
  it('appPromoted / primaryOfflineAt 写了但形状不对 ⇒ corrupt', () => {
    const bad: unknown[] = [
      { ...st(), appPromoted: 'yes' }, { ...st(), appPromoted: 1 }, { ...st(), appPromoted: null },
      { ...st(), primaryOfflineAt: '123' }, { ...st(), primaryOfflineAt: false },
    ]
    for (const b of bad) {
      const d = dir()
      writeFileSync(join(d, HUB_HA_STATE_FILE), JSON.stringify(b))
      expect(readHubHaState(d), JSON.stringify(b)).toEqual({ ok: false, error: 'corrupt' })
    }
    // JSON 里写不出 NaN / Infinity:直接喂 parse
    expect(parseHubHaState({ ...st(), primaryOfflineAt: Number.NaN })).toBeNull()
    expect(parseHubHaState({ ...st(), primaryOfflineAt: Number.POSITIVE_INFINITY })).toBeNull()
  })
})

/** 不是接管来的主机 / 不是主机:没有微信接管窗口可带。 */
const NOT_TAKEN_OVER = { appPromoted: false, primaryOfflineAt: null } as const

describe('resolveBootHubHaState', () => {
  const primary1 = { role: 'primary' as const, initialEpoch: 1 }
  const standby1 = { role: 'standby' as const, initialEpoch: 1 }

  it('读不出来 ⇒ fail closed:fenced(哪怕配置是 primary)', () => {
    expect(resolveBootHubHaState(primary1, { ok: false, error: 'corrupt' }))
      .toEqual({ initialRole: 'standby', startFenced: true, initialEpoch: 1, wechatAlreadyPromoted: false, ...NOT_TAKEN_OVER })
  })
  it('没落过盘 ⇒ 照配置', () => {
    expect(resolveBootHubHaState(primary1, { ok: true, state: null }))
      .toEqual({ initialRole: 'primary', startFenced: false, initialEpoch: 1, wechatAlreadyPromoted: false, ...NOT_TAKEN_OVER })
    expect(resolveBootHubHaState(standby1, { ok: true, state: null }))
      .toEqual({ initialRole: 'standby', startFenced: false, initialEpoch: 1, wechatAlreadyPromoted: false, ...NOT_TAKEN_OVER })
  })
  it('落盘 fenced ⇒ 仍 fenced,纪元取大的(配置纪元更新也一样)', () => {
    expect(resolveBootHubHaState(primary1, { ok: true, state: st({ role: 'fenced', ownedEpoch: 3 }) }))
      .toEqual({ initialRole: 'standby', startFenced: true, initialEpoch: 3, wechatAlreadyPromoted: false, ...NOT_TAKEN_OVER })
    expect(resolveBootHubHaState({ role: 'primary', initialEpoch: 9 }, { ok: true, state: st({ role: 'fenced', ownedEpoch: 3, wechatPromoted: true }) }))
      .toEqual({ initialRole: 'standby', startFenced: true, initialEpoch: 9, wechatAlreadyPromoted: false, ...NOT_TAKEN_OVER })
  })
  it('落盘 primary 且纪元不旧 ⇒ 以落盘纪元当主机(接管过的备机重启后仍是主机)', () => {
    expect(resolveBootHubHaState(standby1, { ok: true, state: st({ role: 'primary', ownedEpoch: 3, wechatPromoted: true }) }))
      .toEqual({ initialRole: 'primary', startFenced: false, initialEpoch: 3, wechatAlreadyPromoted: true, ...NOT_TAKEN_OVER })
    expect(resolveBootHubHaState(primary1, { ok: true, state: st({ role: 'primary', ownedEpoch: 1 }) }))
      .toEqual({ initialRole: 'primary', startFenced: false, initialEpoch: 1, wechatAlreadyPromoted: false, ...NOT_TAKEN_OVER })
  })
  it('配置纪元比落盘新 ⇒ 照配置(主人改过配置)', () => {
    expect(resolveBootHubHaState({ role: 'standby', initialEpoch: 5 }, { ok: true, state: st({ role: 'primary', ownedEpoch: 3, wechatPromoted: true }) }))
      .toEqual({ initialRole: 'standby', startFenced: false, initialEpoch: 5, wechatAlreadyPromoted: false, ...NOT_TAKEN_OVER })
    expect(resolveBootHubHaState({ role: 'primary', initialEpoch: 5 }, { ok: true, state: st({ role: 'standby', ownedEpoch: 3 }) }))
      .toEqual({ initialRole: 'primary', startFenced: false, initialEpoch: 5, wechatAlreadyPromoted: false, ...NOT_TAKEN_OVER })
  })
  it('落盘 standby 且纪元不旧 ⇒ 备机(不照配置的 primary 用学到的纪元去顶掉真正的主机)', () => {
    expect(resolveBootHubHaState(standby1, { ok: true, state: st({ role: 'standby', ownedEpoch: 4 }) }))
      .toEqual({ initialRole: 'standby', startFenced: false, initialEpoch: 4, wechatAlreadyPromoted: false, ...NOT_TAKEN_OVER })
    expect(resolveBootHubHaState(primary1, { ok: true, state: st({ role: 'standby', ownedEpoch: 4 }) }))
      .toEqual({ initialRole: 'standby', startFenced: false, initialEpoch: 4, wechatAlreadyPromoted: false, ...NOT_TAKEN_OVER })
  })
  it('落盘 primary 且是接管来的、微信还没接 ⇒ 带回 appPromoted 与掉线时刻(微信接管窗口跨重启接着算)', () => {
    expect(resolveBootHubHaState(standby1, { ok: true, state: st({ role: 'primary', ownedEpoch: 2, appPromoted: true, wechatPromoted: false, primaryOfflineAt: 1_000_000 }) }))
      .toEqual({ initialRole: 'primary', startFenced: false, initialEpoch: 2, wechatAlreadyPromoted: false, appPromoted: true, primaryOfflineAt: 1_000_000 })
  })
  it('落盘 primary、接管来的、微信也接了 ⇒ appPromoted + wechatAlreadyPromoted;没写掉线时刻 ⇒ null', () => {
    expect(resolveBootHubHaState(standby1, { ok: true, state: st({ role: 'primary', ownedEpoch: 2, appPromoted: true, wechatPromoted: true }) }))
      .toEqual({ initialRole: 'primary', startFenced: false, initialEpoch: 2, wechatAlreadyPromoted: true, appPromoted: true, primaryOfflineAt: null })
    expect(resolveBootHubHaState(standby1, { ok: true, state: st({ role: 'primary', ownedEpoch: 2, appPromoted: true, primaryOfflineAt: null }) }))
      .toMatchObject({ appPromoted: true, primaryOfflineAt: null })
  })
  it('落盘 primary 没有 appPromoted(老文件 / 原生主机) ⇒ appPromoted false', () => {
    expect(resolveBootHubHaState(primary1, { ok: true, state: st({ role: 'primary', ownedEpoch: 1, primaryOfflineAt: 5 }) }))
      .toEqual({ initialRole: 'primary', startFenced: false, initialEpoch: 1, wechatAlreadyPromoted: false, appPromoted: false, primaryOfflineAt: 5 })
  })
  it('appPromoted / primaryOfflineAt 只在「落盘 primary 且纪元不旧」时带回;fenced / standby / 配置更新 ⇒ 清掉', () => {
    const takenOver = { appPromoted: true, primaryOfflineAt: 1_000_000 }
    expect(resolveBootHubHaState(standby1, { ok: true, state: st({ role: 'fenced', ownedEpoch: 2, ...takenOver }) }))
      .toMatchObject({ startFenced: true, ...NOT_TAKEN_OVER })
    expect(resolveBootHubHaState(standby1, { ok: true, state: st({ role: 'standby', ownedEpoch: 2, ...takenOver }) }))
      .toMatchObject({ initialRole: 'standby', ...NOT_TAKEN_OVER })
    expect(resolveBootHubHaState({ role: 'standby', initialEpoch: 5 }, { ok: true, state: st({ role: 'primary', ownedEpoch: 2, ...takenOver }) }))
      .toMatchObject({ initialRole: 'standby', initialEpoch: 5, ...NOT_TAKEN_OVER })
    expect(resolveBootHubHaState(standby1, { ok: false, error: 'corrupt' })).toMatchObject(NOT_TAKEN_OVER)
    expect(resolveBootHubHaState(standby1, { ok: true, state: null })).toMatchObject(NOT_TAKEN_OVER)
  })
})
