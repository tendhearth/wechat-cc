import { describe, expect, it } from 'vitest'
import { ISSUE_TITLE, isScopedDispatchTitle, runNightly } from './nightly-full'

const HEAD = 'a'.repeat(40)
const ok = { name: 'e2e', conclusion: 'success', steps: [{}] }
const mac = { name: 'build · macos-latest', conclusion: 'cancelled', steps: [] }
const win = { name: 'build · windows-latest', conclusion: 'failure', steps: [{}] }
const gate = { name: 'ci · gate', conclusion: 'failure', steps: [{}] }

/** rounds:每次跑完(含重跑)那一轮的作业。 */
async function nightly(rounds: unknown[][], o: { issue?: boolean; already?: boolean; alreadyTitle?: string; stuck?: boolean } = {}) {
  const calls: string[] = []
  let started = false
  let round = 0
  let clock = 0
  const verdict = await runNightly({
    tag: '每晚全量 T', log: () => {}, now: () => clock, sleep: async ms => { clock += ms },
    exec: (cmd, args) => {
      const line = [cmd, ...args].join(' ')
      calls.push(line)
      if (cmd === 'git') return `${HEAD}\n`
      if (line.startsWith('gh run list')) return JSON.stringify([
        // 别人同时手动触发的一轮,同一个提交:不能认错。
        { databaseId: 1, conclusion: o.already ? 'success' : '', url: 'u1', displayTitle: o.alreadyTitle ?? 'CI', headSha: HEAD },
        // 触发时 dev 刚好又动了:自己那一轮挂在新提交上。
        ...(started ? [{ databaseId: 2, conclusion: '', url: 'u2', displayTitle: '每晚全量 T', headSha: 'b'.repeat(40) }] : []),
      ])
      if (line.startsWith('gh workflow run')) started = true
      if (line.startsWith('gh run view')) {
        expect(args[2]).toBe('2')
        return JSON.stringify({ status: o.stuck ? 'in_progress' : 'completed', jobs: rounds[round] ?? [] })
      }
      if (line.startsWith('gh run rerun')) round++
      if (line.startsWith('gh issue list')) return JSON.stringify(o.issue ? [{ number: 9, title: ISSUE_TITLE }] : [])
      return ''
    },
  })
  return { verdict, reruns: round, calls: calls.filter(c => /issue (create|comment|close)|workflow run/.test(c)) }
}

describe('每晚全量', () => {
  it('dev 顶端已经绿过 ⇒ 不触发,但开着的 issue 照样关掉', async () => {
    const r = await nightly([], { already: true, issue: true })
    expect(r.verdict).toBe('green')
    expect(r.calls).toEqual([expect.stringContaining('gh issue close 9')])
  })
  it('dev 顶端只跑过手动分档([desktop] / [gate]) ⇒ 不算全量,照常触发全量', async () => {
    expect(isScopedDispatchTitle('[desktop] feat/ui')).toBe(true)
    expect(isScopedDispatchTitle('[gate] dev')).toBe(true)
    expect(isScopedDispatchTitle('每晚全量 T')).toBe(false)
    for (const title of ['[desktop] dev', '[gate] dev']) {
      const r = await nightly([[ok]], { already: true, alreadyTitle: title })
      expect(r.verdict).toBe('green')
      expect(r.calls).toEqual([expect.stringContaining('gh workflow run ci.yml')])
    }
  })
  it('没人接单 ⇒ 重跑到绿,关掉开着的 issue', async () => {
    const r = await nightly([[ok, mac, gate], [ok, mac, gate], [ok]], { issue: true })
    expect(r).toMatchObject({ verdict: 'green', reruns: 2 })
    expect(r.calls.at(-1)).toContain('gh issue close 9')
  })
  it('一直没人接单 ⇒ 三次后报红,issue 里写明是没有机器', async () => {
    const r = await nightly(Array(4).fill([ok, mac, gate]))
    expect(r).toMatchObject({ verdict: 'red', reruns: 3 })
    expect(r.calls.at(-1)).toMatch(/issue create[\s\S]*没有机器接单/)
  })
  it('测试红 ⇒ 只重跑一次,第二次还红就报;issue 开着就加评论', async () => {
    const r = await nightly([[ok, win, gate], [ok, win, gate]], { issue: true })
    expect(r).toMatchObject({ verdict: 'red', reruns: 1 })
    expect(r.calls.at(-1)).toMatch(/issue comment 9[\s\S]*windows-latest/)
  })
  it('一直跑不完 ⇒ 自己先停下来报,不等外层把它掐掉', async () => {
    const r = await nightly([], { stuck: true })
    expect(r.verdict).toBe('red')
    expect(r.calls.at(-1)).toMatch(/issue create[\s\S]*还没跑完/)
  })
})
