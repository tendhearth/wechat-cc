import { describe, expect, it } from 'vitest'
import { openTestDb } from '../../../lib/db'
import { makeWorkbenchStore } from './store'

// 做到条件成立为止(v80,spec 2026-10-20-workbench-until-design)
describe('store.goals', () => {
  const setup = () => {
    const db = openTestDb()
    const store = makeWorkbenchStore(db)
    const t = store.create({ title: 't', path: '/tmp/p', providerId: 'claude', ownerChatId: 'owner' })
    return { db, store, t }
  }
  it.each(['passed', 'exhausted'] as const)('话题只认最后一轮的真实检查 %s；同一次运行里又做一轮就作废', result => {
    const { db, store, t } = setup()
    const run = 'run-one'
    const turn = store.execution.accept(t.id, run, store.execution.choice(t.id))!
    store.execution.endTurn(turn, {})
    store.goals.create(t.id, { command: 'bun run test', maxRounds: 1 })
    store.goals.recordCheck(t.id, { checkedTurn: run + ':0', exit: result === 'passed' ? 0 : 1, rounds: 1 })
    store.goals.finish(t.id, result)
    const read = (live?: string) => store.goals.forRoster([t.id], () => live).get(t.id)
    expect(read('run-one:0')).toBe(result)
    expect(read('run-one:1')).toBeUndefined()
    expect(read('run-two:0')).toBeUndefined()
    db.query('UPDATE workbench_goals SET updated_at=updated_at+1 WHERE task_id=?').run(t.id)
    expect(read()).toBe(result)
    const next = store.execution.nextTurn(t.id, run)
    expect(read()).toBeUndefined()
    store.execution.endTurn(next, {})
    db.query('UPDATE workbench_goals SET updated_at=1 WHERE task_id=?').run(t.id)
    expect(read()).toBeUndefined()
  })

  it('create once, read back; no setter for the command', () => {
    const { store, t } = setup()
    expect(store.goals.get(t.id)).toBeNull()
    store.goals.create(t.id, { command: 'bun run test', maxRounds: 3 })
    expect(store.goals.get(t.id)).toMatchObject({ taskId: t.id, command: 'bun run test', maxRounds: 3, rounds: 0, status: 'active', lastExit: null, stopReason: null, checkedTurn: null })
    expect(() => store.goals.create(t.id, { command: 'rm -rf /', maxRounds: 3 })).toThrow()
    expect(store.goals.get(t.id)!.command).toBe('bun run test')
    expect(Object.keys(store.goals)).not.toContain('setCommand')
  })
  it('record a check and a status change', () => {
    const { store, t } = setup()
    store.goals.create(t.id, { command: 'x', maxRounds: 2 })
    store.goals.recordCheck(t.id, { checkedTurn: 'run1:1', exit: 1, rounds: 1 })
    expect(store.goals.get(t.id)).toMatchObject({ rounds: 1, lastExit: 1, checkedTurn: 'run1:1', status: 'active' })
    store.goals.finish(t.id, 'passed')
    expect(store.goals.get(t.id)).toMatchObject({ status: 'passed', stopReason: null })
    store.goals.finish(t.id, 'stopped', '归档了')
    expect(store.goals.get(t.id)).toMatchObject({ status: 'passed' })   // 结束过就不再变
  })
  it('max rounds must be 1–10', () => {
    const { store, t } = setup()
    expect(() => store.goals.create(t.id, { command: 'x', maxRounds: 0 })).toThrow()
    expect(() => store.goals.create(t.id, { command: 'x', maxRounds: 11 })).toThrow()
  })
})
