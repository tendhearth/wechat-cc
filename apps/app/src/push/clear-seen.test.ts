import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { answeredNotifications, seenNotifications, threadsFor } from './clear-seen'

const on = { daemonId: 'home', deviceId: 'abcd1234' }
const n = (identifier: string, threadIdentifier: unknown) => ({ request: { identifier, content: { threadIdentifier } } })

describe('看过的就从通知中心撤掉', () => {
  it('会话、事情、批准页、对话各对应自己的线程标识', () => {
    expect(threadsFor('/terminal/019a-7f', null)).toEqual(['cli:019a-7f'])
    expect(threadsFor('/terminal/a%3Ab', null)).toEqual(['cli:a:b'])
    expect(threadsFor('/matter/abcd1234', on)).toEqual(['abcd1234', 'home:abcd1234:abcd1234'])
    expect(threadsFor('/matter/abcd1234/decide', null)).toEqual(['abcd1234'])
    expect(threadsFor('/chat', null)).toEqual(['companion'])
    expect(threadsFor('/', null)).toEqual(['companion']) // 首页就是对话
  })
  it('设置和坏地址一条都不撤', () => {
    for (const p of ['/settings', '/terminal', '/matter', '/terminal/%E0%A4%A']) expect(threadsFor(p, on)).toEqual([])
  })
  it('会话列表页撤掉几条合成的那一条,单条会话的留着', () => {
    expect(seenNotifications([n('1', 'cli:'), n('2', 'home:abcd1234:cli:'), n('3', 'cli:a')], threadsFor('/all', on))).toEqual(['1', '2'])
  })
  it('通知之后在电脑上说过话的会话 ⇒ 撤;说在通知之前、没说过、不认识的会话、别的电脑、没有时刻的都留着', () => {
    const at = (id: string, thread: string, sec?: number) => ({ ...n(id, thread), ...(sec === undefined ? {} : { date: sec }) })
    const sessions = [{ session_id: 'a', last_prompt_at: 5_000 }, { session_id: 'b', last_prompt_at: null }]
    const shown = [at('1', 'cli:a', 4), at('2', 'home:abcd1234:cli:a', 4), at('3', 'cli:a', 6), at('4', 'other:abcd1234:cli:a', 4), at('5', 'cli:b', 4), at('6', 'cli:c', 4), at('7', 'cli:a'), at('8', 'cli:', 4)]
    expect(answeredNotifications(shown, sessions, on)).toEqual(['1', '2'])
  })
  it('只撤这一条自己的;别的会话、别的电脑、没解开的占位都留着', () => {
    const shown = [n('1', 'cli:a'), n('2', 'home:abcd1234:cli:a'), n('3', 'other:abcd1234:cli:a'), n('4', 'cli:ab'), n('5', null), n('6', '')]
    expect(seenNotifications(shown, threadsFor('/terminal/a', on))).toEqual(['1', '2'])
    expect(seenNotifications(shown, [])).toEqual([])
  })
  it('线程标识的拼法和通知扩展一致', () => {
    const swift = readFileSync(new URL('../../native/ios-notify/Sources/PushCore/PushPresenter.swift', import.meta.url), 'utf8')
    expect(swift).toContain('$0.computerId + ":" + $0.deviceId + ":"')
    expect(swift).toContain('thread: prefix + (m.taskId ?? m.kind.rawValue)')
  })
})
