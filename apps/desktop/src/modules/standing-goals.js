// @ts-check
import { V1, v1 } from '../daemon-client.js'
import { escapeWorkbenchHtml as html } from './workbench-markdown.js'

/** @typedef {import('@wechat-cc/protocol').StandingGoal} Goal */
/** @typedef {import('@wechat-cc/protocol').StandingGoalAction} Action */
/** @typedef {{goal:Goal, receipt?:{evidence?:string,receipt?:string}}} GoalDetail */
/** @typedef {(method:'GET'|'POST',path:string,body?:Record<string,unknown>)=>Promise<unknown>} Invoke */

export const goalStatus = {
  queued: '排队中', running: '在做', paused: '已暂停', decision: '等你定',
  review: '可以看了', achieved: '已达成', ended: '已结束',
}

/** @param {Invoke} invoke */
export async function listStandingGoals(invoke) {
  /** @type {Goal[]} */
  const goals = []
  /** @type {number|undefined} */
  let cursor
  try {
    do {
      /** @type {{goals:Goal[],nextCursor:number|null}} */
      const page = /** @type {any} */ (await v1(invoke,V1.standingGoals.list,{query:{cursor}}))
      if (!Array.isArray(page?.goals)) break
      goals.push(...page.goals)
      if (!Number.isSafeInteger(page.nextCursor) || Number(page.nextCursor) <= (cursor ?? 0)) break
      cursor = page.nextCursor ?? undefined
    } while (cursor)
  } catch { /* Older daemon. */ }
  return goals
}

/** @param {Invoke} invoke @param {string} matterId */
export async function readStandingGoal(invoke, matterId) {
  return /** @type {GoalDetail} */ (await v1(invoke,V1.standingGoals.read,{query:{matterId}}))
}

/** @param {GoalDetail} detail */
export function renderStandingGoal({goal,receipt}) {
  const {definition:d} = goal
  const finished = goal.state === 'ended' || goal.state === 'achieved'
  const holding = goal.reason === '正在停。'
  let diff = ''
  try { diff = receipt?.evidence ? JSON.parse(receipt.evidence).diff ?? '' : '' } catch { /* Old receipt. */ }
  const action = goal.state === 'queued' || goal.state === 'running' ? ['pause','暂停'] : ['paused','decision'].includes(goal.state) ? ['resume','继续'] : null
  return `<section class="wb-content-inner">
    <header class="wb-task-head"><div><h2>${html(d.title)}</h2><p role="status">${html(goal.reason ?? goalStatus[goal.state])}</p></div></header>
    <div class="wb-task-head-actions">${!finished && action ? `<button type="button" class="wb-btn" data-action="standing-goal-${action[0]}"${holding ? ' disabled' : ''}>${action[1]}</button>` : ''}
    ${!finished ? '<button type="button" class="wb-btn" data-action="standing-goal-end">结束</button>' : ''}</div>
    ${diff ? `<details class="wb-disclosure"><summary>看改动</summary><pre>${html(diff)}</pre></details>` : ''}
    <details class="wb-disclosure" data-timeline-disclosure id="wb-standing-goal-definition"><summary>我理解的目标</summary>
      <p>你的原话　${html(goal.original)}</p>
      <p>${goal.source === 'wechat' ? '来自微信' : '来自桌面'} · 第 ${goal.version} 版 · 今天还剩 ${goal.remainingToday} 轮</p>
      <form id="wb-standing-goal-form">
        <label>标题 <input name="title" maxlength="160" value="${html(d.title)}" required></label>
        <label>CC 的理解 <textarea name="understanding" maxlength="4000" required>${html(d.understanding)}</textarea></label>
        <label>完成条件 <textarea name="conditions" required>${html(d.conditions.join('\n'))}</textarea></label>
        <label>截止 <input name="deadline" value="${d.deadline === null ? '' : new Date(d.deadline).toISOString()}" placeholder="留空表示不限"></label>
        <label>每日轮数 <input type="number" name="roundsPerDay" min="1" max="2" value="${d.roundsPerDay}" required></label>
        <label>项目内的范围 <input name="scope" value="${html(d.scope)}" required></label>
        ${finished ? '' : '<button type="submit" class="wb-btn">保存目标</button>'}
      </form>
    </details>
  </section>`
}

/** @param {Invoke} invoke @param {Goal} goal @param {Action|FormData} change */
export async function changeStandingGoal(invoke, goal, change) {
  const body = {id:goal.id, expectedVersion:goal.version, requestId:crypto.randomUUID()}
  if (typeof change === 'string') return v1(invoke,V1.standingGoals.control,{body:{...body,action:change}})
  const deadline = String(change.get('deadline') ?? '').trim()
  if (deadline && !/(?:Z|[+-]\d{2}:\d{2})$/.test(deadline)) throw Error('截止时间请带时区。')
  const patch = {
    title:String(change.get('title')), understanding:String(change.get('understanding')),
    conditions:String(change.get('conditions')).split('\n').map(s=>s.trim()).filter(Boolean),
    deadline:deadline ? Date.parse(deadline) : null, roundsPerDay:Number(change.get('roundsPerDay')),
    scope:String(change.get('scope')),
  }
  if (patch.deadline !== null && !Number.isFinite(patch.deadline)) throw Error('请核对截止时间。')
  return v1(invoke,V1.standingGoals.update,{body:{...body,patch}})
}
