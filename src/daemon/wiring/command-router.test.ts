import { describe, expect, it, vi } from 'vitest'
import { makeCommandRouter, type CommandRouterDeps } from './command-router'
import type { InboundMsg } from '../../domain/prompt-format'
import { COMMAND_EXAMPLES, CHAT } from '../inbound/command-corpus'

function msg(text: string, chatId = 'owner@im.wechat'): InboundMsg {
  return { chatId, userId: chatId, text, msgType: 'text', createTimeMs: 0, accountId: 'acct' }
}

function baseDeps(over: Partial<CommandRouterDeps> = {}): CommandRouterDeps {
  return {
    isAdmin: () => true,
    loadAccess: () => ({ admins: ['owner@im.wechat'] }),
    appendAllowFrom: vi.fn(),
    sendAssistantText: vi.fn(),
    guestRequests: {
      resolve: vi.fn(() => null),
      listPending: vi.fn(() => []),
      createInvite: vi.fn(() => ({ code: '999999', expiresAt: 0 })),
    } as never,
    hydrateRoute: vi.fn(),
    sendMessage: vi.fn(async () => ({})),
    redispatch: vi.fn(async () => {}),
    log: vi.fn(),
    now: () => 1_000_000,
    ...over,
  }
}

describe('command-router', () => {
  it('a non-admin chat handles nothing (falls through)', async () => {
    const r = makeCommandRouter(baseDeps({ isAdmin: () => false }))
    expect(await r.tryHandle(msg('允许 123456'))).toBe(false)
    expect(await r.tryHandle(msg('串门'))).toBe(false)
  })

  it('a plain message (no command) falls through', async () => {
    const r = makeCommandRouter(baseDeps())
    expect(await r.tryHandle(msg('今天天气不错'))).toBe(false)
  })

  // 串门:路由器自己把每种结果说给主人听。
  const said = (fn: ReturnType<typeof vi.fn>): unknown[] => fn.mock.calls.map(c => c[1])
  const visitDeps = (startVisit: NonNullable<CommandRouterDeps['social']>['startVisit']) => {
    const sendAssistantText = vi.fn()
    return { deps: baseDeps({ sendAssistantText, social: { startVisit } }), sendAssistantText }
  }

  it('串门 / 串门 <邻居> → startVisit(目标),先说一句出门了', async () => {
    const startVisit = vi.fn(async (_t?: string) => ({ ok: true as const, id: 'v1', channel: 'neighbor:ayou' }))
    const { deps, sendAssistantText } = visitDeps(startVisit)
    const r = makeCommandRouter(deps)
    expect(await r.tryHandle(msg('串门'))).toBe(true)
    expect(await r.tryHandle(msg('串门 阿柚'))).toBe(true)
    expect(startVisit.mock.calls).toEqual([[undefined], ['阿柚']])
    expect(said(sendAssistantText)).toEqual(['出门了,聊完回来跟你说。', '出门了,聊完回来跟你说。'])
  })

  it('没有这一家 / 别的原因没出得了门 → 各说一句', async () => {
    const unknown = visitDeps(async () => ({ ok: false, reason: 'unknown_neighbor' }))
    expect(await makeCommandRouter(unknown.deps).tryHandle(msg('串门 老王'))).toBe(true)
    expect(said(unknown.sendAssistantText)[1]).toBe('没找到这一家。说「串门」我自己挑,或者「串门 邻居」去邻居家。')
    const failed = visitDeps(async () => ({ ok: false, reason: 'empty_opening' }))
    expect(await makeCommandRouter(failed.deps).tryHandle(msg('串门'))).toBe(true)
    expect(said(failed.sendAssistantText)[1]).toBe('没出得了门:empty_opening')
  })

  it('删掉的命令(回信 / 派 / 取消 / 认识 / 同意 / 不了)不再有人认,落回普通对话 —— 社交开着关着都一样', async () => {
    const { deps } = visitDeps(vi.fn())
    for (const t of ['回信 ch1 你好呀', '派 a1b2c3', '取消 a1b2c3', '认识 ab12', '同意 ab12', '不了 ab12']) {
      expect(await makeCommandRouter(deps).tryHandle(msg(t)), t).toBe(false)
      expect(await makeCommandRouter(baseDeps({ socialState: () => 'off' })).tryHandle(msg(t)), t).toBe(false)
    }
  })

  it('guest 允许 resolves the code, allowlists, hydrates, welcomes, redispatches', async () => {
    const resolve = vi.fn(() => ({ chatId: 'guest@im.wechat', accountId: 'acct', contextToken: 'ctx', firstMsg: msg('在吗', 'guest@im.wechat') }))
    const appendAllowFrom = vi.fn()
    const hydrateRoute = vi.fn()
    const sendMessage = vi.fn(async () => ({}))
    const redispatch = vi.fn(async () => {})
    const deps = baseDeps({
      guestRequests: { resolve, listPending: vi.fn(() => []), createInvite: vi.fn() } as never,
      appendAllowFrom, hydrateRoute, sendMessage, redispatch,
    })
    const r = makeCommandRouter(deps)
    expect(await r.tryHandle(msg('允许 123456'))).toBe(true)
    expect(resolve).toHaveBeenCalledWith('123456', 'allowed')
    expect(appendAllowFrom).toHaveBeenCalledWith('guest@im.wechat')
    expect(hydrateRoute).toHaveBeenCalledWith('guest@im.wechat', 'acct', 'ctx')
    expect(sendMessage).toHaveBeenCalledWith('guest@im.wechat', '主人同意啦!')
    expect(redispatch).toHaveBeenCalledTimes(1)
  })

  it('guest path is closed on an admins-empty install (escalation guard)', async () => {
    // legacy install: admins empty → isAdmin may be true via allowFrom, but
    // the guest-command block must NOT fire (an approved guest could else
    // mint invites / approve others). Falls through instead.
    const resolve = vi.fn(() => null)
    const r = makeCommandRouter(baseDeps({
      loadAccess: () => ({ admins: [] }),
      guestRequests: { resolve, listPending: vi.fn(() => []), createInvite: vi.fn() } as never,
    }))
    expect(await r.tryHandle(msg('允许 123456'))).toBe(false)
    expect(resolve).not.toHaveBeenCalled()
  })

  it('待批准 lists pending requests', async () => {
    const send = vi.fn()
    const r = makeCommandRouter(baseDeps({
      sendAssistantText: send,
      guestRequests: {
        resolve: vi.fn(), createInvite: vi.fn(),
        listPending: vi.fn(() => [{ code: '111111', chatId: 'g@im.wechat', firstMsg: msg('借钱', 'g@im.wechat'), createdAt: 1_000_000 }]),
      } as never,
    }))
    expect(await r.tryHandle(msg('待批准'))).toBe(true)
    expect(send).toHaveBeenCalled()
    expect(String(send.mock.calls[0]![1])).toContain('111111')
  })
})

// 重构第二批步 2:router 进 CommandRegistry,要一个只读的 probe —— 它认领的必须恰好是 tryHandle 会处理的。
describe('command-router · probe(只读,与 tryHandle 一致)', () => {
  const ok = () => vi.fn(async () => ({ ok: true, id: 'x', channel: 'c', code: '123456', expiresAt: 0, peer: { name: 'p' } }))
  const social = { startVisit: ok() } as never
  const cases = ['串门', '串门 阿柚', '配对', '配对 123456', '允许 123456', '邀请码', '待批准', '今天天气不错', '同意你的看法']
  it('with every feature wired: probe(msg) === (tryHandle handled it), and probe has no side effects', async () => {
    const deps = baseDeps({ social, pairing: new Proxy({}, { get: () => ok() }) as never })
    const r = makeCommandRouter(deps)
    for (const t of cases) {
      const claimed = r.probe(msg(t))
      expect(deps.sendAssistantText, `probe(${t}) 不许说话`).not.toHaveBeenCalled()
      expect(claimed, t).toBe(await makeCommandRouter(baseDeps({ social, pairing: new Proxy({}, { get: () => ok() }) as never })).tryHandle(msg(t)))
    }
  })
  it('unwired features and non-admins: probe is false exactly when tryHandle falls through', async () => {
    for (const over of [{}, { isAdmin: () => false }, { loadAccess: () => ({ admins: [] }) }] as Partial<CommandRouterDeps>[]) {
      for (const t of cases) expect(makeCommandRouter(baseDeps(over)).probe(msg(t)), `${JSON.stringify(Object.keys(over))} ${t}`).toBe(await makeCommandRouter(baseDeps(over)).tryHandle(msg(t)))
    }
  })
})

// 评审 #472:probe 与 tryHandle 的闸门是手抄成一致的,漂了就会「probe 说不认、tryHandle 本来会认」⇒ 这句话进了模型,没人报错。
// 用整份命令语料 × 几种接线组合过一遍:probe 为 false 时 tryHandle 一定也是 false(反过来也要一致)。
describe('command-router · probe / tryHandle 不漂(整份语料)', () => {
  it('for every corpus sentence and wiring combo, probe === tryHandle', async () => {
    const ok = () => vi.fn(async () => ({ ok: true, id: 'x', channel: 'c', code: '123456', expiresAt: 0, peer: { name: 'p' } }))
    const wired = () => ({ social: { startVisit: ok() } as never, pairing: new Proxy({}, { get: () => ok() }) as never })
    const combos: Array<() => Partial<CommandRouterDeps>> = [() => ({}), () => wired(), () => ({ ...wired(), isAdmin: () => false }), () => ({ ...wired(), loadAccess: () => ({ admins: [] }) })]
    for (const combo of combos) for (const t of [...COMMAND_EXAMPLES, ...CHAT]) {
      const claimed = makeCommandRouter(baseDeps(combo())).probe(msg(t))
      expect(claimed, `${t}`).toBe(await makeCommandRouter(baseDeps(combo())).tryHandle(msg(t)))
    }
  })
})

describe('社交不在时明说(第三批 3b 第 3 步 3-2):不再悄悄落成普通对话', () => {
  const said = (d: CommandRouterDeps) => (d.sendAssistantText as ReturnType<typeof vi.fn>).mock.calls.map(c => c[1])
  it('关着 ⇒ 「社交现在关着,去设置里打开」', async () => {
    // 命令的写法取自 inbound/command-corpus.ts(真实例句)
    for (const t of ['串门', '/visit', '串门 老王']) {
      const d = baseDeps({ socialState: () => 'off' })
      const r = makeCommandRouter(d)
      expect(r.probe(msg(t))).toBe(true)
      expect(await r.tryHandle(msg(t))).toBe(true)
      expect(said(d)).toEqual(['社交现在关着,去设置里打开。'])
    }
  })
  it('**开着却没起来 ⇒ 说没起来、去哪看原因,不劝他去开**(坏了 ≠ 关了)', async () => {
    const d = baseDeps({ socialState: () => 'degraded' })
    expect(await makeCommandRouter(d).tryHandle(msg('串门'))).toBe(true)
    expect(said(d)).toEqual(['社交开着,但现在没起来,原因在「CC 现在怎么样」里。'])
  })
  it('刚打开、还没重启 ⇒ 说重启后才生效(不说「没起来」)', async () => {
    const d = baseDeps({ socialState: () => 'pending' })
    expect(await makeCommandRouter(d).tryHandle(msg('串门'))).toBe(true)
    expect(said(d)).toEqual(['社交刚打开,重启 CC 后才生效。'])
  })
  it('不是社交命令 ⇒ 不拦,也不去读社交状态(probe 每条消息都过)', async () => {
    const socialState = vi.fn(() => 'off' as const)
    const r = makeCommandRouter(baseDeps({ socialState }))
    // 普通句子,包括提到串门的(command-corpus 里「不该当命令」的那几句)
    for (const t of ['今天天气怎么样', '串门好玩吗', '配对成功了吗', '派 家里 跑 拉日志']) expect(r.probe(msg(t))).toBe(false)
    expect(socialState).not.toHaveBeenCalled()
  })
  it('**「同意 07」不拦**:「同意」是权限卡的放行词', () => {
    const r = makeCommandRouter(baseDeps({ socialState: () => 'off' }))
    expect(r.probe(msg('同意 07'))).toBe(false)
    expect(r.probe(msg('同意 ab12'))).toBe(false)
  })
  it('不是主人 ⇒ 不拦', () => {
    expect(makeCommandRouter(baseDeps({ isAdmin: () => false, socialState: () => 'off' })).probe(msg('串门'))).toBe(false)
  })
  it('没接 socialState ⇒ 老行为(落成普通对话)', () => {
    expect(makeCommandRouter(baseDeps()).probe(msg('串门'))).toBe(false)
  })
})

describe('控制命令一条一行(第三批 3d):任何一句话最多一行认领 —— 先后顺序因此无关紧要', () => {
  const social = { startVisit: vi.fn() } as unknown as CommandRouterDeps['social']
  const pairing = { start: vi.fn(), accept: vi.fn() } as unknown as CommandRouterDeps['pairing']
  const setups: Array<[string, Partial<CommandRouterDeps>]> = [
    ['社交开着', { social, pairing, socialState: () => 'ok' }],
    ['社交关着', { pairing, socialState: () => 'off' }],
    ['社交坏了', { socialState: () => 'degraded' }],
    ['什么都没接', {}],
  ]
  it('语料里的每一句,在每种状态下,认领它的控制命令行不超过一行(以后加一行跟别的抢同一句话,这里红)', async () => {
    const { makeControlCommands } = await import('./command-router')
    const overlaps: string[] = []
    for (const [label, over] of setups) {
      const rows = makeControlCommands(baseDeps(over))
      for (const text of [...COMMAND_EXAMPLES, ...CHAT]) {
        const claimed = rows.filter(r => { try { return r.probe(msg(text)) } catch { return false } }).map(r => r.id)
        if (claimed.length > 1) overlaps.push(`${label}:「${text}」 ⇒ ${claimed.join(', ')}`)
      }
    }
    expect(overlaps).toEqual([])
  })
  it('id 都是 control.*、group 都是 control(trace / consumedBy 读的不变)', async () => {
    const { makeControlCommands } = await import('./command-router')
    const rows = makeControlCommands(baseDeps())
    expect(rows.map(r => r.id)).toEqual(['control.social-off', 'control.visit', 'control.pair', 'control.guest'])
    expect(new Set(rows.map(r => r.group))).toEqual(new Set(['control']))
  })
})
