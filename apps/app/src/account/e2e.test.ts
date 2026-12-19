import { afterEach, expect, it, vi } from 'vitest'
import { accountFixture, makeAccountFixture } from './e2e'
import { JOIN_FIXTURE_COMPUTER } from './join-fixture'

afterEach(() => vi.useRealTimers())

it('recognizes the single-computer fixture and waits for approval on its Mac mini', async () => {
  vi.useFakeTimers()
  const fixture = accountFixture('account-join-single')
  expect(fixture).toBe('account-join-single')
  const surface = makeAccountFixture(fixture!)
  const session = surface.session!
  await session.initialize()
  session.setForeground(true)
  await session.startDeviceLogin()
  await session.openBrowser(surface.openBrowser!)
  await vi.advanceTimersByTimeAsync(1000)
  const computers = session.getSnapshot().computers!
  expect(computers).toMatchObject([{ computerId: JOIN_FIXTURE_COMPUTER, name: 'Mac mini' }])

  const join = surface.join!
  join.bind(session.joinScope()!, async () => {})
  await join.enter({ ...computers[0]!, phoneName: 'iPhone' }, true)
  await vi.advanceTimersByTimeAsync(0)
  expect(join.getSnapshot()).toMatchObject({ phase: 'pending', label: 'Mac mini', code: 'PAB2CD' })
})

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
