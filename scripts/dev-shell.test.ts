import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { disableDevShell, enableDevShell, readDevShell, validateDevShellUrl } from './dev-shell'

describe('dev-shell(本机开发壳开关)', () => {
  let dir: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'dev-shell-test-')) })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('只接受本机回环 HTTP + 端口地址,拒绝外网与其他协议', () => {
    expect(validateDevShellUrl('http://127.0.0.1:4174/')).toBe('http://127.0.0.1:4174')
    expect(validateDevShellUrl('http://localhost:5173')).toBe('http://localhost:5173')
    for (const bad of ['https://evil.example:4174', 'http://127.0.0.1', 'https://127.0.0.1:4174', 'file:///tmp/x']) {
      expect(() => validateDevShellUrl(bad), bad).toThrow()
    }
  })

  it('on / read / off 闭环生效', () => {
    expect(readDevShell(dir)).toBeNull()
    const cfg = enableDevShell(dir, { repoRoot: dir })
    expect(cfg).toMatchObject({ enabled: true, url: 'http://127.0.0.1:4174', repoRoot: dir, passthroughRoutes: true })
    expect(readDevShell(dir)).toEqual(cfg)
    expect(disableDevShell(dir)).toBe(true)
    expect(readDevShell(dir)).toBeNull()
    expect(disableDevShell(dir)).toBe(false)
  })
})
