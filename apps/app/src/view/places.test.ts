import { describe, expect, it } from 'vitest'
import type { PlaceT } from '@wechat-cc/protocol'
import { makeDemoBackend } from '../backend/demo'
import { inPlace, placeHref, placeLine, placeTime } from './places'

const NOW = new Date('2026-11-18T16:10:00').getTime()
const place = (extra: Partial<PlaceT> = {}): PlaceT => ({ key: 'p:0000000000000001', name: 'rici', line: '菜谱导入', status: 'done', waiting: null, moving: false, unseen: false, updatedAt: NOW - 30 * 60_000, matterIds: ['m1'], messageIds: ['msg1'], sessionIds: [], ...extra })

describe('places view', () => {
  it('时间:在干 = 现在;分钟;今天钟点;昨天;一周内星期;更早日子', () => {
    expect(placeTime(place({ moving: true }), NOW, 'zh-Hans')).toBe('现在')
    expect(placeTime(place(), NOW, 'zh-Hans')).toBe('30 分钟前')
    expect(placeTime(place({ updatedAt: new Date('2026-11-17T22:00:00').getTime() }), NOW, 'zh-Hans')).toBe('昨天')
    expect(placeTime(place({ updatedAt: new Date('2026-11-14T10:00:00').getTime() }), NOW, 'en')).toBe('Sat')
    expect(placeTime(place({ updatedAt: null }), NOW, 'en')).toBe('')
  })

  it('现状不用状态词', () => {
    expect(placeLine(place({ status: 'working' }), 'zh-Hans')).toBe('菜谱导入…')
    expect(placeLine(place({ status: 'failed' }), 'zh-Hans')).toBe('菜谱导入(没做成)')
    expect(placeLine(place({ status: 'waiting', line: '删旧表?', waiting: { itemKey: 'k', kind: 'permission', summary: '删旧表?', count: 1 } }), 'en')).toBe('删旧表?')
  })

  it('坐回来:上次看过以后另有几件也动过 ⇒ 现状后面补一句', () => {
    expect(placeLine(place({ status: 'done', alsoChanged: 2 }), 'zh-Hans')).toBe('菜谱导入，另有 2 件也动过')
    expect(placeLine(place({ status: 'working', alsoChanged: 1 }), 'en')).toBe('菜谱导入… · 1 more changed')
    expect(placeLine(place({ status: 'done', alsoChanged: 0 }), 'zh-Hans')).toBe('菜谱导入')
  })

  it.each([
    ['zh-Hans', '想运行 npm install sharp'],
    ['en', 'Wants to run npm install sharp'],
  ] as const)('演示首页的 portfolio 待批显示请求动作 (%s)', async (lang, title) => {
    const { places } = await makeDemoBackend({ lang, now: () => NOW }).places!()
    const portfolio = places.find(p => p.name === 'portfolio')!
    expect(placeLine(portfolio, lang)).toBe(title)
    expect(portfolio.waiting?.summary).toBe(title)
  })

  it('「›」打开:等你的那件 > 最近的事 > 最近的会话', () => {
    expect(placeHref(place({ waiting: { itemKey: 'k', kind: 'terminal', sessionId: 's/1', summary: 's', count: 1 } }))).toBe('/terminal/s%2F1')
    expect(placeHref(place({ waiting: { itemKey: 'k', kind: 'question', matterId: 'w1', summary: 's', count: 1 } }))).toBe('/matter/w1')
    // 没有文件夹的话题那一行:去话题详情
    expect(placeHref(place({ opensTopic: 'T/1', matterIds: ['chat-1'] }))).toBe('/topic?id=T%2F1&open=1')
    expect(placeHref(place())).toBe('/matter/m1')
    expect(placeHref(place({ matterIds: [], sessionIds: ['s2'] }))).toBe('/terminal/s2')
    expect(placeHref(place({ matterIds: [] }))).toBeNull()
  })

  it('筛说话:那几件事、分出它们的那句、它们的回复、挂着的终端;在路上的照留;没选 = 全部', () => {
    const bubble = (key: string, extra: any = {}) => ({ key, at: 1, bubble: { key, side: 'me', text: key, at: 1, source: 'phone', state: 'sent', truncated: false, ...extra } }) as any
    const p = place({ sessionIds: ['s9'] })
    expect(inPlace(bubble('msg1'), p)).toBe(true)
    expect(inPlace(bubble('reply', { matterId: 'm1' }), p)).toBe(true)
    expect(inPlace(bubble('other'), p)).toBe(false)
    expect(inPlace(bubble('sending', { state: 'thinking' }), p)).toBe(true)
    expect(inPlace({ key: 'ref:matter:m1', at: 1, row: { id: 'm1', source: 'matter' } } as any, p)).toBe(true)
    expect(inPlace({ key: 'ref:terminal:s9', at: 1, row: { id: 's9', source: 'terminal' } } as any, p)).toBe(true)
    expect(inPlace({ key: 'ref:matter:x', at: 1, row: { id: 'x', source: 'matter' } } as any, p)).toBe(false)
    expect(inPlace(bubble('other'), null)).toBe(true)
  })
})

it('进展、时间和箭头都认同一件；找不到时不退回到另一件', () => {
  const p = place({ line: '手机登录验证', status: 'failed', moving: true, matterIds: ['copy', 'auth/1'], updatedAt: NOW,
    progress: { state: 'failed', blocked: 1, at: NOW - 10 * 60_000, target: { kind: 'matter', id: 'auth/1' }, summary: '没做成', next: '先排查原因' } })
  expect(placeLine(p, 'zh-Hans')).toContain('先排查原因')
  expect(placeLine(p, 'en')).toContain('Check what went wrong')
  // 标题是用户原话，可能比两行预览长。先露出这件事接下来该做什么。
  const long = { ...p, line: '逐一检查所有手机机型在几种网络环境下登录的结果'.repeat(3) }
  expect(placeLine(long, 'zh-Hans')).toBe('没做成，先排查原因 · ' + long.line)
  expect(placeLine(long, 'en')).toBe('Didn’t finish · Check what went wrong · ' + long.line)
  const both = { ...p, alsoChanged: 1, progress: { ...p.progress!, other: { line: '修改登录页文案', state: 'reported' as const, summary: '已有回报' } } }
  expect(placeLine(both, 'zh-Hans')).toContain('修改登录页文案')
  expect(placeLine(both, 'zh-Hans')).toContain('已有回报')
  expect(placeLine(both, 'zh-Hans')).not.toContain('也动过')
  expect(placeLine(both, 'en')).toContain('Reported back')
  expect(placeTime(p, NOW, 'zh-Hans')).toBe('10 分钟前')
  expect(placeHref(p)).toBe('/matter/auth%2F1')
  expect(placeHref({ ...p, matterIds: ['copy'] })).toBeNull()
  expect(placeHref({ ...p, sessionIds: ['s/1'], progress: { ...p.progress!, target: { kind: 'terminal', id: 's/1' } } })).toBe('/terminal/s%2F1')
})

it('演示周报确实耗尽额度，列表说清原因并打开同一份周报', async () => {
  const { places } = await makeDemoBackend({ lang: 'zh-Hans', now: () => NOW }).places!()
  const notes = places.find(p => p.name === 'notes')!
  expect(placeLine(notes, 'zh-Hans')).toContain('额度')
  const demo = await makeDemoBackend({ lang: 'en', now: () => NOW }).places!()
  expect(placeLine(demo.places.find(p => p.name === 'notes')!, 'en')).toBe('Out of quota · See options · One-page weekly report · 1 more changed')
  expect(notes.status).toBe('failed')
  expect(placeHref(notes)).toBe('/matter/f3a4b5c6')
})
