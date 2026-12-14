import { expect, it, vi } from 'vitest'
import type { GoalWrite } from '@wechat-cc/protocol'
import { demoGoals } from './demo-goals'
import { sendGoalWrite } from './standing-goals'
import { BackendError } from './types'

const attempt: GoalWrite = {kind:'create',body:{
  requestId:'fixture-create', original:'Fit the small screen', projectId:'portfolio',
  definition:{title:'Small screen',understanding:'Fit the small screen',conditions:['No horizontal overflow'],deadline:null,roundsPerDay:2,scope:'.'},
}}

it('goal writes recover a lost create response by receipt and do not create it twice', async () => {
  const demo = demoGoals(() => 100)
  const write = vi.fn(async (input: GoalWrite) => {
    await demo.backend.write(input)
    throw new BackendError('timeout')
  })
  const backend = {...demo.backend,write}
  expect(await sendGoalWrite(backend,attempt,false)).toMatchObject({id:1})
  expect(await sendGoalWrite(backend,attempt,true)).toMatchObject({id:1})
  expect(write.mock.calls).toEqual([[attempt]])
  expect((await demo.backend.list({})).goals).toHaveLength(1)
})

it('a goal write with no receipt resends the original ID and body, and a version conflict is definitive', async () => {
  const demo = demoGoals(() => 100)
  const receipt = vi.fn(demo.backend.receipt)
  const write = vi.fn(demo.backend.write).mockRejectedValueOnce(new BackendError('offline'))
  const backend = {...demo.backend,write,receipt}
  await expect(sendGoalWrite(backend,attempt,false)).rejects.toMatchObject({code:'offline'})
  expect(await sendGoalWrite(backend,attempt,true)).toMatchObject({id:1})
  expect(write.mock.calls).toEqual([[attempt],[attempt]])
  receipt.mockClear()
  const stale: GoalWrite = {kind:'update',body:{id:1,expectedVersion:0,requestId:'stale-update',patch:{understanding:'New wording'}}}
  await expect(sendGoalWrite(backend,stale,false)).rejects.toMatchObject({code:'goal_version_conflict'})
  expect(receipt).not.toHaveBeenCalled()
})

it('the isolated check fixture requires the displayed fingerprint and clears the decision after approval', async () => {
  const demo = demoGoals(() => 100)
  demo.seed('check')
  const {goal} = await demo.backend.read('demo-goal-1')
  expect(goal).toMatchObject({state:'decision', checkProposal:{command:'bun test web/'}})
  const approve = (fingerprint: string): GoalWrite => ({
    kind:'control', body:{id:1, expectedVersion:1, requestId:'approve-check', action:'approve-check', fingerprint},
  })
  await expect(demo.backend.write(approve('stale'))).rejects.toMatchObject({code:'goal_decision_stale'})
  await expect(demo.backend.write(approve(goal!.checkProposal!.fingerprint))).resolves.toMatchObject({state:'queued'})
  expect((await demo.backend.read('demo-goal-1')).goal?.checkProposal).toBeUndefined()
})
