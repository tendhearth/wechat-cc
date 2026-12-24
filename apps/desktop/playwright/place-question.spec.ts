// 话题当骨架 3c:拿不准的归属在「地方」那一行上问一下;答「是,以后叫 X」后那一行变成话题行,下面灰字「原来叫」。
import { test, expect } from './fixtures'
import { placeItem, placeRow, routePlaces } from './roster-fixture'

test.beforeEach(async ({ page, shim }) => {
  await shim.invoke('demo.seed', { daemonAlive: true })
  await page.route('**/v1/protocol/capabilities', route => route.fulfill({ json: { routes: 'v1', topics: 'v1' } }))
})

test('问题一行画在那一行下面,点推荐的那个 ⇒ 送回答、刷新后变成「原来叫」(锁按钮见单测)', async ({ page, shimUrl }) => {
  const question = { id: 3, text: '这是 1in8b 吗?', choices: [
    { answer: 'yes_rename', label: '是,以后叫 lifelot' }, { answer: 'yes', label: '是,还叫 1in8b' },
    { answer: 'no', label: '不是' }, { answer: 'later', label: '先不管' }] }
  let answered: unknown = null
  await routePlaces(page, () => answered
    ? [placeItem('lifelot', { moving: false, status: 'done', formerly: '1in8b' })]
    : [placeItem('lifelot', { moving: false, status: 'done', question })])
  await page.route('**/v1/places/answer', async route => {
    answered = route.request().postDataJSON()
    await route.fulfill({ json: { ok: true } })
  })
  await page.goto(shimUrl)
  const row = placeRow(page, 'lifelot')
  const group = row.getByRole('group', { name: '这是 1in8b 吗?' })
  await expect(group).toBeVisible()
  await expect(group.getByRole('button')).toHaveText(['是,以后叫 lifelot', '是,还叫 1in8b', '不是', '先不管'])
  await group.getByRole('button', { name: '是,以后叫 lifelot' }).click()
  await expect(row.locator('.place-formerly')).toHaveText('原来叫 1in8b')
  await expect(row.locator('.place-question')).toHaveCount(0)
  expect(answered).toEqual({ id: 3, answer: 'yes_rename' })
})
