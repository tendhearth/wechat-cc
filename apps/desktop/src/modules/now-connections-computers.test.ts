// @vitest-environment happy-dom
// PAI 多机(2026-12):/v1/connections 的 computers 不止家里这台时(配对过的算力电脑 hand:<id>),
// 概览里每台各一行、各带在线 / 不在线的点;只有一台时和以前一模一样。
import { describe, it, expect, vi } from 'vitest'
import { computerRows, connectionsView, mountNowConnections as mountConnections } from './now-connections.js'

const NOW = new Date(2026, 11, 6, 12).getTime()
const mountNowConnections = (o: Parameters<typeof mountConnections>[0]) => mountConnections({ ...o, call: (method, path, body) => path === '/v1/checkup' ? Promise.resolve({ target: {}, profile: null, attempt: null, periodicProbe: false, suspectedChanged: false }) : body === undefined ? o.call(method, path) : o.call(method, path, body) })
const home = { id: 'home', label: 'Mac', online: true, since: null, version: '1.8.14' }
const snap = (computers: unknown[]) => ({ generatedAt: NOW, sources: [], computers, recent: [], outputs: [] })
const studio = { id: 'hand:win-desktop', label: '书房台式机', online: true, since: null, version: null }
const nas = { id: 'hand:nas', label: '', online: false, since: null, version: null }

describe('computerRows', () => {
  it('只有一台 ⇒ 和以前一样:家里的电脑、不加点', () => {
    expect(computerRows(connectionsView(snap([home]) as never).computers)).toEqual([
      { id: 'home', kind: '家里的电脑', name: 'Mac', state: '在线', dot: null, remote: false },
    ])
    expect(computerRows([])).toEqual([])
  })
  it('只有一台但不在线 / stale ⇒ 状态照旧,不加点', () => {
    const off = connectionsView(snap([{ ...home, online: false }]) as never).computers
    expect(computerRows(off)).toEqual([{ id: 'home', kind: '家里的电脑', name: 'Mac', state: '不在线', dot: null, remote: false }])
    expect(computerRows(off, { stale: true })[0]!.state).toBe('上次所知')
  })
  it('多台 ⇒ 家里的排第一,远程的标「算力电脑」,各带在线 / 不在线的点;没名字写编号', () => {
    const v = connectionsView(snap([studio, home, nas]) as never)
    expect(computerRows(v.computers)).toEqual([
      { id: 'home', kind: '家里的电脑', name: 'Mac', state: '在线', dot: 'ok', remote: false },
      { id: 'hand:win-desktop', kind: '算力电脑', name: '书房台式机', state: '在线', dot: 'ok', remote: true },
      { id: 'hand:nas', kind: '算力电脑', name: 'nas', state: '不在线', dot: 'bad', remote: true },
    ])
  })
  it('多台 + stale ⇒ 点全灰,状态只说「上次所知」', () => {
    const v = connectionsView(snap([home, studio, nas]) as never, { stale: true })
    const rows = computerRows(v.computers, { stale: true })
    expect(rows.map(r => r.dot)).toEqual(['unknown', 'unknown', 'unknown'])
    expect(rows.map(r => r.state)).toEqual(['上次所知', '上次所知', '上次所知'])
  })
})

describe('mountNowConnections:电脑那几行', () => {
  it('单台:DOM 和以前一模一样(没有点、没有 data-computer-id)', async () => {
    const h = document.createElement('div')
    await mountNowConnections({ host: h, call: vi.fn().mockResolvedValue(snap([home])), now: () => NOW }).refresh()
    const rows = h.querySelectorAll('.nc-computer')
    expect(rows).toHaveLength(1)
    expect(rows[0]!.textContent).toBe('家里的电脑Mac在线')
    expect(rows[0]!.querySelector('.dot')).toBeNull()
    expect(rows[0]!.hasAttribute('data-computer-id')).toBe(false)
    expect(h.querySelector('.nc-computer-remote')).toBeNull()
  })

  it('多台:每台远程电脑一行,名字 + 在线 / 不在线的点;名字只当文字', async () => {
    const h = document.createElement('div')
    const evil = { id: 'hand:x', label: '<img src=x onerror=alert(1)>', online: true, since: null, version: null }
    await mountNowConnections({ host: h, call: vi.fn().mockResolvedValue(snap([studio, home, nas, evil])), now: () => NOW }).refresh()
    const rows = [...h.querySelectorAll('.nc-computer')] as HTMLElement[]
    expect(rows.map(r => r.textContent)).toEqual([
      '家里的电脑Mac在线', '算力电脑书房台式机在线', '算力电脑nas不在线', '算力电脑<img src=x onerror=alert(1)>在线',
    ])
    expect(rows.map(r => r.dataset.computerId)).toEqual(['home', 'hand:win-desktop', 'hand:nas', 'hand:x'])
    expect(rows.map(r => r.querySelector('.dot')!.className)).toEqual(['dot ok', 'dot ok', 'dot bad', 'dot ok'])
    expect(h.querySelectorAll('.nc-computer-remote')).toHaveLength(3)
    expect(h.querySelector('.nc-computer img')).toBeNull()
    expect(rows[1]!.querySelector('.nc-value')!.getAttribute('title')).toBe('书房台式机')
    // 点在名字前面,状态字在最后
    expect([...rows[2]!.children].map(c => c.className)).toEqual(['nc-overview-label', 'dot bad', 'nc-value', 'nc-detail'])
  })

  it('多台、读失败后 ⇒ 只说「上次所知」,不再有绿点', async () => {
    const h = document.createElement('div')
    const call = vi.fn().mockResolvedValueOnce(snap([home, studio])).mockRejectedValueOnce(new Error('down'))
    const c = mountNowConnections({ host: h, call, now: () => NOW })
    await c.refresh()
    expect(h.querySelectorAll('.nc-computer .dot.ok')).toHaveLength(2)
    await c.refresh()
    const rows = [...h.querySelectorAll('.nc-computer')]
    expect(rows.map(r => r.querySelector('.nc-detail')!.textContent)).toEqual(['上次所知', '上次所知'])
    expect(h.querySelectorAll('.nc-computer .dot.ok')).toHaveLength(0)
    expect(h.querySelectorAll('.nc-computer .dot.unknown')).toHaveLength(2)
  })
})
