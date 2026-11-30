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
  let enabled=true, idle=true, admitted=true
  const run = vi.fn(async (_goal:GoalRow,_round:GoalRound,_signal:AbortSignal):Promise<Settlement> => ({outcome:'no_progress'}))
  const recover = vi.fn(async ():Promise<Settlement|'unaccepted'|'unknown'> => 'unknown')
  const options = {db, matters:makeMatterStore(db), owner:()=>owner, projects:()=>[{id:'p1',name:'网页',path:'/repo'}],
    resolveProject:() => '/repo', enabled:()=>enabled, idle:async()=>idle,
    driver:()=>({provider:'claude' as const,admit:()=>admitted,run,recover}),
    timeZone:'America/Los_Angeles',now:()=>now}
  const s = makeGoalService(options)
  let serial = 0
  const key = () => `request-${++serial}`
  const create = (requestId=key()) => s.create(owner,'desktop',{projectId:'p1',requestId,original:'改首页',definition})
  const tick = async () => {await s.runner.tick(); await s.runner.drain()}
  return {s, run, recover, options, create, tick, key, advance:(ms=ROUND_MS)=>{now+=ms},
    enabled:(value:boolean)=>{enabled=value},idle:(value:boolean)=>{idle=value},admitted:(value:boolean)=>{admitted=value}}
}

describe('standing goals', () => {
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
    await f.tick()
    expect(f.s.store.get(owner,g.id)).toMatchObject({state:'paused',remainingToday:1})
    expect(f.s.store.receipt(g.id)).toMatchObject({outcome:'stopped',evidence:'late evidence'})
    expect(()=>f.create()).toThrow('standing_goals_off')
    f.advance()
    await f.tick()
    expect(f.run).toHaveBeenCalledTimes(1)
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
    expect(restart.store.active()).toBeNull()
    expect(restart.store.get(owner,g.id)).toMatchObject({state:'paused',reason:'已停下。',remainingToday:1})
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
