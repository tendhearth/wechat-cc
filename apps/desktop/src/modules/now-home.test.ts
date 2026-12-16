import { describe, it, expect } from 'vitest'
import { ccPresence, nowStatusLine } from './now-home.js'
import { deskSituation } from './desk-page.js'

describe('ccPresence', () => {
  const p = (presence: string) => ({ presence, activity: { kind: 'idle', label: '', since: null }, news: { unread: 0, latest_kind: null, latest_title: null } })
  it('拉到真数据就在身边(外发 offline 只影响微信,不变暗)', () => {
    for (const s of ['ok', 'degraded', 'offline']) expect(ccPresence(p(s))).toBe('here')
  })
  it('拉不到 / 还没拉 ⇒ 不在身边', () => { expect(ccPresence(p('down'))).toBe('away'); expect(ccPresence(null)).toBe('away') })
})
describe('nowStatusLine', () => {
  const p = (presence: string) => ({ presence })
  it('任务优先，只有空闲时才在头像旁报连接问题，面板不重复', () => {
    const situation = { text: deskSituation(0, 0), stale: false, idle: true }
    expect(nowStatusLine({ alive: true }, p('ok'), situation, 0)).toEqual({ cls: 'ok', text: '都安静，没有要你管的。' })
    expect(nowStatusLine({ alive: true }, p('ok'), situation, 2)).toEqual({ cls: 'ok', text: '2 个连接问题要你看一下。', panelText: '' })
    expect(nowStatusLine({ alive: true }, p('degraded'), situation, 2)).toEqual({
      cls: 'warn', text: '有功能没起来', railText: '2 个连接问题要你看一下。', panelText: '',
    })
    for (const text of [deskSituation(1, 0), deskSituation(0, 1), deskSituation(2, 1)]) {
      expect(nowStatusLine({ alive: true }, p('ok'), { text, stale: false, idle: false }, 2)).toEqual({ cls: 'ok', text })
      expect(nowStatusLine({ alive: true }, p('offline'), { text, stale: false }, 2)).toEqual({
        cls: 'warn', text: '微信发不出去', railText: text, panelText: text,
      })
    }
    expect(nowStatusLine({ alive: true }, p('ok'), { ...situation, stale: true }, 2).text).toBe('暂时读不到任务列表')
  })
  it('头像和面板采用同一句任务状态，读取失败时不推断另一台电脑掉线', () => {
    const situation = { text: '一件在做。', stale: false }
    expect(nowStatusLine({ alive: true }, p('ok'), situation)).toEqual({ cls: 'ok', text: situation.text })
    expect(nowStatusLine({ alive: true }, p('ok'), { ...situation, stale: true })).toEqual({ cls: 'unknown', text: '暂时读不到任务列表' })
    expect(nowStatusLine({ alive: false }, p('ok'), situation).text).toBe('CC 没在运行')
  })
  it('在家但不全好 ⇒ 黄点,说出是哪一类(2026-10-06;以前一律绿)', () => {
    expect(nowStatusLine({ alive: true }, p('offline'))).toEqual({ cls: 'warn', text: '微信发不出去' })
    expect(nowStatusLine({ alive: true }, p('degraded'))).toEqual({ cls: 'warn', text: '有功能没起来' })
    expect(nowStatusLine({ alive: true }, p('ok'))).toEqual({ cls: 'ok', text: '运行中' })
  })
  it('presence 够不着 ⇒ 红点 + 不在身边,即使 doctor 说 daemon 活着(与 CC 变暗同一信号)', () => {
    expect(nowStatusLine({ alive: true }, p('down'))).toEqual({ cls: 'bad', text: 'CC 不在身边' })
  })
  it('还没拉到(doctor 或 presence 尚未第一拍)⇒ 灰点「正在连接…」,既不报绿也不报红', () => {
    expect(nowStatusLine(null, null)).toEqual({ cls: 'unknown', text: '正在连接…' })
    expect(nowStatusLine({ alive: true }, null)).toEqual({ cls: 'unknown', text: '正在连接…' })
    expect(nowStatusLine(null, p('ok'))).toEqual({ cls: 'unknown', text: '正在连接…' })
  })
  it('daemon 没跑 ⇒ 红', () => { expect(nowStatusLine({ alive: false }, p('ok'))).toEqual({ cls: 'bad', text: 'CC 没在运行' }) })
  it('两边都通才绿', () => { expect(nowStatusLine({ alive: true }, p('ok'))).toEqual({ cls: 'ok', text: '运行中' }) })
})
