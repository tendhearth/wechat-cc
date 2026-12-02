import { expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import type { StandingGoal } from '@wechat-cc/protocol'
import { GOAL_DEADLINE_JS, renderGoalDeadline } from '../../../../scripts/gen-routes'
import { editGoalDeadline, editGoalField, makeStandingGoalAttempt, renderStandingGoal, sendStandingGoalAttempt } from './standing-goals.js'

const goal: StandingGoal = {
  id:1,matterId:'abcdef12',original:'看首页',projectId:'web',source:'wechat',version:1,state:'queued',
  reason:null,reconcileRequestId:null,remainingToday:2,timeZone:'UTC',baseline:null,workspace:null,nextAt:0,
  definition:{title:'首页',understanding:'改首页',conditions:['看样式'],deadline:null,roundsPerDay:2,scope:'.'},
}

it('uses the same deadline helpers as the app', () => {
  expect(readFileSync(GOAL_DEADLINE_JS, 'utf8').replace(/\r\n/g, '\n')).toBe(renderGoalDeadline())
})

it('displays a custom deadline, applies a shortcut, and clears the saved deadline', () => {
  const existing = {
    ...goal, timeZone: 'America/Los_Angeles',
    definition: { ...goal.definition, deadline: Date.parse('2026-12-05T02:35:00Z') },
  }
  const html = renderStandingGoal({goal: existing})
  expect(html).toContain('12 月 4 日 周五 18:35')
  expect(html).not.toContain('name="deadline"')
  const tonight = editGoalDeadline(existing, null, 'tonight', Date.parse('2026-12-04T02:00:00Z'))
  expect(renderStandingGoal({goal: existing}, tonight)).toContain('12 月 3 日 周四 21:00')
  expect(makeStandingGoalAttempt(existing, 'save', tonight)?.body.patch)
    .toEqual({ deadline: Date.parse('2026-12-04T05:00:00Z') })
  const cleared = editGoalDeadline(existing, tonight, 'none')
  expect(renderStandingGoal({goal: existing}, cleared)).toContain('<output id="wb-goal-deadline">不设</output>')
  expect(makeStandingGoalAttempt(existing, 'save', cleared)?.body.patch).toEqual({ deadline: null })
})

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

it('hides tonight after the cutoff and preserves the draft on a stale click', () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    vi.setSystemTime(Date.parse('2026-12-04T20:59:00Z'))
    expect(renderStandingGoal({goal})).toContain('id="wb-goal-deadline-tonight"')
    vi.setSystemTime(Date.parse('2026-12-04T21:01:00Z'))
    const draft = editGoalDeadline(goal, null, 'tomorrow')
    expect(renderStandingGoal({goal}, draft)).not.toContain('id="wb-goal-deadline-tonight"')
    expect(renderStandingGoal({goal}, draft)).toContain('id="wb-goal-deadline-none"')
    expect(editGoalDeadline(goal, draft, 'tonight')).toBe(draft)
  } finally {
    vi.useRealTimers()
  }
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

it('shows the check command and bound fingerprints before sending a separate approval', () => {
  const checkProposal = {command:'bun test web/',fingerprint:'a'.repeat(64),inputSha256:'b'.repeat(64),
    runtimeSha256:'c'.repeat(64),files:[{path:'web',sha256:'d'.repeat(64)}]}
  const pending = {...goal,state:'decision' as const,definition:{...goal.definition,checkCommand:checkProposal.command},checkProposal}
  const page = renderStandingGoal({goal:pending})
  expect(page).toContain(checkProposal.command)
  expect(page).toContain(checkProposal.files[0]!.sha256)
  expect(page).toContain('确认这条检查命令')
  expect(makeStandingGoalAttempt(pending,'approve-check',null,checkProposal.fingerprint)?.body)
    .toMatchObject({action:'approve-check',fingerprint:checkProposal.fingerprint,expectedVersion:pending.version})
  expect(renderStandingGoal({goal:{...pending,state:'paused',checkProposal:undefined}})).toContain('现在核对')
})
