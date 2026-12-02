import {afterEach, describe, expect, it, vi} from 'vitest'
import {openTestDb, type Db} from '../../lib/db'
import {makeMatterStore} from '../../adapters/store/matters-store'
import {makeGoalService} from './service'
import {ROUND_MS, type Settlement, type GoalRow, type GoalRound} from './store'
import {goalRoutes} from './routes'
import {makeGoalCommand} from './command'

let db: Db | undefined
afterEach(() => {db?.close(); db=undefined})
const owner='owner'
const definition = {title:'首页',understanding:'改首页',conditions:['请核对首页'],deadline:null,roundsPerDay:2,scope:'.'}
function fixture() {
  db = openTestDb()
  let now = Date.parse('2026-11-30T12:00:00Z')
  let enabled=true, idle=true, admitted=true, checks=true
  const run = vi.fn(async (_goal:GoalRow,_round:GoalRound,_signal:AbortSignal):Promise<Settlement> => ({outcome:'no_progress'}))
  const recover = vi.fn(async ():Promise<Settlement|'unaccepted'|'unknown'> => 'unknown')
  const options = {db, matters:makeMatterStore(db), owner:()=>owner, projects:()=>[{id:'p1',name:'网页',path:'/repo'}],
    resolveProject:() => '/repo', enabled:()=>enabled, idle:async()=>idle, checkReady:()=>checks,
    driver:()=>({provider:'claude' as const,admit:()=>admitted,run,recover}),
    timeZone:'America/Los_Angeles',now:()=>now}
  const s = makeGoalService(options)
  let serial = 0
  const key = () => `request-${++serial}`
  const create = (requestId=key(), def:typeof definition & {checkCommand?:string} = definition) => s.create(owner,'desktop',{projectId:'p1',requestId,original:'改首页',definition:def})
  const tick = async () => {await s.runner.tick(); await s.runner.drain()}
  return {s, run, recover, options, create, tick, key, advance:(ms=ROUND_MS)=>{now+=ms},
    enabled:(value:boolean)=>{enabled=value},checks:(value:boolean)=>{checks=value},idle:(value:boolean)=>{idle=value},admitted:(value:boolean)=>{admitted=value}}
}

describe('standing goals', () => {
  it('uses the same owner time zone for the creation draft and saved goal', () => {
    const f = fixture()
    expect(f.s.draft('改首页').timeZone).toBe('America/Los_Angeles')
    expect(f.create().timeZone).toBe('America/Los_Angeles')
  })

  it('makes registration and changes idempotent and rejects stale versions', () => {
    const f=fixture()
    const g=f.create('same-create')
    expect(f.create('same-create')).toEqual(g)
    const edit={id:g.id,expectedVersion:g.version,requestId:'same-edit',patch:{understanding:'只改上半部分'}}
    const changed=f.s.update(owner,edit)
    expect(changed.version).toBe(2)
    expect(f.s.update(owner,edit)).toEqual(changed)
    expect(()=>f.s.update(owner,{...edit,patch:{understanding:'重用编号'}})).toThrow('goal_request_conflict')
    expect(()=>f.s.update(owner,{...edit,requestId:'stale-edit'})).toThrow('goal_version_conflict')
    expect(f.s.store.list(owner).goals).toHaveLength(1)
    expect(f.s.store.list('guest').goals).toHaveLength(0)
  })

  it('checks presence, network admission, interval and both daily budgets before another round', async () => {
    const f=fixture(), goal=f.create()
    f.idle(false); await f.tick()
    f.idle(true); f.admitted(false); await f.tick()
    expect(f.run).not.toHaveBeenCalled()
    f.admitted(true); await f.tick(); await f.tick()
    expect(f.run).toHaveBeenCalledTimes(1)
    f.advance(); await f.tick(); f.advance(); await f.tick()
    expect(f.run).toHaveBeenCalledTimes(2)
    expect(f.s.store.get(owner,goal.id).remainingToday).toBe(0)
    const others=[f.create(),f.create()]
    for(let i=0;i<5;i++){f.advance();await f.tick()}
    expect(f.run).toHaveBeenCalledTimes(5)
    expect(others.map(g=>f.s.store.get(owner,g.id).remainingToday).sort()).toEqual([0,1])
    f.advance(24*60*60_000); await f.tick()
    expect(f.run).toHaveBeenCalledTimes(6)
  })

  it('pauses on three settled rounds without evidence and preserves used rounds through edit and resume', async () => {
    const f=fixture(), g=f.create()
    await f.tick(); f.advance(); await f.tick(); f.advance(24*60*60_000); await f.tick()
    const stopped=f.s.store.get(owner,g.id)
    expect(stopped.state).toBe('paused')
    expect(stopped.reason).toContain('试了三轮')
    const next=f.s.update(owner,{id:g.id,expectedVersion:stopped.version,requestId:f.key(),patch:{understanding:'试另一处'}})
    const resumed=f.s.control(owner,{id:g.id,expectedVersion:next.version,requestId:f.key()},'resume')
    expect(resumed.remainingToday).toBe(1)
    const ended=f.s.control(owner,{id:g.id,expectedVersion:resumed.version,requestId:f.key()},'end')
    expect(ended.state).toBe('ended')
    f.advance(); await f.tick()
    expect(f.run).toHaveBeenCalledTimes(3)
  })

  it('turning off stops the writer and preserves history', async () => {
    const f=fixture(), g=f.create()
    f.run.mockImplementationOnce(async (_goal?:unknown,_round?:unknown,signal?:AbortSignal) => {
      await new Promise<void>(r=>signal!.addEventListener('abort',()=>r(),{once:true}))
      return {outcome:'review',evidence:'late evidence'}
    })
    await f.s.runner.tick()
    await vi.waitFor(()=>expect(f.run).toHaveBeenCalledTimes(1))
    f.enabled(false)
    const shutdown = f.tick()
    try {
      await vi.waitFor(()=>expect(f.s.store.receipt(g.id)).toMatchObject({outcome:'stopped',evidence:'late evidence'}))
      expect(f.s.store.get(owner,g.id)).toMatchObject({state:'paused',remainingToday:1})
      expect(()=>f.create()).toThrow('standing_goals_off')
      f.advance()
      await f.tick()
      expect(f.run).toHaveBeenCalledTimes(1)
    } finally {
      await f.s.runner.stop()
      await shutdown
    }
  })

  it('recovers the same reservation and preserves an owner stop over late evidence', async () => {
    const f=fixture(), g=f.create(), saved=f.s.store.row(g.id)!
    const pending=f.s.store.claim(saved,'claude')!
    expect(f.s.store.claim(saved,'claude')).toBeNull()
    const paused=f.s.control(owner,{id:g.id,expectedVersion:g.version,requestId:f.key()},'pause')
    expect(paused.reason).toBe('正在停。')
    const restart=makeGoalService(f.options)
    await restart.runner.tick()
    expect(restart.store.active()?.request_id).toBe(pending.request_id)
    expect(f.run).not.toHaveBeenCalled()
    f.recover.mockResolvedValue({outcome:'review',evidence:'late'})
    await restart.runner.tick()
    // Even a subsequently located receipt cannot clear the manual hold.
    expect(restart.store.active()?.request_id).toBe(pending.request_id)
    restart.control(owner,{id:g.id,expectedVersion:paused.version,requestId:'check-late-round',roundRequestId:pending.request_id,writerExited:true},'reconcile')
    expect(restart.store.active()).toBeNull()
    expect(restart.store.get(owner,g.id)).toMatchObject({state:'paused',reason:'已核对这一轮。预算和记录都留着。',remainingToday:1})
    expect(restart.store.receipt(g.id)?.evidence).toBe('late')
  })

  it('rejects model, link and device tokens even when their tier is admin', () => {
    const f=fixture()
    f.create()
    const read=goalRoutes(f.s)['GET /v1/standing-goals']!
    for (const origin of ['file','session','link','device'] as const) expect(read(new URLSearchParams(),null,{tier:'admin',origin})).toEqual({status:403,body:{error:'forbidden'}})
    expect(read(new URLSearchParams(),null,{tier:'admin',origin:'operator'})).toMatchObject({status:200})
  })

  it('registers only after the owner confirms the current WeChat draft in private', async () => {
    const f=fixture(), reply=vi.fn(async (_id:string,_text:string)=>{})
    const command=makeGoalCommand(f.s,reply)
    const msg={accountId:'wx',chatId:owner,userId:owner,msgType:'text',createTimeMs:1,text:'目标 把首页改好'}
    expect(command.probe({...msg,wechatChatType:'group'})).toBe(false)
    expect(command.probe({...msg,chatId:'guest',wechatChatType:'direct'})).toBe(false)
    await command.handle({...msg,wechatChatType:'direct'})
    expect(f.s.store.list(owner).goals).toHaveLength(0)
    await command.handle({...msg,text:'目标 改草稿 条件 看首页对照',wechatChatType:'direct'})
    const code=String(reply.mock.lastCall?.[1]).match(/目标 确认 ([a-f0-9]+)/)?.[1]
    expect(code).toBeTruthy()
    await command.handle({...msg,text:`目标 确认 ${code}`,wechatChatType:'direct'})
    expect(f.s.store.list(owner).goals[0]?.definition.conditions).toEqual(['看首页对照'])
  })
})

it('a disabled tick skips recovery and keeps the pending round intact', async () => {
  const f = fixture(), g = f.create()
  const pending = f.s.store.claim(f.s.store.row(g.id)!, 'claude')
  f.enabled(false)
  const restart = makeGoalService(f.options)
  await restart.runner.tick()
  expect(f.recover).not.toHaveBeenCalled()
  expect(restart.store.active()).toMatchObject({request_id:pending!.request_id})
  expect(restart.store.get(owner,g.id).state).toBe('running')
})

it('owner reconciles only the exact unknown request after confirming exit, preserving receipt and budget', async () => {
  const f = fixture(), goal = f.create()
  f.run.mockResolvedValueOnce({outcome:'uncertain',receipt:'原回执',evidence:'原证据'})
  await f.tick()
  const request = f.s.store.active()!.request_id
  const current = f.s.store.get(owner,goal.id)
  expect(current).toMatchObject({state:'paused',reconcileRequestId:request,remainingToday:1})
  f.recover.mockResolvedValue({outcome:'review',receipt:'迟到的回执',evidence:'迟到的证据'})
  await f.tick()
  const input = {id:goal.id,expectedVersion:current.version,requestId:'owner-check',roundRequestId:request,writerExited:true}
  expect(() => f.s.control(owner,{...input,writerExited:false},'reconcile')).toThrow('invalid_goal')
  expect(() => f.s.control(owner,{...input,roundRequestId:'different-request'},'reconcile')).toThrow('goal_state_conflict')
  expect(() => f.s.control('guest',input,'reconcile')).toThrow('goal_not_found')
  expect(() => f.s.control(owner,input,'resume')).toThrow('goal_state_conflict')
  const changed = f.s.control(owner,input,'reconcile')
  expect(changed).toMatchObject({state:'paused',reconcileRequestId:null,remainingToday:1,version:current.version+1})
  expect(f.s.control(owner,input,'reconcile')).toEqual(changed)
  expect(f.s.store.active()).toBeNull()
  expect(f.s.store.receipt(goal.id)).toMatchObject({request_id:request,receipt:'原回执',evidence:'原证据',outcome:'stopped'})
  const lookup = goalRoutes(f.s)['GET /v1/standing-goal']!
  expect(lookup(new URLSearchParams({id:String(goal.id),requestId:input.requestId}),null,{tier:'admin',origin:'operator'})).toMatchObject({body:{goal:changed}})
  f.advance()
  await f.tick()
  expect(f.run).toHaveBeenCalledTimes(1)
})

it('WeChat project names must match exactly once and only omission uses the default', async () => {
  const f = fixture(), reply = vi.fn(async (_id:string,_text:string)=>{})
  const command = makeGoalCommand(makeGoalService({...f.options,projects:()=>[
    {id:'p1',name:'网页',path:'/repo',current:true},
    {id:'p2',name:'重复',path:'/repo2'},
    {id:'p3',name:'重复',path:'/repo3'},
  ]}),reply)
  const send = (text: string) => command.handle({accountId:'wx',chatId:owner,userId:owner,msgType:'text',createTimeMs:1,wechatChatType:'direct',text})
  for (const text of ['目标 [打错] 改首页','目标 [重复] 改首页','目标 [网页 改首页']) {
    await send(text)
    expect(reply.mock.lastCall?.[1]).toContain('请核对项目名')
  }
  for (const text of ['目标 [网页] 改首页','目标 改首页']) {
    await send(text)
    expect(reply.mock.lastCall?.[1]).toContain('范围　网页 / .')
  }
})

it('WeChat requires an explicit history command when disabled and reports the unavailable executor immediately', async () => {
  const f = fixture(), reply = vi.fn(async (_id:string,_text:string)=>{})
  const service = makeGoalService({...f.options,driver:()=>undefined})
  const command = makeGoalCommand(service,reply)
  const send = (text: string) => command.handle({accountId:'wx',chatId:owner,userId:owner,msgType:'text',createTimeMs:1,wechatChatType:'direct',text})
  await send('目标 改首页')
  await send('目标 改草稿 条件 主人查看')
  const code = reply.mock.lastCall?.[1].match(/目标 确认 ([a-f0-9]+)/)?.[1]
  await send('目标 确认 '+code)
  expect(reply.mock.lastCall?.[1]).toContain('CC 还不能自己动手，先帮你记着')
  expect(service.list(owner).goals[0]).toMatchObject({state:'queued',reason:'CC 还不能自己动手，先帮你记着。'})
  expect(service.store.active()).toBeNull()
  f.enabled(false)
  expect(await send('目标 怎么定')).toBe(false)
  expect(await send('目标')).toBe(false)
  expect(await send('目标 历史')).toBe(true)
  expect(reply.mock.lastCall?.[1]).toContain('改首页')
})

it('WeChat shows the pending request and only reconciles its explicit exit confirmation', async () => {
  const f = fixture(), g = f.create()
  f.run.mockResolvedValueOnce({outcome:'uncertain',evidence:'留存的证据'})
  await f.tick()
  const id = f.s.store.active()!.request_id
  const reply = vi.fn(async (_id:string,_text:string)=>{})
  const command = makeGoalCommand(f.s,reply)
  const send = (text: string) => command.handle({accountId:'wx',chatId:owner,userId:owner,msgType:'text',createTimeMs:1,wechatChatType:'direct',text})
  await send('目标 核对 '+g.id)
  expect(reply.mock.lastCall?.[1]).toContain(`目标 核对 ${g.id} ${id} 已退出`)
  await send(`目标 核对 ${g.id} abcd-1234 已退出`)
  expect(f.s.store.active()?.request_id).toBe(id)
  const confirm = `目标 核对 ${g.id} ${id} 已退出`
  await send(confirm)
  await send(confirm)
  expect(reply.mock.lastCall?.[1]).toContain('预算和记录都留着')
  expect(f.s.store.get(owner,g.id)).toMatchObject({state:'paused',remainingToday:1})
  expect(f.s.store.receipt(g.id)?.evidence).toBe('留存的证据')
})

it('binds allow-once to the current goal version, asking round, file identity and one consumption', () => {
  const f = fixture(), g = f.create()
  const first = f.s.store.claim(f.s.store.row(g.id)!, 'claude')!
  const read = {path:'README.md', identity:'file identity'}
  f.s.store.settle(first, {outcome:'decision', ask:{...read, stamp:'snapshot'}})
  const ask = f.s.store.decision(f.s.store.row(g.id)!)!
  const vote = {id:g.id, expectedVersion:g.version, requestId:f.key(), roundRequestId:ask.roundRequestId, fingerprint:ask.fingerprint, decision:'allow'}
  expect(() => f.s.decide(owner, {...vote, fingerprint:'wrong'})).toThrow('goal_decision_stale')
  expect(() => f.s.decide(owner, {...vote, roundRequestId:'old-round'})).toThrow('goal_decision_stale')
  expect(() => f.s.decide(owner, {...vote, expectedVersion:g.version+1})).toThrow('goal_version_conflict')
  expect(() => f.s.decide('guest', vote)).toThrow('goal_not_found')
  const approved = f.s.decide(owner, vote)
  expect(approved).toMatchObject({state:'queued',version:g.version+1})
  expect(f.s.decide(owner, vote)).toEqual(approved)
  expect(() => f.s.decide(owner, {...vote, requestId:f.key(), expectedVersion:approved.version})).toThrow('goal_decision_stale')
  f.advance()
  const row = f.s.store.row(g.id)!
  const next = f.s.store.claim(row,'claude')!
  expect(f.s.store.consumeRead(row,next,read,'different snapshot')).toBe(false)
  expect(f.s.store.consumeRead(row,next,{...read,identity:'replacement file'},'snapshot')).toBe(false)
  expect(f.s.store.consumeRead(row,next,{...read,path:'another.md'},'snapshot')).toBe(false)
  expect(f.s.store.consumeRead(row,next,read,'snapshot')).toBe(true)
  expect(f.s.store.consumeRead(row,next,read,'snapshot')).toBe(false)
})

it('a goal decision expires, and declining a renewed request keeps the goal paused', () => {
  const f = fixture(), g = f.create()
  const ask = {path:'README.md', identity:'file', stamp:'workspace'}
  f.s.store.settle(f.s.store.claim(f.s.store.row(g.id)!, 'claude')!,{outcome:'decision',ask})
  const old = f.s.store.decision(f.s.store.row(g.id)!)!
  f.advance(30 * 60_000)
  const vote = {id:g.id, expectedVersion:g.version, requestId:f.key(), roundRequestId:old.roundRequestId, fingerprint:old.fingerprint, decision:'allow'}
  expect(() => f.s.decide(owner,vote)).toThrow('goal_decision_stale')
  const resumed = f.s.control(owner,{id:g.id,expectedVersion:g.version,requestId:f.key()},'resume')
  f.s.store.settle(f.s.store.claim(f.s.store.row(g.id)!, 'claude')!,{outcome:'decision',ask})
  const fresh = f.s.store.decision(f.s.store.row(g.id)!)!
  expect(() => f.s.decide(owner,{...vote,expectedVersion:resumed.version})).toThrow('goal_decision_stale')
  expect(f.s.decide(owner,{...vote,...fresh,expectedVersion:resumed.version,decision:'deny'})).toMatchObject({state:'paused'})
  expect(f.s.store.claim(f.s.store.row(g.id)!,'claude')).toBeNull()
})

describe('standing goal check approvals', () => {
  const command = 'bun check.js'
  const digest = 'a'.repeat(64)
  const check = {command, fingerprint:digest, files:[], inputSha256:digest, runtimeSha256:digest}
  const offer: Settlement = {outcome:'decision', checkProposal:check, evidence:JSON.stringify({checkProposal:check})}

  it('rotates an expired approval token even when the input is unchanged', async () => {
    const f = fixture()
    const g = f.create(f.key(), {...definition, checkCommand:command})
    f.run.mockResolvedValue(offer)
    await f.tick()
    const first = f.s.store.get(owner,g.id)
    expect(first.checkProposal?.fingerprint).toBeDefined()
    f.advance(31 * 60_000)
    await f.tick()
    const expired = f.s.store.get(owner,g.id)
    expect(expired).toMatchObject({state:'paused'})
    expect(expired.checkProposal).toBeUndefined()
    f.s.control(owner,{id:g.id,expectedVersion:expired.version,requestId:f.key()},'check')
    await f.tick()
    const second = f.s.store.get(owner,g.id)
    expect(second.checkProposal?.fingerprint).not.toBe(first.checkProposal?.fingerprint)
    expect(()=>f.s.control(owner, {id:g.id,expectedVersion:second.version,requestId:f.key(),fingerprint:first.checkProposal?.fingerprint},'approve-check')).toThrow('goal_decision_stale')
  })

  it('revokes an approved manual check when its gate is disabled before dispatch', async () => {
    const f = fixture()
    const g = f.create(f.key(), {...definition, checkCommand:command})
    f.run.mockResolvedValueOnce(offer)
    await f.tick()
    const pending = f.s.store.get(owner,g.id)
    f.idle(false)
    f.s.control(owner, {id:g.id,expectedVersion:pending.version,requestId:f.key(),fingerprint:pending.checkProposal!.fingerprint},'approve-check')
    await f.tick()
    f.checks(false)
    await f.tick()
    const stopped = f.s.store.row(g.id)!
    expect(stopped.state).toBe('paused')
    expect(f.s.store.checkSettings(stopped)).toEqual({})
    f.checks(true)
    f.idle(true)
    f.advance()
    await f.tick()
    expect(f.run).toHaveBeenCalledTimes(1)
  })

  it('does not resume a paused goal when editing a queued manual check', async () => {
    const f = fixture()
    const g = f.create(f.key(), {...definition, checkCommand:command})
    const paused = f.s.control(owner,{id:g.id,expectedVersion:g.version,requestId:f.key()},'pause')
    f.idle(false)
    const queued = f.s.control(owner,{id:g.id,expectedVersion:paused.version,requestId:f.key()},'check')
    await f.tick()
    expect(f.s.update(owner, {
      id:g.id, expectedVersion:queued.version, requestId:f.key(), patch:{title:'核对布局'},
    })).toMatchObject({state:'paused'})
    f.idle(true)
    await f.tick()
    expect(f.run).not.toHaveBeenCalled()
  })

  it('keeps a paused goal paused after a manually requested check fails', async () => {
    const f = fixture()
    const g = f.create(f.key(), {...definition, checkCommand:command})
    const paused = f.s.control(owner,{id:g.id,expectedVersion:g.version,requestId:f.key()},'pause')
    f.run.mockResolvedValueOnce(offer).mockResolvedValueOnce({outcome:'failure'})
    f.s.control(owner,{id:g.id,expectedVersion:paused.version,requestId:f.key()},'check')
    await f.tick()
    const pending = f.s.store.get(owner,g.id)
    f.s.control(owner,{id:g.id,expectedVersion:pending.version,requestId:f.key(),fingerprint:pending.checkProposal!.fingerprint},'approve-check')
    await f.tick()
    expect(f.s.store.get(owner,g.id).state).toBe('paused')
    f.advance(24 * 60 * 60_000)
    await f.tick()
    expect(f.run).toHaveBeenCalledTimes(2)
  })
})
