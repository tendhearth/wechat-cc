import { describe, expect, it } from 'vitest'
import { ISSUE_TITLE, runNightly } from './nightly-full'

const ok = { name: 'e2e', conclusion: 'success', steps: [{}] }
const mac = { name: 'build · macos-latest', conclusion: 'cancelled', steps: [] }
const win = { name: 'build · windows-latest', conclusion: 'failure', steps: [{}] }
const gate = { name: 'ci · gate', conclusion: 'failure', steps: [{}] }

/** rounds:每次跑完(含重跑)那一轮的作业。 */
async function nightly(rounds: unknown[][], o: { issue?: boolean; already?: boolean } = {}) {
  const calls: string[] = []
  let started = false
  let round = 0
  const verdict = await runNightly({
    sleep: async () => {}, log: () => {},
    exec: (cmd, args) => {
      const line = [cmd, ...args].join(' ')
      calls.push(line)
      if (cmd === 'git') return `${'a'.repeat(40)}\n`
      if (line.startsWith('gh run list')) return JSON.stringify(o.already ? [{ databaseId: 1, conclusion: 'success', url: 'u1' }] : started ? [{ databaseId: 2, conclusion: '', url: 'u2' }] : [])
      if (line.startsWith('gh workflow run')) started = true
      if (line.startsWith('gh run view')) return JSON.stringify({ status: 'completed', jobs: rounds[round] })
      if (line.startsWith('gh run rerun')) round++
      if (line.startsWith('gh issue list')) return JSON.stringify(o.issue ? [{ number: 9, title: ISSUE_TITLE }] : [])
      return ''
    },
  })
  return { verdict, reruns: round, calls: calls.filter(c => /issue (create|comment|close)|workflow run/.test(c)) }
}

describe('每晚全量', () => {
  it('这个提交已经绿过 ⇒ 不触发', async () => {
    expect(await nightly([], { already: true })).toEqual({ verdict: 'green', reruns: 0, calls: [] })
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
})
