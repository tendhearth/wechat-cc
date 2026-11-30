import { expect, it, vi } from 'vitest'
import type { StandingGoal } from '@wechat-cc/protocol'
import { editGoalField, makeStandingGoalAttempt, renderStandingGoal, sendStandingGoalAttempt } from './standing-goals.js'

const goal: StandingGoal = {
  id:1,matterId:'abcdef12',original:'看首页',projectId:'web',source:'wechat',version:1,state:'queued',
  reason:null,reconcileRequestId:null,remainingToday:2,timeZone:'UTC',baseline:null,workspace:null,nextAt:0,
  definition:{title:'首页',understanding:'改首页',conditions:['看样式'],deadline:null,roundsPerDay:2,scope:'.'},
}

it('keeps locally edited fields when a newer goal version arrives and blocks stale submission',()=>{
  const draft = editGoalField(goal,null,'conditions','保留我的条件')
  const newer = {...goal,version:2,definition:{...goal.definition,title:'新版标题'}}
  expect(renderStandingGoal({goal},draft)).toContain('保留我的条件')
  const html = renderStandingGoal({goal:newer},draft)
  expect(html).toContain('保留我的条件')
  expect(html).toContain('新版标题')
  expect(html).toContain('目标已更新到第 2 版')
  expect(() => makeStandingGoalAttempt(newer,'save',draft)).toThrow('请先核对新版')
  const rebased = draft && {...draft,version:2}
  expect(makeStandingGoalAttempt(newer,'save',rebased)?.body).toMatchObject({expectedVersion:2,patch:{conditions:['保留我的条件']}})
})

it('checks the original receipt and resends the same goal write only when absent',async()=>{
  const attempt = makeStandingGoalAttempt(goal,'pause',null)!
  let found = false
  const invoke = vi.fn(async (method:'GET'|'POST',_path:string,_body?:Record<string,unknown>) => {
    if (method === 'GET') return {goal: found ? goal : null}
    if (!found) throw Error('timeout')
    return {goal}
  })
  await expect(sendStandingGoalAttempt(invoke,attempt,false)).rejects.toThrow('timeout')
  await expect(sendStandingGoalAttempt(invoke,attempt,true)).rejects.toThrow('timeout')
  const sent=invoke.mock.calls.filter(([method])=>method==='POST').map(([, ,body])=>body)
  expect(sent).toEqual([attempt.body,attempt.body])
  expect(sent[0]).toMatchObject({requestId:attempt.body.requestId,expectedVersion:1,action:'pause'})
  found=true
  await sendStandingGoalAttempt(invoke,attempt,true)
  expect(invoke.mock.calls.filter(([method])=>method==='POST')).toHaveLength(2)
  expect(invoke.mock.lastCall?.[1]).toContain('requestId='+attempt.body.requestId)
})

it('opens an explicitly selected history goal after the search pane is replaced', async () => {
  const {createWorkbenchController} = await import('./workbench.js')
  const invoke = vi.fn(async (_method:'GET'|'POST', path:string) => {
    if (path.startsWith('/v1/standing-goal?')) return {goal}
    return {tasks:[],providers:[],defaultProvider:null,canWechat:false}
  })
  const controller = createWorkbenchController({invokeWorkbenchApi:invoke,render:()=>{}})
  try {
    await controller.refresh()
    expect(invoke.mock.calls.map(call=>call[1])).not.toContain('/v1/standing-goals')
    await controller.selectTask(goal.matterId,true)
    expect(controller.state.standingGoal?.goal).toEqual(goal)
    await controller.refresh()
    expect(controller.state.standingGoal?.goal).toEqual(goal)
  } finally { controller.destroy() }
})
