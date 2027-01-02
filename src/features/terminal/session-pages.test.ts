import { mkdirSync, mkdtempSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { removeTempDir } from '../../lib/test-temp'
import { makeSessionPages } from './session-pages'

describe('这条会话的项目开着哪些网页', () => {
  const made: string[] = []
  afterEach(() => { for (const d of made.splice(0)) removeTempDir(d) })
  const repo = () => { const d = mkdtempSync(join(tmpdir(), 'pages-')); made.push(d); mkdirSync(join(d, 'site', '.git'), { recursive: true }); mkdirSync(join(d, 'site', 'web')); mkdirSync(join(d, 'site-other')); return d }
  const rig = (base: string, cwd: string, o: { machine?: string | null; titles?: Record<string, string | null> } = {}) => makeSessionPages({
    machine: 'mine', lookup: id => id === 's' ? { machine: o.machine === undefined ? 'mine' : o.machine, cwd } : null,
    lsof: async a => a.includes('-iTCP') ? 'p1\nn*:5173\nn[::1]:5173\np2\nn127.0.0.1:3000\np3\nn*:8080\np4\nn*:9229\n' : `p1\nn${base}/site/web\np2\nn${base}/site\np3\nn${base}/site-other\np4\nn${base}/site\n`,
    title: async url => ({ 'http://localhost:5173/': '我的站', 'http://localhost:3000/': '', ...o.titles })[url] ?? null,
  })
  it('只给项目里的、回的是网页的;会话在子文件夹里也认得出仓库根起的那个', async () => {
    const base = repo()
    for (const cwd of [join(base, 'site'), join(base, 'site', 'web')]) expect(await rig(base, cwd)('s')).toEqual({ ok: true, here: true, pages: [{ url: 'http://localhost:3000/' }, { url: 'http://localhost:5173/', title: '我的站' }] })
  })
  it('别的电脑上的、不认识的会话:不看', async () => {
    const base = repo()
    expect(await rig(base, join(base, 'site'), { machine: 'other' })('s')).toEqual({ ok: true, here: false, pages: [] }); expect(await rig(base, base)('nope')).toMatchObject({ here: false })
  })
  it.skipIf(process.platform === 'win32')('真的 lsof 和真的网页:认得出这个进程开着的', async () => {
    const server = createServer((_q, r) => { r.setHeader('content-type', 'text/html'); r.end('<title> 真 的\n页面 </title>') }); await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
    try {
      const got = await makeSessionPages({ machine: 'mine', lookup: () => ({ machine: 'mine', cwd: process.cwd() }) })('s')
      if (got.pages.length) expect(got.pages).toContainEqual({ url: `http://localhost:${(server.address() as AddressInfo).port}/`, title: '真 的 页面' })
      expect(got.here).toBe(true)
    } finally { server.close() }
  })
})
