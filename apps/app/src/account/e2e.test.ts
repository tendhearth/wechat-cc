import { afterEach, expect, it, vi } from 'vitest'
import { makeAccountFixture } from './e2e'

afterEach(() => vi.useRealTimers())

it('the deletion fixture waits for a separate browser approval after opening the browser', async () => {
  vi.useFakeTimers()
  const surface = makeAccountFixture('account-delete')
  const session = surface.session!
  const open = surface.openBrowser!
  await session.initialize()
  session.setForeground(true)
  await session.startDeviceLogin()
  expect(session.getSnapshot().userCode).toBe('ABCD-EFGH')
  await session.openBrowser(open)
  await vi.advanceTimersByTimeAsync(1000)
  expect(session.getSnapshot().phase).toBe('signedIn')

  await session.startDeletion()
  expect(session.getSnapshot().userCode).toBe('JKLM-NPQR')
  await session.openBrowser(open)
  await vi.advanceTimersByTimeAsync(1000)
  expect(session.getSnapshot()).toMatchObject({ phase: 'deleteDevice', browserAwaitingApproval: true })
  expect(session.getSnapshot().notice).toBeUndefined()
  surface.approveDeletionInFixture!()
  await vi.advanceTimersByTimeAsync(1000)
  expect(session.getSnapshot()).toEqual({ phase: 'signedOut', notice: 'deleted' })
})
