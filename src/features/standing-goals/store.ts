import { createHash, randomUUID } from 'node:crypto'
import type { GoalCheckProposal, StandingGoal, StandingGoalAction, StandingGoalDefinition, StandingGoalError, StandingGoalState } from '@wechat-cc/protocol'
import type { Db } from '../../lib/db'
import type { MatterStore } from '../../ports/matters'
import { parseGoalCheck } from './check-command'

export const ROUND_MS = 5 * 60_000
export const MACHINE_LIMIT = 5
export const GOAL_LIMIT = 2
export const GOAL_EXECUTOR_UNAVAILABLE = 'CC 还不能自己动手，先帮你记着。'

export class GoalError extends Error {
  constructor(readonly code: StandingGoalError, readonly latest?: StandingGoal) { super(code) }
}

export interface GoalRow {
  id: number
  matter_id: string
  owner: string
  source: StandingGoal['source']
  original: string
  definition: string
  project_id: string
  project_path: string
  time_zone: string
  version: number
  state: StandingGoalState
  reason: string | null
  workspace: string | null
  baseline: string | null
  executor: string | null
  streak: number
  next_at: number
  updated_at: number
}

export interface GoalRound {
  request_id: string
  goal_id: number
  version: number
  sequence: number
  started_at: number
  reconcile_required: number
}

export type Outcome = 'progress' | 'no_progress' | 'failure' | 'decision' | 'review' | 'achieved' | 'stopped' | 'uncertain' | 'quota'
export type GoalRead = { path: string; identity: string }
type GoalReadRequest = GoalRead & { stamp: string }
type StoredDecision = GoalReadRequest & { roundRequestId: string; fingerprint: string; expiresAt: number }
type StoredDefinition = StandingGoalDefinition & {checkApproval?: string; checkRequested?: true; checkReturn?: 'paused' | 'review'}
type GoalChange = {action: StandingGoalAction; roundRequestId?: string; fingerprint?: string} | {patch: Partial<StandingGoalDefinition>}

export interface Settlement {
  outcome: Outcome
  reason?: string
  receipt?: string
  evidence?: string
  checkTimedOut?: boolean
  checkProposal?: GoalCheckProposal
  checked?: boolean
  localStamp?: string
  ask?: GoalReadRequest
}

export function accountingDay(now: number, timeZone: string) {
  return new Intl.DateTimeFormat('sv-SE', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now)
}

function invalid(): never { throw new GoalError('invalid_goal') }

export function goalDefinition(value: unknown): StandingGoalDefinition {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid()
  const { title, understanding, conditions, deadline, roundsPerDay, scope, checkCommand } = value as Record<string, unknown>
  if ((checkCommand != null && !parseGoalCheck(checkCommand)) || typeof title !== 'string' || !title.trim() || title.length > 160
    || typeof understanding !== 'string' || !understanding.trim() || understanding.length > 4000
    || !Array.isArray(conditions) || (!conditions.length && !checkCommand) || conditions.length > 12
    || conditions.some(condition => typeof condition !== 'string' || !condition.trim() || condition.length > 1000)
    || (deadline !== null && (typeof deadline !== 'number' || !Number.isSafeInteger(deadline) || deadline <= 0 || deadline > 8.64e15))
    || typeof roundsPerDay !== 'number' || !Number.isInteger(roundsPerDay) || roundsPerDay < 1 || roundsPerDay > GOAL_LIMIT
    || typeof scope !== 'string' || scope.length > 500 || scope.split('/').some(part => !part || part === '..' || /^\.git$/i.test(part) || /[\\:\x00-\x1f]/.test(part))) return invalid()
  return { title: title.trim(), understanding: understanding.trim(), conditions: conditions.map(c => c.trim()), deadline, roundsPerDay, scope, ...(typeof checkCommand === 'string' ? {checkCommand} : {}) }
}

export function makeGoalStore(db: Db, matters: MatterStore, clock: () => number, machineZone: string) {
  const row = (id: number) => db.query<GoalRow, [number]>('SELECT * FROM standing_goals WHERE id=?').get(id)
  const active = () => db.query<GoalRound, []>('SELECT * FROM standing_goal_rounds WHERE settled_at IS NULL').get()
  const count = (id: number, day: string) => db.query<{n: number}, [number, string]>('SELECT count(*) n FROM standing_goal_rounds WHERE goal_id=? AND day=?').get(id, day)!.n
  const machineCount = (day: string) => db.query<{n: number}, [string]>('SELECT count(*) n FROM standing_goal_rounds WHERE machine_day=?').get(day)!.n
  const stored = (g: GoalRow): StoredDefinition => JSON.parse(g.definition)
  const definition = (g: GoalRow): StandingGoalDefinition => {
    const {checkApproval, checkRequested, checkReturn, ...def} = stored(g)
    return def
  }
  function pendingCheck(g: GoalRow) {
    if (g.state !== 'decision') return
    const latest = receipt(g.id)
    if (latest?.version !== g.version || latest.settled_at == null || !latest.evidence) return
    try {
      const content = JSON.parse(latest.evidence).checkProposal as GoalCheckProposal | undefined
      if (!content) return
      const expiresAt = latest.settled_at + 30 * 60_000
      const fingerprint = createHash('sha256').update(JSON.stringify([
        g.id, g.version, latest.request_id, content.fingerprint, expiresAt,
      ])).digest('hex')
      return {proposal:{...content,fingerprint}, contentFingerprint:content.fingerprint, expiresAt}
    } catch { /* Legacy evidence. */ }
  }
  function view(g: GoalRow): StandingGoal {
    const pending = active()
    const reconcileRequestId = pending?.goal_id === g.id && pending.reconcile_required ? pending.request_id : null
    const def = definition(g)
    const pendingApproval = pendingCheck(g)
    const proposal = pendingApproval && pendingApproval.expiresAt > clock() ? pendingApproval.proposal : undefined
    return { id: g.id, matterId: g.matter_id, source: g.source, projectId: g.project_id, original: g.original,
      version: g.version, state: g.state, reason: g.reason, reconcileRequestId, definition: def, ...(proposal ? {checkProposal:proposal} : {}), timeZone: g.time_zone,
      workspace: g.workspace, baseline: g.baseline, nextAt: g.next_at,
      remainingToday: Math.max(0, def.roundsPerDay - count(g.id, accountingDay(clock(), g.time_zone))) }
  }
  const get = (owner: string, id: number) => {
    const g = row(id)
    if (!g || g.owner !== owner) throw new GoalError('goal_not_found')
    return view(g)
  }
  function operation(owner: string, requestId: string, input: unknown, apply: () => StandingGoal) {
    if (!/^[a-zA-Z0-9_-]{8,128}$/.test(requestId)) return invalid()
    const fingerprint = createHash('sha256').update(JSON.stringify(input)).digest('hex')
    return db.transaction(() => {
      const previous = db.query<{fingerprint: string; response: string}, [string, string]>(
        'SELECT fingerprint,response FROM standing_goal_operations WHERE owner=? AND request_id=?').get(owner, requestId)
      if (previous) {
        if (previous.fingerprint !== fingerprint) throw new GoalError('goal_request_conflict')
        return JSON.parse(previous.response) as StandingGoal
      }
      const response = apply()
      db.query('INSERT INTO standing_goal_operations VALUES(?,?,?,?)').run(owner, requestId, fingerprint, JSON.stringify(response))
      return response
    }).immediate()
  }
  function create(input: {owner: string; source: StandingGoal['source']; requestId: string; original: string; definition: StandingGoalDefinition; projectId: string}, resolve: (id: string) => string, enabled: () => boolean) {
    const def = goalDefinition(input.definition)
    if (typeof input.original !== 'string' || !input.original.trim() || input.original.length > 4000 || !input.projectId) return invalid()
    return operation(input.owner, input.requestId, ['create', input.original, def, input.projectId, input.source], () => {
      if (!enabled()) throw new GoalError('standing_goals_off')
      const path = resolve(input.projectId)
      const matter = matters.create({ kind: 'task', title: '持续目标', projectPath: path, ownerChatId: input.owner, origin: input.source })
      const now = clock()
      const result = db.query(`INSERT INTO standing_goals
        (matter_id,owner,source,original,definition,project_id,project_path,time_zone,next_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?)`).run(matter.id, input.owner, input.source, input.original, JSON.stringify(def),
        input.projectId, path, machineZone, now, now)
      return get(input.owner, Number(result.lastInsertRowid))
    })
  }
  const latestRound = (id: number) => db.query<GoalRound & { decision: string | null; approved_version: number | null; consumed_by: string | null }, [number]>(
    'SELECT * FROM standing_goal_rounds WHERE goal_id=? ORDER BY sequence DESC LIMIT 1').get(id)

  function decision(g: GoalRow) {
    const round = latestRound(g.id)
    if (g.state !== 'decision' || !round?.decision || round.version !== g.version) return null
    const {roundRequestId, fingerprint, path, expiresAt} = JSON.parse(round.decision) as StoredDecision
    return expiresAt > clock() ? { roundRequestId, fingerprint, path, expiresAt } : null
  }

  function decide(owner: string, id: number, version: number, requestId: string,
    input: {roundRequestId: string; fingerprint: string; decision: 'allow' | 'deny'}, enabled: () => boolean) {
    if (!Number.isSafeInteger(id) || !Number.isSafeInteger(version)) return invalid()
    return operation(owner, requestId, ['decision', id, version, input], () => {
      if (!enabled()) throw new GoalError('standing_goals_off')
      const current = get(owner, id)
      if (current.version !== version) throw new GoalError('goal_version_conflict', current)
      const ask = decision(row(id)!)
      if (!ask || ask.roundRequestId !== input.roundRequestId || ask.fingerprint !== input.fingerprint) throw new GoalError('goal_decision_stale', current)
      const allowed = input.decision === 'allow'
      if (allowed) db.query('UPDATE standing_goal_rounds SET approved_version=? WHERE request_id=?').run(version + 1, ask.roundRequestId)
      db.query('UPDATE standing_goals SET version=version+1,state=?,reason=?,updated_at=? WHERE id=?')
        .run(allowed ? 'queued' : 'paused', allowed ? '已允许一次。CC 会在下一轮核对这一步。' : '已拒绝这一步。目标保持暂停。', clock(), id)
      return get(owner, id)
    })
  }

  function expireDecisions(owner: string | null, disabled = false) {
    db.transaction(() => {
      if (disabled) {
        db.query('UPDATE standing_goal_rounds SET approved_version=NULL WHERE approved_version IS NOT NULL AND consumed_by IS NULL').run()
      }
      db.query(`UPDATE standing_goals SET state='paused',reason=?,updated_at=? WHERE state='decision' AND (? OR owner=?) AND EXISTS (
        SELECT 1 FROM standing_goal_rounds r WHERE r.goal_id=standing_goals.id AND r.version=standing_goals.version
        AND r.sequence=(SELECT max(sequence) FROM standing_goal_rounds WHERE goal_id=standing_goals.id)
        AND r.decision IS NOT NULL AND (? OR json_extract(r.decision,'$.expiresAt')<=?)
      )`).run(disabled ? '目标已关。这次请求已撤回。' : '这次请求已过期。目标保持暂停。', clock(), disabled ? 1 : 0, owner, disabled ? 1 : 0, clock())
    }).immediate()
  }

  function expireChecks(ready: (goal: GoalRow) => boolean) {
    db.transaction(() => {
      const now = clock()
      const goals = db.query<GoalRow, []>(`SELECT * FROM standing_goals
        WHERE state NOT IN ('ended','achieved') AND json_type(definition,'$.checkCommand')='text'`).all()
      for (const goal of goals) {
        const {checkApproval,checkRequested,checkReturn,...def} = stored(goal)
        const pending = pendingCheck(goal)
        if (!checkApproval && !checkRequested && !pending) continue
        const revoked = !ready(goal)
        if (!revoked && (!pending || pending.expiresAt > now)) continue
        // A retained content approval can coexist with a different pending file approval.
        const stop = !!pending || !!checkRequested || goal.state === 'running'
        const line = revoked ? '指定检查已停用，这次检查授权已撤回。' : '检查确认已过期。请重新核对。'
        db.query('UPDATE standing_goals SET definition=?,version=version+?,state=?,reason=?,updated_at=? WHERE id=?')
          .run(JSON.stringify(def), stop ? 1 : 0, stop ? 'paused' : goal.state, stop ? line : goal.reason, now, goal.id)
      }
    }).immediate()
  }

  function consumeRead(g: GoalRow, round: GoalRound, read: GoalRead, stamp: string) {
    return db.transaction(() => {
      const current = row(g.id)
      const running = active()
      if (current?.version !== round.version || current.state !== 'running' || running?.request_id !== round.request_id) return false
      const prior = db.query<{ request_id: string; decision: string }, [number, number, number]>(
        'SELECT request_id,decision FROM standing_goal_rounds WHERE goal_id=? AND sequence=? AND approved_version=? AND consumed_by IS NULL')
        .get(g.id, round.sequence - 1, round.version)
      if (!prior) return false
      const ask = JSON.parse(prior.decision) as StoredDecision
      if (ask.expiresAt <= clock() || ask.stamp !== stamp || ask.path !== read.path || ask.identity !== read.identity) return false
      return db.query('UPDATE standing_goal_rounds SET consumed_by=? WHERE request_id=? AND consumed_by IS NULL')
        .run(round.request_id, prior.request_id).changes === 1
    }).immediate()
  }

  function mutate(owner: string, id: number, version: number, requestId: string, change: GoalChange, enabled: () => boolean, writerActive: (round: GoalRound) => boolean) {
    if (!Number.isSafeInteger(id) || !Number.isSafeInteger(version)) return invalid()
    return operation(owner, requestId, [id, version, change], () => {
      const current = get(owner, id)
      if (current.version !== version) throw new GoalError('goal_version_conflict', current)
      const round = active()
      const inFlight = round?.goal_id === id
      if ('action' in change && change.action === 'reconcile') {
        if (!round || !inFlight || (!round.reconcile_required && enabled()) || round.request_id !== change.roundRequestId || writerActive(round)) {
          throw new GoalError('goal_state_conflict', current)
        }
        settle(round, {outcome:'stopped'})
        db.query("UPDATE standing_goals SET version=version+1,reason=?,updated_at=? WHERE id=?")
          .run('已核对这一轮。预算和记录都留着。', clock(), id)
        return get(owner, id)
      }
      if (!enabled() && ('patch' in change || ['resume','check','approve-check'].includes(change.action))) throw new GoalError('standing_goals_off')
      if (current.state === 'ended' || current.state === 'achieved') throw new GoalError('goal_state_conflict', current)
      if ('action' in change && change.action === 'resume' && (inFlight || !['paused', 'decision'].includes(current.state))) {
        throw new GoalError('goal_state_conflict', current)
      }
      const saved = stored(row(id)!)
      if ('action' in change && (change.action === 'check' || change.action === 'approve-check')) {
        if (inFlight || !saved.checkCommand || decision(row(id)!)) throw new GoalError('goal_state_conflict', current)
        if (change.action === 'approve-check') {
          const pending = pendingCheck(row(id)!)
          if (!pending || pending.expiresAt <= clock() || pending.proposal.fingerprint !== change.fingerprint) throw new GoalError('goal_decision_stale', current)
          saved.checkApproval = pending.contentFingerprint
        }
        saved.checkRequested = true
        if (current.state === 'paused' || current.state === 'review') saved.checkReturn = current.state
        db.query("UPDATE standing_goals SET definition=?,version=version+1,state='queued',reason=?,next_at=?,updated_at=? WHERE id=?")
          .run(JSON.stringify(saved), '检查已排队。', clock(), clock(), id)
        return get(owner, id)
      }
      const def = 'patch' in change ? goalDefinition({ ...current.definition, ...change.patch }) : current.definition
      const checkApproval = def.checkCommand === saved.checkCommand && def.scope === saved.scope ? saved.checkApproval : undefined
      const action = 'action' in change ? change.action : 'edit'
      const previousState = saved.checkReturn ?? current.state
      const state = action === 'end' ? 'ended' : action === 'resume' || (action === 'edit' && previousState === 'queued') ? 'queued' : 'paused'
      const reason = inFlight ? '正在停。' : action === 'pause' ? '你让 CC 停了。' : action === 'end' ? '已结束，记录还在。' : action === 'edit' && state === 'paused' ? '已保存。你可以让 CC 继续。' : null
      db.query('UPDATE standing_goals SET definition=?,version=version+1,state=?,reason=?,updated_at=? WHERE id=?')
        .run(JSON.stringify({...def,checkApproval}), state, reason, clock(), id)
      return get(owner, id)
    })
  }
  const candidates = (owner: string, now: number) => db.query<GoalRow, [string, number]>(
    "SELECT * FROM standing_goals WHERE owner=? AND state='queued' AND next_at<=? ORDER BY next_at,id").all(owner, now)
  const reason = (g: GoalRow, state: StandingGoalState, line: string | null) => {
    if (g.state !== state || g.reason !== line) db.query('UPDATE standing_goals SET state=?,reason=?,updated_at=? WHERE id=? AND version=?')
      .run(state, line, clock(), g.id, g.version)
  }
  function claim(g: GoalRow, executor: string) {
    return db.transaction(() => {
      const current = row(g.id)
      const now = clock()
      if (!current || current.version !== g.version || current.state !== 'queued' || current.next_at > now || active()) return null
      const def = definition(current)
      if (def.deadline !== null && now >= def.deadline) return null
      const day = accountingDay(now, current.time_zone), machineDay = accountingDay(now, machineZone)
      if (machineCount(machineDay) >= MACHINE_LIMIT || count(g.id, day) >= def.roundsPerDay) {
        reason(current, 'queued', '今天的轮数用完了。改动留着，明天再看。')
        return null
      }
      if (current.executor && current.executor !== executor) return null
      const sequence = db.query<{sequence: number}, [number]>('SELECT coalesce(max(sequence),0)+1 sequence FROM standing_goal_rounds WHERE goal_id=?').get(g.id)!.sequence
      const request_id = randomUUID()
      db.query('INSERT INTO standing_goal_rounds (request_id,goal_id,version,sequence,day,machine_day,reserved_ms,started_at) VALUES(?,?,?,?,?,?,?,?)')
        .run(request_id, g.id, g.version, sequence, day, machineDay, ROUND_MS, now)
      db.query("UPDATE standing_goals SET state='running',reason=NULL,executor=?,updated_at=? WHERE id=?").run(executor, now, g.id)
      return { request_id, goal_id: g.id, version: g.version, sequence, started_at: now, reconcile_required:0 }
    }).immediate()
  }
  function recordUncertain(round: GoalRound, result?: Settlement) {
    db.query('UPDATE standing_goal_rounds SET reconcile_required=1,receipt=coalesce(receipt,?),evidence=coalesce(evidence,?) WHERE request_id=? AND settled_at IS NULL')
      .run(result?.receipt ?? null, result?.evidence ?? null, round.request_id)
  }
  function settle(round: GoalRound, result: Settlement) {
    return db.transaction(() => {
      const now = clock()
      const updated = db.query(`UPDATE standing_goal_rounds SET settled_at=?,elapsed_ms=?,outcome=?,receipt=coalesce(?,receipt),evidence=coalesce(?,evidence),local_stamp=coalesce(?,local_stamp)
        WHERE request_id=? AND settled_at IS NULL`)
        .run(now, Math.max(0, now - round.started_at), result.outcome, result.receipt ?? null, result.evidence ?? null, result.localStamp ?? null, round.request_id)
      if (!updated.changes) return false
      const g = row(round.goal_id)!
      // A late receipt remains available on its round. The owner's newer instruction wins.
      if (g.version !== round.version || g.state !== 'running') {
        const line = g.state === 'ended' ? '已结束，记录还在。' : '已停下。'
        db.query("UPDATE standing_goals SET next_at=max(next_at,?), reason=CASE WHEN reason='正在停。' THEN ? ELSE reason END WHERE id=?")
          .run(now + ROUND_MS, line, g.id)
        return true
      }
      const {checkApproval, checkRequested, checkReturn, ...def} = stored(g)
      if (checkRequested || result.checkProposal) {
        const retained = result.checkProposal ? {checkReturn} : {checkApproval}
        db.query('UPDATE standing_goals SET definition=? WHERE id=?').run(JSON.stringify({...def,...retained}), g.id)
      }
      if (result.outcome === 'decision' && result.ask) {
        const {ask} = result
        const fingerprint = createHash('sha256').update(JSON.stringify([
          g.id, g.version, round.request_id, g.workspace, g.baseline, 'Read', ask.path, ask.identity, ask.stamp,
        ])).digest('hex')
        const pending: StoredDecision = {...ask, roundRequestId: round.request_id, fingerprint, expiresAt: now + 30 * 60_000}
        db.query('UPDATE standing_goal_rounds SET decision=? WHERE request_id=?').run(JSON.stringify(pending), round.request_id)
      }
      const stalled = result.outcome === 'no_progress' || result.outcome === 'failure'
      const streak = stalled ? g.streak + 1 : 0
      const state: StandingGoalState = result.outcome === 'achieved' || result.outcome === 'review' || result.outcome === 'decision' ? result.outcome
        : streak >= 3 || ['stopped', 'uncertain', 'quota'].includes(result.outcome) ? 'paused' : 'queued'
      const finalState = checkReturn && (state === 'queued' || state === 'review') ? checkReturn : state
      const line = streak >= 3 ? '试了三轮，还是卡住了。请看记录，改一下完成条件或范围。' : result.reason ?? null
      db.query('UPDATE standing_goals SET state=?,reason=?,streak=?,next_at=?,updated_at=? WHERE id=?')
        .run(finalState, line, streak, now + ROUND_MS, now, g.id)
      return true
    }).immediate()
  }
  function rowsPage(owner: string, filter: {after?: number; projectId?: string; state?: string; limit?: number; newest?: boolean} = {}) {
    const limit = filter.limit ?? 50
    const after = filter.after ?? (filter.newest ? Number.MAX_SAFE_INTEGER : 0)
    const rows = db.query<GoalRow, [string, number, string|null, string|null, string|null, string|null, number]>(`SELECT * FROM standing_goals
      WHERE owner=? AND id ${filter.newest ? '<' : '>'} ? AND (? IS NULL OR project_id=?) AND (? IS NULL OR state=?)
      ORDER BY id ${filter.newest ? 'DESC' : 'ASC'} LIMIT ?`)
      .all(owner, after, filter.projectId ?? null, filter.projectId ?? null, filter.state ?? null, filter.state ?? null, limit + 1)
    return { rows: rows.slice(0, limit), nextCursor: rows.length > limit ? rows[limit - 1]!.id : null }
  }
  function list(owner: string, filter?: Parameters<typeof rowsPage>[1]) {
    const page = rowsPage(owner, filter)
    return {goals:page.rows.map(view), nextCursor:page.nextCursor}
  }
  const find = (owner: string, matterId: string) => db.query<GoalRow, [string, string]>('SELECT * FROM standing_goals WHERE owner=? AND matter_id=?').get(owner, matterId)
  const receipt = (id: number) => db.query<Pick<GoalRound,'request_id'|'sequence'|'version'> & { settled_at: number | null; outcome: Outcome|null; receipt: string|null; evidence: string|null}, [number]>(
    'SELECT request_id,sequence,version,settled_at,outcome,receipt,evidence FROM standing_goal_rounds WHERE goal_id=? ORDER BY sequence DESC LIMIT 1').get(id)
  const previousReceipt = (round: GoalRound) => db.query<{outcome: Outcome; receipt: string | null}, [number, number, number]>(
    'SELECT outcome,receipt FROM standing_goal_rounds WHERE goal_id=? AND version=? AND sequence=? AND settled_at IS NOT NULL'
  ).get(round.goal_id,round.version,round.sequence - 1)
  function previousCheck(round: GoalRound) {
    const prior = db.query<{evidence: string | null}, [number, number, number]>(
      "SELECT evidence FROM standing_goal_rounds WHERE goal_id=? AND version=? AND sequence=? AND outcome='failure'",
    ).get(round.goal_id, round.version, round.sequence - 1)
    try {
      const check = prior?.evidence ? JSON.parse(prior.evidence).check : undefined
      if (check?.passed !== false) return
      if (check.timedOut === true) return '指定检查超时。'
      return Number.isInteger(check.exit) ? `指定检查未通过（退出码 ${check.exit}）。` : '指定检查未通过。'
    } catch { return undefined }
  }
  function bindWorkspace(id: number, root: string, base: string) {
    db.query('UPDATE standing_goals SET workspace=?,baseline=? WHERE id=? AND workspace IS NULL').run(root, base, id)
  }
  function previousStamp(id: number, sequence: number) {
    return db.query<{local_stamp: string}, [number, number]>(
      'SELECT local_stamp FROM standing_goal_rounds WHERE goal_id=? AND sequence<? AND local_stamp IS NOT NULL ORDER BY sequence DESC LIMIT 1'
    ).get(id, sequence)?.local_stamp
  }
  function operationReceipt(owner: string, id: number | null, requestId: string) {
    if (id !== null) get(owner, id)
    const saved = db.query<{response: string}, [string, string]>(
      'SELECT response FROM standing_goal_operations WHERE owner=? AND request_id=?'
    ).get(owner, requestId)
    const goal = saved ? JSON.parse(saved.response) as StandingGoal : null
    return goal && (id === null || goal.id === id) ? goal : null
  }
  return { checkSettings: (g: GoalRow) => { const {checkApproval, checkRequested} = stored(g); return {checkApproval, checkRequested} }, decide, decision, consumeRead, expireDecisions, expireChecks, bindWorkspace, previousStamp, operationReceipt, row, get, find, view, list, rowsPage, receipt, previousReceipt, previousCheck, create, mutate, candidates, active, claim, reason, recordUncertain, settle, definition }
}
