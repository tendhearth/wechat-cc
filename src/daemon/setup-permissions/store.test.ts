import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { permissionsPath, readPermissions, writePermissions } from './store'

let dir = ''
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'perm-store-')) })
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

describe('permissions.json', () => {
  it('没有文件 ⇒ 空表', () => {
    expect(readPermissions(dir)).toEqual({ version: 1, items: {} })
  })

  it('写了再读回来一样;原子写不留临时文件', () => {
    const file = { version: 1 as const, items: {
      screen: { state: 'pending' as const, requestedAt: '2026-12-08T10:00:00.000Z', checkedAt: '2026-12-08T10:02:00.000Z' },
      documents: { state: 'granted' as const, checkedAt: '2026-12-08T10:00:01.000Z' },
    } }
    writePermissions(dir, file)
    expect(readPermissions(dir)).toEqual(file)
    expect(readdirSync(dir)).toEqual(['permissions.json'])
  })

  it('只留认识的项、合法的状态;缺 checkedAt 的不算', () => {
    writeFileSync(permissionsPath(dir), JSON.stringify({ version: 1, items: {
      screen: { state: 'granted', checkedAt: 'x' },
      desktop: { state: 'maybe', checkedAt: 'x' },
      downloads: { state: 'denied' },
      camera: { state: 'granted', checkedAt: 'x' },
    } }))
    expect(readPermissions(dir)).toEqual({ version: 1, items: { screen: { state: 'granted', checkedAt: 'x' } } })
  })

  it('读坏了 / 不是对象 ⇒ 空表,不抛', () => {
    writeFileSync(permissionsPath(dir), 'not json')
    expect(readPermissions(dir).items).toEqual({})
    writeFileSync(permissionsPath(dir), '[1,2]')
    expect(readPermissions(dir).items).toEqual({})
  })
})
