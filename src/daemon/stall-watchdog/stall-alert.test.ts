import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { alertRecipients, appendStallIncident, formatDuration, recoveredText, stalledText, STALL_INCIDENTS_FILE } from './stall-alert'

let dir = ''
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); dir = '' })

describe('卡死报警的话 —— 给最终用户看', () => {
  it('在等权限框:说清楚去哪、点什么', () => {
    const t = stalledText({ machine: 'homes-mac-mini', stalledForMs: 45_000, waitingOnFile: true })
    expect(t).toBe('「homes-mac-mini」上的 Tendhearth CC 卡住了,已经 45 秒没反应,微信和手机 App 暂时不会回你。看起来它在等这台电脑屏幕上的一个系统权限框 —— 到屏幕前点「允许」就会恢复。恢复了我再告诉你。')
  })
  it('原因不明:不瞎猜', () => {
    expect(stalledText({ machine: 'm', stalledForMs: 30_000, waitingOnFile: false })).toContain('原因还不清楚')
  })
  it('恢复', () => {
    expect(recoveredText({ machine: 'm', stalledForMs: 200_000 })).toBe('「m」上的 Tendhearth CC 恢复了(刚才卡了约 3 分钟)。')
  })
  it('不出现技术词', () => {
    const all = [stalledText({ machine: 'm', stalledForMs: 1, waitingOnFile: true }), stalledText({ machine: 'm', stalledForMs: 1, waitingOnFile: false }), recoveredText({ machine: 'm', stalledForMs: 1 })].join('\n')
    for (const w of ['pid', '线程', 'thread', 'daemon', 'openat', 'Seat', 'Epoch', 'Hand', '心跳']) expect(all).not.toContain(w)
  })
  it('时长:一分半以内说秒,以上说约几分钟', () => {
    expect(formatDuration(30_000)).toBe('30 秒')
    expect(formatDuration(89_000)).toBe('89 秒')
    expect(formatDuration(600_000)).toBe('约 10 分钟')
  })
})

describe('发给谁、记在哪', () => {
  it('收件人和开机通知同一套:admins 优先,没有就 allowFrom,读不到 ⇒ 空', () => {
    dir = mkdtempSync(join(tmpdir(), 'stall-alert-'))
    expect(alertRecipients(dir)).toEqual([])
    writeFileSync(join(dir, 'access.json'), JSON.stringify({ allowFrom: ['a@im.wechat'] }))
    expect(alertRecipients(dir)).toEqual(['a@im.wechat'])
    writeFileSync(join(dir, 'access.json'), JSON.stringify({ admins: ['o@im.wechat'], allowFrom: ['a@im.wechat'] }))
    expect(alertRecipients(dir)).toEqual(['o@im.wechat'])
  })
  it('事故流水一行一条', () => {
    dir = mkdtempSync(join(tmpdir(), 'stall-alert-'))
    appendStallIncident(dir, { ts: 't1', kind: 'stalled', stalledForMs: 30_000, frames: ['openat'], waitingOnFile: true, notified: 1 })
    appendStallIncident(dir, { ts: 't2', kind: 'recovered', stalledForMs: 40_000, notified: 1 })
    const lines = readFileSync(join(dir, STALL_INCIDENTS_FILE), 'utf8').trim().split('\n').map(l => JSON.parse(l))
    expect(lines.map(l => l.kind)).toEqual(['stalled', 'recovered'])
  })
})
