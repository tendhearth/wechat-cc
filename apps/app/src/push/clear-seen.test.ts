import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { seenNotifications, threadsFor } from './clear-seen'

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
  it('列表、设置和坏地址一条都不撤', () => {
    for (const p of ['/all', '/settings', '/terminal', '/matter', '/terminal/%E0%A4%A']) expect(threadsFor(p, on)).toEqual([])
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
