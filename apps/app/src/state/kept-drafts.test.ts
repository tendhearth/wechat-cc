import { afterEach, beforeEach, expect, it, vi } from 'vitest'

let disk: string | null, broken: boolean
/** App 被系统清掉再打开:模块全新,只有那个小文件还在。 */
async function open() {
  vi.resetModules()
  const drafts = await import('./drafts')
  drafts.keepDraftsIn({ read: () => { if (broken) throw Error('io'); return disk }, write: text => { if (broken) throw Error('io'); disk = text } })
  return drafts
}
const A = 'scope-a', B = 'scope-b'
beforeEach(() => { disk = null; broken = false; vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

it('写到一半被系统清掉 ⇒ 再打开还在原来那一处;清空的不回来', async () => {
  let d = await open()
  d.setPairingScope(A)
  d.setDraft('chat', '晚上提醒我'); d.setDraft('terminal:s1', '先别合并'); d.setDraft('new', '删掉了'); d.setDraft('new', '')
  vi.advanceTimersByTime(500)
  d = await open()
  d.setPairingScope(A)
  expect([d.getDraft('chat'), d.getDraft('terminal:s1'), d.getDraft('new')]).toEqual(['晚上提醒我', '先别合并', ''])
})

it('退到后台那一刻就写下,不等', async () => {
  let d = await open()
  d.setPairingScope(A); d.setDraft('chat', '刚打的字')
  expect(disk).toBeNull()
  d.flushDrafts()
  d = await open(); d.setPairingScope(A)
  expect(d.getDraft('chat')).toBe('刚打的字')
})

it('发出去没等到回音就被清掉 ⇒ 再点发送还是同一个 id;发成功的不回来', async () => {
  let d = await open()
  d.setPairingScope(A)
  d.setDraft('chat', '重启服务')
  const id = d.requestIdFor('chat', '重启服务')
  d.setDraft('m1', '发成功的'); d.requestIdFor('m1', '发成功的'); d.deleteDraft('m1'); d.flushDrafts()
  d = await open(); d.setPairingScope(A)
  expect(d.requestIdFor('chat', '重启服务')).toBe(id)
  expect(d.getDraft('m1')).toBe('')
})

it('放回来没动过的认得是上次那份;重新打的同一句话不算', async () => {
  let d = await open()
  d.setPairingScope(A); d.setDraft('m1', '再加一个测试')
  const sent = d.getDraftStamp('m1')
  d.flushDrafts()
  d = await open(); d.setPairingScope(A)
  expect(d.sameDraftStamp(sent, d.getDraftStamp('m1'))).toBe(true)
  d.setDraft('m1', '再加一个测试')
  expect(d.sameDraftStamp(sent, d.getDraftStamp('m1'))).toBe(false)
})

it('每台电脑各是各的;移除那台、解除配对 ⇒ 本机那份跟着删', async () => {
  let d = await open()
  d.setPairingScope(A); d.setDraft('chat', '给家里那台')
  d.setPairingScope(B, true); d.setDraft('chat', '给办公室那台'); d.flushDrafts()
  d = await open(); d.setPairingScope(B)
  expect(d.getDraft('chat')).toBe('给办公室那台')
  d.setPairingScope(A, true)
  expect(d.getDraft('chat')).toBe('给家里那台')
  d.discardPairingDrafts(B)
  expect(disk).not.toContain('办公室')
  d.setPairingScope('none')
  expect(disk).toBe('{}')
})

it('暂时连不上(revoked)不删;演示里写的不留', async () => {
  let d = await open()
  d.setPairingScope(A); d.setDraft('chat', '还没发')
  d.setPairingScope('revoked'); d.setDraft('chat', '演示里写的'); d.flushDrafts()
  expect(disk).not.toContain('演示')
  d = await open(); d.setPairingScope(A)
  expect(d.getDraft('chat')).toBe('还没发')
})

it('30 天没动的、文件坏了的都当没有;读写不了也照样能写', async () => {
  vi.setSystemTime(0)
  let d = await open()
  d.setPairingScope(A); d.setDraft('chat', '很久以前'); d.flushDrafts()
  vi.setSystemTime(31 * 86400_000)
  d = await open(); d.setPairingScope(A)
  expect(d.getDraft('chat')).toBe('')
  disk = '{"scope-a":{"at":'
  d = await open(); d.setPairingScope(A)
  expect(d.getDraft('chat')).toBe('')
  broken = true
  d = await open(); d.setPairingScope(A); d.setDraft('chat', '照样写'); d.flushDrafts()
  expect(d.getDraft('chat')).toBe('照样写')
})
