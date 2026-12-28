import { expect, it } from 'vitest'
import { openTestDb } from '../../lib/db'
import { makeWorkbenchStore } from '../../adapters/store/workbench/store'
import { taskReport } from './topic-evidence'

it('只摘原任务最后一轮的执行者回报，屏蔽凭据和绝对路径，不能混进工具输出或其他人的消息', () => {
  const db = openTestDb(), store = makeWorkbenchStore(db)
  const { id } = store.create({ title: '核对登录', path: '/Users/owner/login', providerId: 'codex', ownerChatId: 'owner' })
  const first = store.execution.accept(id, 'first', store.execution.choice(id))!
  store.addEvent(id, 'user', '验一下', null, 'first')
  store.addEvent(id, 'text', '检查了 3 项。 /Users/owner/login/result.txt Authorization: Bearer SECRET1234', null, 'first')
  store.addEvent(id, 'tool_call', 'PRIVATE_LOG', null, 'first')
  store.execution.endTurn(first, {})
  expect(taskReport(db, 'owner', id)).toContain('检查了 3 项')
  expect(taskReport(db, 'owner', id)).not.toMatch(/PRIVATE_LOG|owner|SECRET1234/)
  expect(taskReport(db, 'other', id)).toBeUndefined()
  const next = store.execution.nextTurn(id, 'first')
  expect(taskReport(db, 'owner', id)).toBeUndefined()
  store.execution.endTurn(next, {})
  expect(taskReport(db, 'owner', id)).toBeUndefined()
})
