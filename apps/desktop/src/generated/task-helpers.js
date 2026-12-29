// Generated from packages/protocol/src/task-helpers.js; bun run gen:routes
// @ts-check
/**
 * 一件任务里派出去的小助手:从时间线的步里挑出来,一行一个。桌面从自己手里那条时间线现算,手机由后台算好随详情送
 * (手机只拿得到步的名字)——同一个函数,桌面那份由 bun run gen:routes 原样抄过去。
 */
/** @typedef {{id:string,type:string,status:string,label:string,output?:string|undefined,parentId?:string|undefined,agentIds?:string[]|undefined,model?:string|undefined}} HelperActivity */
/** @typedef {{createdAt:number,activity?:HelperActivity|undefined}} HelperStep */
/** @typedef {{id:string,job:string,model:string|null,state:'running'|'done'|'failed'|'stopped',now:string|null,said:string|null,startedAt:number,updatedAt:number}} TaskHelper */

const HELPER = /^(?:claude:task:|codex-child:)/
/** 小助手本身(不是「派一个 / 等一等」那次操作)。 @param {HelperActivity|undefined} a */
const isHelper = a => a?.type === 'agent' && HELPER.test(a.id)

/** 这几步会不会改到小助手。 @param {readonly HelperStep[]} steps */
export const touchesHelper = steps => steps.some(s => isHelper(s.activity) || HELPER.test(s.activity?.parentId ?? ''))

/** live:这件任务此刻还有东西在跑;没有了 ⇒ 记录里还写着「在做」的(CC 中途断过)也算停了。还在做的在前。
 * @param {readonly HelperStep[]} steps @param {boolean} [live] @returns {TaskHelper[]} */
export function taskHelpers(steps, live = true) {
  /** @type {Map<string, {a:HelperActivity,startedAt:number,updatedAt:number}>} */ const helpers = new Map()
  /** 每个小助手此刻开着的几步(可以同时好几步)。 @type {Map<string, Map<string, string>>} */ const doing = new Map()
  /** @type {Map<string, number>} */ const touched = new Map()
  for (const { activity: a, createdAt } of steps) {
    if (!a) continue
    // Codex 的同一个小助手每问一轮一条:只留最近那轮
    if (isHelper(a)) {
      const key = a.agentIds?.[0] ?? a.id, before = helpers.get(key), same = before?.a.id === a.id
      helpers.delete(key)
      helpers.set(key, { a: before && same ? { ...before.a, ...a } : a, startedAt: before && same ? before.startedAt : createdAt, updatedAt: createdAt })
    } else if (a.parentId) {
      const open = doing.get(a.parentId) ?? new Map()
      if (a.status === 'running') open.set(a.id, a.label); else open.delete(a.id)
      doing.set(a.parentId, open); touched.set(a.parentId, createdAt)
    }
  }
  return [...helpers.values()].map(({ a, startedAt, updatedAt }) => {
    /** @type {TaskHelper['state']} */
    const state = a.status === 'completed' ? 'done' : a.status === 'failed' ? 'failed' : a.status === 'running' && live ? 'running' : 'stopped'
    return { id: a.id, job: a.label, model: a.model ?? null, state, now: state === 'running' ? [...doing.get(a.id)?.values() ?? []].at(-1) ?? null : null,
      said: a.output || null, startedAt, updatedAt: Math.max(updatedAt, touched.get(a.id) ?? 0) }
  }).sort((x, y) => Number(y.state === 'running') - Number(x.state === 'running'))
}
