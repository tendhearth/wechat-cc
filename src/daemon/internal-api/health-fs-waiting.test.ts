/**
 * 2026-12-07 homes 真机:权限框在等人点时,/v1/health 的目录状态是 unknown,但原因被路由丢了,
 * 提示还写着「文件访问正常」。这里钉住:等人点要说出来(any_waiting + 每个目录的 waiting),原因文字给 admin / trusted(本机文件令牌)。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createInternalApi, type InternalApi } from '../internal-api'
import { createFsAccessMonitor } from '../../lib/fs-access'

describe('/v1/health × 权限框在等人点', () => {
  let stateDir = ''
  let api: InternalApi | null = null
  afterEach(async () => { if (api) await api.stop(); api = null; if (stateDir) rmSync(stateDir, { recursive: true, force: true }) })

  it('文稿的探测卡住 ⇒ any_waiting、该目录 waiting + 原因,提示说去点「允许」而不是「正常」', async () => {
    stateDir = mkdtempSync(join(tmpdir(), 'health-fs-waiting-'))
    const fsAccess = createFsAccessMonitor({ home: '/Users/x', platform: 'darwin', timeoutMs: 20, readdir: async (p) => p.endsWith('Documents') ? new Promise<never>(() => {}) : [] })
    await fsAccess.refresh()
    api = createInternalApi({ stateDir, daemonPid: 1, fsAccess })
    const { port, tokenFilePath } = await api.start()
    const token = readFileSync(tokenFilePath, 'utf8').trim()
    const res = await fetch(`http://127.0.0.1:${port}/v1/health`, { headers: { Authorization: `Bearer ${token}` } })
    expect(res.status).toBe(200)
    const fs = (await res.json() as { fs_access: { any_denied: boolean; any_waiting: boolean; hint: string; folders: Array<{ folder: string; state: string; waiting?: boolean; error?: string }> } }).fs_access
    expect(fs.any_denied).toBe(false)
    expect(fs.any_waiting).toBe(true)
    const docs = fs.folders.find(f => f.folder === 'documents')!
    expect(docs).toMatchObject({ state: 'unknown', waiting: true })
    expect(docs.error).toContain('权限框')
    expect(fs.folders.find(f => f.folder === 'desktop')).toEqual({ folder: 'desktop', path: join('/Users/x', 'Desktop'), state: 'ok' })
    expect(fs.hint).toContain('点「允许」')
    expect(fs.hint).toContain('Documents')
    expect(fs.hint).not.toBe('文件访问正常')
  })
})
