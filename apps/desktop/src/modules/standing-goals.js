// @ts-check
import { V1, v1 } from '../daemon-client.js'
import { availableGoalDeadlineOptions, formatGoalDeadline, goalDeadlineHint, goalDeadlineOptions, resolveGoalDeadline } from '../generated/goal-deadline.js'
import { escapeWorkbenchHtml as html } from './workbench-markdown.js'

/** @typedef {import('@wechat-cc/protocol').StandingGoal} Goal */
/** @typedef {import('@wechat-cc/protocol').StandingGoalAction} Action */
/** @typedef {{goal:Goal, receipt?:{evidence?:string,receipt?:string}}} GoalDetail */
/** @typedef {{version:number, fields:Record<string,string>}} GoalDraft */
/** @typedef {{kind:'control'|'update',draft?:GoalDraft,body:{id:number,expectedVersion:number,requestId:string}&Record<string,unknown>}} GoalAttempt */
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

/** @param {Goal} goal */
function definitionFields(goal) {
  const {definition:d} = goal
  return {...d,checkCommand:d.checkCommand ?? '',conditions:d.conditions.join('\n'),deadline:d.deadline === null ? '' : new Date(d.deadline).toISOString(),roundsPerDay:String(d.roundsPerDay)}
}

/** @param {GoalDetail} detail @param {GoalDraft|null} [draft] @param {GoalAttempt|null} [pending] @param {boolean} [enabled] */
export function renderStandingGoal({goal,receipt}, draft = null, pending = null, enabled = true) {
  const d = {...definitionFields(goal), ...draft?.fields}
  const conflict = draft && draft.version !== goal.version
  const finished = goal.state === 'ended' || goal.state === 'achieved'
  const deadline = Date.parse(d.deadline)
  const holding = goal.reason === '正在停。'
  let diff = '', checkFailure = ''
  try {
    const evidence = receipt?.evidence && JSON.parse(receipt.evidence)
    diff = evidence?.diff ?? ''
    checkFailure = evidence?.checkFailure ?? ''
  } catch { /* Old receipt. */ }
  const check = goal.checkProposal
  const canCheck = enabled && !finished && !holding && !pending && !goal.reconcileRequestId && goal.state !== 'running'
  const action = !enabled ? null : goal.state === 'queued' || goal.state === 'running' ? ['pause','暂停'] : ['paused','decision'].includes(goal.state) ? ['resume','继续'] : null
  return `<section class="wb-content-inner">
    <header class="wb-task-head"><div><h2>${html(goal.definition.title)}</h2><p role="status">${html(goal.reason ?? goalStatus[goal.state])}</p></div></header>
    ${pending ? '<p role="status">上次操作还没确认。<button type="button" class="wb-btn" data-action="standing-goal-retry">核对或重试</button></p>' : ''}
    <div class="wb-task-head-actions">${!finished && action ? `<button type="button" class="wb-btn" data-action="standing-goal-${action[0]}"${(holding || pending || goal.reconcileRequestId) ? ' disabled' : ''}>${action[1]}</button>` : ''}
    ${enabled && !finished ? `<button type="button" class="wb-btn" data-action="standing-goal-end"${pending ? ' disabled' : ''}>结束</button>` : ''}</div>
    ${goal.reconcileRequestId ? `<p>请核对请求 <code>${html(goal.reconcileRequestId)}</code>，并确认写者已经退出。</p>
      <button type="button" class="wb-btn" data-action="standing-goal-reconcile" data-round-request-id="${html(goal.reconcileRequestId)}">确认已退出</button>` : ''}
    ${goal.definition.checkCommand ? `<p>检查命令 <code>${html(goal.definition.checkCommand)}</code></p>` : ''}
    ${check && enabled ? `<div>
      <p>检查没过时，后续轮次会收到退出状态。</p>
      <details><summary>文件指纹</summary><pre>${html([...check.files.map(file => file.path + '  ' + file.sha256),
        '输入 SHA-256  ' + check.inputSha256, 'Bun SHA-256  ' + check.runtimeSha256].join('\n'))}</pre></details>
      <button type="button" class="wb-btn" data-action="standing-goal-approve-check" data-fingerprint="${html(check.fingerprint)}"${canCheck ? '' : ' disabled'}>确认这条检查命令</button>
    </div>` : canCheck && goal.definition.checkCommand ? '<button type="button" class="wb-btn" data-action="standing-goal-check">现在核对</button>' : ''}
    ${checkFailure ? `<details class="wb-disclosure"><summary>检查摘要</summary><pre>${html(checkFailure)}</pre></details>` : ''}
    ${diff ? `<details class="wb-disclosure" data-timeline-disclosure id="wb-standing-goal-diff"><summary>看改动</summary><pre>${html(diff)}</pre></details>` : ''}
    <details class="wb-disclosure" data-timeline-disclosure id="wb-standing-goal-definition"><summary>我理解的目标</summary>
      <p>你的原话　${html(goal.original)}</p>
      <p>${goal.source === 'wechat' ? '来自微信' : goal.source === 'app' ? '来自 App' : '来自桌面'} · 第 ${goal.version} 版 · 今天还剩 ${goal.remainingToday} 轮</p>
      ${conflict ? `<p role="status">目标已更新到第 ${goal.version} 版。你的输入还在，可以把它保留到新版再核对。</p>
        <button type="button" class="wb-btn" data-action="standing-goal-rebase">保留输入并使用新版</button>` : ''}
      <form id="wb-standing-goal-form">
        <label>标题 <input id="wb-goal-title" name="title" maxlength="160" value="${html(d.title)}" required></label>
        <label>CC 的理解 <textarea id="wb-goal-understanding" name="understanding" maxlength="4000" required>${html(d.understanding)}</textarea></label>
        <label>完成条件 <textarea id="wb-goal-conditions" name="conditions">${html(d.conditions)}</textarea></label>
        <label>检查命令（可选） <input id="wb-goal-checkCommand" name="checkCommand" maxlength="300" value="${html(d.checkCommand)}" placeholder="bun test web/"></label>
        <div class="wb-goal-deadline" role="group" aria-labelledby="wb-goal-deadline-label">
          <span id="wb-goal-deadline-label">截止</span>
          <output id="wb-goal-deadline">${html(formatGoalDeadline(Number.isFinite(deadline) ? deadline : null, goal.timeZone, true))}</output>
          ${finished || !enabled ? '' : `<div class="wb-goal-deadline-options">${availableGoalDeadlineOptions(Date.now(), goal.timeZone).map(option =>
            `<button type="button" class="wb-btn" id="wb-goal-deadline-${option.id}" data-action="standing-goal-deadline" data-option="${option.id}"${pending ? ' disabled' : ''}>${option.zh}</button>`
          ).join('')}</div><small>${html(goalDeadlineHint.zh)}</small>`}
        </div>
        <label>每日轮数 <input type="number" id="wb-goal-roundsPerDay" name="roundsPerDay" min="1" max="2" value="${html(d.roundsPerDay)}" required></label>
        <label>项目内的范围 <input id="wb-goal-scope" name="scope" value="${html(d.scope)}" required></label>
        ${finished || !enabled ? '' : `<button type="submit" class="wb-btn"${conflict || pending ? ' disabled' : ''}>保存目标</button>`}
      </form>
    </details>
  </section>`
}

/** @param {Storage|null} storage */
export function standingGoalEdits(storage) {
  /** @type {Map<string,GoalDraft|GoalAttempt|null>} */
  const entries = new Map()
  /** @param {Goal} goal @param {'draft'|'attempt'} kind */
  const key = (goal,kind) => `wb.standing-goal.${goal.matterId}.${kind}`
  /** @param {string} id */
  const read = id => {
    if (!entries.has(id)) {
      try { entries.set(id,JSON.parse(storage?.getItem(id) ?? 'null')) }
      catch { entries.set(id,null) }
    }
    return entries.get(id) ?? null
  }
  /** @param {string} id @param {GoalDraft|GoalAttempt|null} value */
  const save = (id,value) => {
    entries.set(id,value)
    try { if (value) storage?.setItem(id,JSON.stringify(value)); else storage?.removeItem(id) }
    catch { /* Keep the current window's copy. */ }
  }
  return {
    /** @param {Goal} goal */
    draft: goal => /** @type {GoalDraft|null} */ (read(key(goal,'draft'))),
    /** @param {Goal} goal */
    attempt: goal => /** @type {GoalAttempt|null} */ (read(key(goal,'attempt'))),
    /** @param {Goal} goal @param {GoalDraft|null} value */
    saveDraft: (goal,value) => save(key(goal,'draft'),value),
    /** @param {Goal} goal @param {GoalAttempt|null} value */
    saveAttempt: (goal,value) => save(key(goal,'attempt'),value),
  }
}

/** @param {Goal} goal @param {GoalDraft|null} draft @param {string} name @param {string} value */
export function editGoalField(goal,draft,name,value) {
  const base = /** @type {Record<string,string>} */ (definitionFields(goal))
  if (!Object.hasOwn(base,name)) return draft
  const fields = {...draft?.fields,[name]:value}
  if ((!draft || draft.version === goal.version) && base[name] === value) delete fields[name]
  return Object.keys(fields).length ? {version:draft?.version ?? goal.version,fields} : null
}

/** @param {Goal} goal @param {GoalDraft|null} draft @param {string|undefined} optionId @param {number} [now] */
export function editGoalDeadline(goal, draft, optionId, now = Date.now()) {
  const option = goalDeadlineOptions.find(option => option.id === optionId)
  if (!option) return draft
  const timestamp = resolveGoalDeadline(option.id, now, goal.timeZone)
  if (timestamp === null && option.id !== 'none') return draft
  return editGoalField(goal, draft, 'deadline', timestamp === null ? '' : new Date(timestamp).toISOString())
}

/** @param {Goal} goal @param {Action|'save'} change @param {GoalDraft|null} draft @param {string} [roundRequestId] @returns {GoalAttempt|null} */
export function makeStandingGoalAttempt(goal, change, draft, roundRequestId) {
  const body = {id:goal.id, expectedVersion:goal.version, requestId:crypto.randomUUID()}
  if (change !== 'save') return {kind:'control',body:{...body,action:change,...(change === 'reconcile' ? {roundRequestId,writerExited:true} : change === 'approve-check' ? {fingerprint:roundRequestId} : {})}}
  if (!draft) return null
  if (draft.version !== goal.version) throw Error('目标已经变了。请先核对新版。')
  const {deadline,conditions,roundsPerDay,checkCommand,...patch} = draft.fields
  if (deadline && (!/(?:Z|[+-]\d{2}:\d{2})$/.test(deadline.trim()) || !Number.isFinite(Date.parse(deadline)))) throw Error('请核对截止时间和时区。')
  return {kind:'update', draft, body:{...body,patch:{...patch,
    ...(checkCommand === undefined ? {} : {checkCommand:checkCommand.trim() || null}),
    ...(conditions === undefined ? {} : {conditions:conditions.split('\n').map(s=>s.trim()).filter(Boolean)}),
    ...(deadline === undefined ? {} : {deadline:deadline.trim() ? Date.parse(deadline) : null}),
    ...(roundsPerDay === undefined ? {} : {roundsPerDay:Number(roundsPerDay)}),
  }}}
}

const refusal = /\b(?:invalid_goal|goal_(?:not_found|version_conflict|request_conflict|state_conflict|decision_stale)|standing_goals_off)\b/

/** @param {Invoke} invoke @param {GoalAttempt} attempt @param {boolean} retry */
export async function sendStandingGoalAttempt(invoke,attempt,retry) {
  const lookup = async () => {
    const result = /** @type {{goal:Goal|null}} */ (await v1(invoke,V1.standingGoals.read,{query:{id:attempt.body.id,requestId:attempt.body.requestId}}))
    return !!result.goal
  }
  if (retry && await lookup()) return
  try {
    await v1(invoke,V1.standingGoals[attempt.kind],{body:attempt.body})
  } catch (error) {
    if (refusal.test(String(error))) throw error
    if (await lookup().catch(() => false)) return
    throw error
  }
}

/** @param {unknown} error */
export function standingGoalRefused(error) { return refusal.test(String(error)) }
