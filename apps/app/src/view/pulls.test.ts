import { describe, expect, it } from 'vitest'
import type { PhonePullT } from '@wechat-cc/protocol'
import { mapPhoneError } from '../net/errors'
import { cleanTarget } from '../push/target'
import { hrefFor, resolvePushRoute } from '../push/route'
import { pullNote, pullRows, pullSeen } from './pulls'

const pull = (o: Partial<PhonePullT>): PhonePullT => ({ repo: 'me/app', number: 1, title: 't', url: 'u', head: 'a', branch: 'b', base: 'dev', draft: false, updated_at: 1, ci: 'pass', failing: [], merge: 'ready', ...o })

describe('开着的 PR', () => {
  it('红的在前,再是能合的;红的认得出会话才给「交回去」', () => {
    const rows = pullRows([pull({ number: 1, merge: 'blocked', updated_at: 9 }), pull({ number: 2 }), pull({ number: 3, ci: 'fail', failing: ['unit', 'lint'], merge: 'blocked', session: { id: 's', project: 'app', source: 'claude' } }), pull({ number: 4, ci: 'fail', failing: ['x'], merge: 'blocked', updated_at: 0 })], 'zh-Hans')
    expect(rows.map(r => r.key)).toEqual(['me/app#3', 'me/app#4', 'me/app#2', 'me/app#1'])
    expect(rows[0]).toMatchObject({ line: 'me/app · #3 · 2 项检查没过', failing: '没过的：unit、lint', fix: '交回「app」那条会话去修', merge: false, noSession: false })
    expect(rows[1]).toMatchObject({ fix: null, noSession: true })
    expect(rows[2]).toMatchObject({ fix: null, merge: true })
    expect(rows[3]!.line).toBe('me/app · #1 · 检查都过了 · GitHub 还不让合')
  })
  it('交回去以后不再给按钮,没送到的又给', () => {
    const red = (fix?: PhonePullT['fix']) => pullRows([pull({ ci: 'fail', failing: ['x'], merge: 'blocked', session: { id: 's', project: 'app', source: 'claude' }, ...(fix ? { fix } : {}) })], 'zh-Hans')[0]!
    expect([red().fix !== null, red('sending').fix, red('sent').fix, red('failed').fix !== null]).toEqual([true, null, null, true])
    expect(red('failed').sent).toContain('没送到'); expect(red().sent).toBeNull()
  })
  it('确认合并认的是那一份:提交或目标分支变了就不是同一下', () => {
    expect(new Set([pull({}), pull({ head: 'b' }), pull({ base: 'master' })].map(pullSeen)).size).toBe(3)
  })
  it('电脑那边的每种回话都有一句人话', () => {
    const say = (error: string, status = 409) => pullNote(mapPhoneError(status, { ok: false, error })!)
    expect(say('pull_moved')).toBe('pulls.moved'); expect(say('not_found', 404)).toBe('pulls.moved')
    expect(say('pull_not_ready')).toBe('pulls.notReady'); expect(say('pull_no_session')).toBe('pulls.noSession')
    expect(say('cli_session_busy')).toBe('pulls.busy'); expect(say('pull_busy')).toBe('pulls.busy'); expect(say('cli_session_ended')).toBe('pulls.ended')
    expect(say('pull_unsure')).toBe('pulls.unsure'); expect(say('gh_auth', 503)).toBe('pulls.ghAuth'); expect(say('gh_missing', 503)).toBe('pulls.ghMissing'); expect(pullNote('uncertain')).toBe('pulls.uncertain')
  })
  it('点通知进列表;编号形状不对就不认', async () => {
    const target = cleanTarget({ kind: 'task_failed', taskId: 'pr:12.0a1b2c3d' })
    expect(hrefFor(await resolvePushRoute(target, async () => { throw new Error('不该去拉') }))).toBe('/pulls')
    expect(cleanTarget({ kind: 'task_failed', taskId: 'pr:../x' })).toEqual({ kind: 'task_failed' })
  })
})
