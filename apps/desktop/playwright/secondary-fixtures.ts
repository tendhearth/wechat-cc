import { readFileSync } from 'node:fs'
import type { Page } from '@playwright/test'

export const owner = 'secondary_completion'
export const stamp = '2026-10-28T12:00:00Z'
export const longText = '在窗边做一点慢慢完成的事。\n保留完整的内容，也保留后来继续的余地。\nLong titles and paragraphs stay readable without losing the source.'
const image = 'data:image/png;base64,' + readFileSync('src/assets/pet/cc-v1/canonical/lit/front.png').toString('base64')
export const work = { id: 'secondary-work', createdAt: stamp, caption: '窗边的光 / Light by the window', image_data: image, width: 512, height: 512, rendererId: 'fixture', impulse: { medium: '水彩' }, background: { title: '窗边的光 / Light by the window', origin: longText, approach: longText, kind: 'test' }, shareState: 'private' }
export const postcard = { id: 'secondary-postcard', ts: stamp, title: '去朋友家坐了一会儿', note: longText, favorite: 0, image_svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 200"><rect width="300" height="200" fill="#e4ddd2"/><circle cx="150" cy="95" r="50" fill="#4f6b4f"/></svg>' }
export const fact = { id: 101, contact: 'friend', kind: 'obligation', predicate: '约定', value: '把窗边植物的照片发给阿柚，再和她聊聊周末的安排。', time_ref: '2099-10-29', confidence: 'high', updated_at: Math.floor(Date.now() / 1000) }
export type FixtureMode = 'normal' | 'empty' | 'error'

/** Payload shapes match the real desktop module routes; never count missing-route
 * errors as normal evidence. Individual tests can override one boundary for loading. */
export async function secondaryFixtures(page: Page, mode: FixtureMode = 'normal') {
  const empty = mode === 'empty'
  const routes: Record<string, unknown> = {
    '/v1/journal/postcards': { items: empty ? [] : [postcard], total: empty ? 0 : 1 },
    '/v1/atelier/works': { works: empty ? [] : [work] },
    '/v1/atelier/model-status': { mode: 'private', status: { state: 'ready' } },
    '/v1/companion/thoughts': { items: empty ? [] : [{ id: 'thought', ts: stamp, title: '把这一天收好', note: longText }] },
    '/v1/journal': { items: empty ? [] : [{ id: 'catch', kind: 'hunt', ts: stamp, title: '周末可以做的一件小作品', note: longText, url: 'https://example.com/project', status: 'new' }, { id: 'visit', kind: 'visit', ts: stamp, title: '在朋友家听到的故事', note: longText, status: 'new' }] },
    '/v1/social/relationships': { relationships: empty ? [] : [{ id: 'neighbor:ayou', kind: 'neighbor', label: '阿柚', channel: null, familiarity: { visits: 2, lastAt: stamp, note: longText }, origin: '公共伙伴', autoVisit: true }] },
    '/v1/a2a/list': { agents: empty ? [] : [{ id: 'ayou', name: '阿柚的 CC', transport: 'mailbox', relays: [], paused: false }] },
    '/v1/a2a/info': { enabled: true }, '/v1/social/inbound': { enabled: true },
    '/v1/knowledge/graph/top_contacts': { contacts: [{ username: 'friend', display: '阿柚' }] },
    '/v1/access/list': { ok: true, admins: [owner] },
    '/v1/memory/retractions': { items: empty ? [] : [{ key: 'old', text: '喜欢美式咖啡', section: '偏好', day: '2026-10-28' }] },
    '/v1/plugins/list': { plugins: empty ? [] : [{ name: 'garden-notes', display_name: '花园笔记 / Garden notes', version: '1.0.0', description: longText, enabled: true, ready: true, source: 'user', tools: ['garden_read', 'garden_save'], has_sync: false }, { name: 'archive', display_name: '本机归档', version: '1.0.0', description: '读取你主动交来的本机资料。', enabled: true, ready: false, not_ready_reason: '尚未完成认证', source: 'user', tools: [], has_setup: true }] },
    '/v1/plugins/market': { ok: true, waiting: false, installed: [], available: empty ? [] : [{ name: 'weather', title: '天气', about: '查看天气预报。', author: 'Nate Gu & Co.', from: 'https://github.com/someone/weather', own: false, version: '1.0.0', commit: '1'.repeat(40) }] },
  }
  await page.route(url => Object.hasOwn(routes, url.pathname), route => {
    const path = new URL(route.request().url()).pathname
    return route.fulfill({ status: mode === 'error' ? 503 : 200, json: mode === 'error' ? { error: 'temporary_unavailable' } : routes[path] })
  })
  await page.route('**/v1/knowledge/facts/find_facts', route => route.fulfill({ status: mode === 'error' ? 503 : 200, json: mode === 'error' ? { error: 'temporary_unavailable' } : { results: empty ? [] : route.request().postDataJSON().status === 'active' ? [fact] : [{ ...fact, id: 102, value: '已经把借来的书还给朋友。' }] } }))
}
