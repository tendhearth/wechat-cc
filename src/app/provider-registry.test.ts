import { createAgyAgentProvider } from '../adapters/executors/agy/agy-agent-provider'
import { createAcpCursorChatProvider } from '../adapters/executors/acp/acp-cursor-chat'
import { log } from '../lib/log'
import { describe, expect, it, vi } from 'vitest'
import { createProviderRegistry, DEFAULT_CHEAP_EVAL_BUDGET_MS, isAuthError } from './provider-registry'
import { errorWithProviderCode } from '../lib/provider-error-code'
import { makeFakeSession } from '../test-support/test-helpers'
import type { AgentProvider } from '../ports/agent-provider'

const stub: AgentProvider = {
  spawn: async () => makeFakeSession({
    events: [{ kind: 'result', sessionId: '_', numTurns: 1, durationMs: 0 }],
  }),
}

describe('ProviderRegistry', () => {
  it('starts empty', () => {
    const r = createProviderRegistry()
    expect(r.list()).toEqual([])
    expect(r.has('claude')).toBe(false)
    expect(r.get('claude')).toBeNull()
  })

  it('register + get + has + list', () => {
    const r = createProviderRegistry()
    r.register('claude', stub, { displayName: 'Claude', canResume: () => true })
    expect(r.has('claude')).toBe(true)
    expect(r.list()).toEqual(['claude'])
    const e = r.get('claude')
    expect(e?.provider).toBe(stub)
    expect(e?.opts.displayName).toBe('Claude')
    expect(e?.opts.canResume('/cwd', 'sid')).toBe(true)
  })

  it('throws on duplicate id', () => {
    const r = createProviderRegistry()
    r.register('claude', stub, { displayName: 'Claude', canResume: () => true })
    expect(() => r.register('claude', stub, { displayName: 'Claude2', canResume: () => true }))
      .toThrow(/already registered: claude/)
  })

  it('two providers coexist', () => {
    const r = createProviderRegistry()
    r.register('claude', stub, { displayName: 'Claude', canResume: () => true })
    r.register('codex', stub, { displayName: 'Codex', canResume: () => false })
    expect(r.list().sort()).toEqual(['claude', 'codex'])
    expect(r.get('codex')?.opts.displayName).toBe('Codex')
    expect(r.get('codex')?.opts.canResume('/x', 'y')).toBe(false)
  })

  it('open ProviderId — accepts arbitrary string ids (RFC 03 §3.3)', () => {
    const r = createProviderRegistry()
    r.register('gemini-experimental', stub, { displayName: 'Gemini', canResume: () => true })
    expect(r.has('gemini-experimental')).toBe(true)
  })

  it('停用的那家:注册被略过,后台评估直接落到下一家', async () => {
    const lines: string[] = [], asked: string[] = []
    const r = createProviderRegistry({ disabled: new Set(['claude']), log: l => lines.push(l) })
    const fake = (id: string) => ({ spawn: async () => { throw new Error('unused') }, cheapEval: async () => { asked.push(id); return id } }) as never
    const seen: string[] = []
    r.onRegister(id => seen.push(id))
    r.register('claude', fake('claude'), { canResume: () => false })
    r.register('codex', fake('codex'), { canResume: () => false })
    expect([r.has('claude'), r.list(), seen]).toEqual([false, ['codex'], ['codex']])
    expect(await r.getCheapEval()!('hi')).toBe('codex')
    expect(asked).toEqual(['codex'])
    expect(lines.join()).toContain('claude: 这台停用了')
  })

  describe('getCheapEval — provider-agnostic resolution (PR F)', () => {
    const stubWithCheap = (label: string): AgentProvider => ({
      spawn: async () => makeFakeSession({
        events: [{ kind: 'result', sessionId: '_', numTurns: 1, durationMs: 0 }],
      }),
      cheapEval: async () => label,
    })

    it('cheapEvalHealth counts real failures in a row, ignores connection failures, resets on success', async () => {
      const r = createProviderRegistry()
      let fail: Error | null = new Error('invalid model selection')
      r.register('claude', { ...stub, cheapEval: async () => { if (fail) throw fail; return 'ok' } }, { displayName: 'Claude', canResume: () => true })
      const ce = r.getCheapEval()!
      await expect(ce('a')).rejects.toThrow()
      await expect(r.getCheapEval()!('b')).rejects.toThrow()
      expect(r.cheapEvalHealth!()).toMatchObject({ consecutiveFailures: 2, lastError: 'invalid model selection' })
      fail = new Error('Unable to connect. Is the computer able to access the url?')
      await expect(ce('c')).rejects.toThrow()
      expect(r.cheapEvalHealth!().consecutiveFailures).toBe(2)
      fail = null
      expect(await ce('d')).toBe('ok')
      expect(r.cheapEvalHealth!()).toMatchObject({ consecutiveFailures: 0 })
    })

    it('returns null when no registered provider implements cheapEval', () => {
      const r = createProviderRegistry()
      r.register('claude', stub, { displayName: 'Claude', canResume: () => true })
      expect(r.getCheapEval()).toBeNull()
    })

    it('returns cheapEval when registered provider implements it', async () => {
      const r = createProviderRegistry()
      r.register('codex', stubWithCheap('codex-text'), { displayName: 'Codex', canResume: () => true })
      const ce = r.getCheapEval()
      expect(ce).not.toBeNull()
      expect(await ce!('prompt')).toBe('codex-text')
    })

    it('prefers claude over codex when both registered', async () => {
      const r = createProviderRegistry()
      // Register codex FIRST to verify preference is not insertion-order.
      r.register('codex', stubWithCheap('codex-text'), { displayName: 'Codex', canResume: () => true })
      r.register('claude', stubWithCheap('claude-text'), { displayName: 'Claude', canResume: () => true })
      const ce = r.getCheapEval()
      expect(await ce!('prompt')).toBe('claude-text')
    })

    it('falls back to codex when claude registered without cheapEval', async () => {
      const r = createProviderRegistry()
      r.register('claude', stub, { displayName: 'Claude', canResume: () => true })
      r.register('codex', stubWithCheap('codex-text'), { displayName: 'Codex', canResume: () => true })
      const ce = r.getCheapEval()
      expect(await ce!('prompt')).toBe('codex-text')
    })

    it('falls back to any registered provider when neither claude nor codex registered', async () => {
      const r = createProviderRegistry()
      r.register('gemini', stubWithCheap('gemini-text'), { displayName: 'Gemini', canResume: () => true })
      const ce = r.getCheapEval()
      expect(await ce!('prompt')).toBe('gemini-text')
    })

    // spec §2: agy rides Google AI Pro subscription quota, no per-token
    // cost — preference slots it right after openai, ahead of claude.
    it('prefers agy over claude when both registered', async () => {
      const r = createProviderRegistry()
      r.register('claude', stubWithCheap('claude-text'), { displayName: 'Claude', canResume: () => true })
      r.register('agy', stubWithCheap('agy-text'), { displayName: 'Agy', canResume: () => true })
      const ce = r.getCheapEval()
      expect(await ce!('prompt')).toBe('agy-text')
    })

    it('prefers openai over agy when both registered', async () => {
      const r = createProviderRegistry()
      r.register('agy', stubWithCheap('agy-text'), { displayName: 'Agy', canResume: () => true })
      r.register('openai', stubWithCheap('openai-text'), { displayName: 'OpenAI', canResume: () => true })
      const ce = r.getCheapEval()
      expect(await ce!('prompt')).toBe('openai-text')
    })
  })

  describe('getStrongEval — the DEFAULT provider specifically (verdict)', () => {
    const stubWithStrong = (label: string): AgentProvider => ({
      spawn: async () => makeFakeSession({
        events: [{ kind: 'result', sessionId: '_', numTurns: 1, durationMs: 0 }],
      }),
      strongEval: async () => label,
    })

    it('returns the named provider strongEval — no cross-provider picking', async () => {
      const r = createProviderRegistry()
      r.register('claude', stubWithStrong('claude-strong'), { displayName: 'Claude', canResume: () => true })
      r.register('codex', stubWithStrong('codex-strong'), { displayName: 'Codex', canResume: () => true })
      expect(await r.getStrongEval('codex')!('p')).toBe('codex-strong')
      expect(await r.getStrongEval('claude')!('p')).toBe('claude-strong')
    })

    it('returns null when the provider is unregistered or lacks strongEval', () => {
      const r = createProviderRegistry()
      r.register('claude', stub, { displayName: 'Claude', canResume: () => true })
      expect(r.getStrongEval('claude')).toBeNull()  // registered, no strongEval
      expect(r.getStrongEval('codex')).toBeNull()   // unregistered
    })
  })
})

describe('getCheapEval — runtime failover (2026-08-24: agy auth-dead froze the whole ingest pipeline)', () => {
  function reg(impls: Record<string, (p: string) => Promise<string>>, now = () => 1000) {
    const r = createProviderRegistry({ now })
    for (const [id, cheapEval] of Object.entries(impls)) {
      r.register(id, { id, cheapEval } as never, {} as never)
    }
    return r
  }

  it('can stop after one provider failure for optional judgments', async () => {
    const first = vi.fn(async () => { throw new Error('temporary failure') })
    const second = vi.fn(async () => 'ok')
    const r = reg({ agy: first, claude: second })
    await expect(r.getCheapEval({ singleAttempt: true })!('prompt')).rejects.toThrow('temporary failure')
    expect(first).toHaveBeenCalledTimes(1)
    expect(second).not.toHaveBeenCalled()
  })

  it('a single-attempt failure stays out of the shared cooldown: the next ordinary judgment still uses that provider', async () => {
    // 单次模式关掉了参数回退,这一次失败说明不了这家对别的后台判断不可用。
    let fail = true
    const first = vi.fn(async () => { if (fail) throw new Error('temporary failure'); return 'ok-from-agy' })
    const second = vi.fn(async () => 'ok-from-claude')
    const r = reg({ agy: first, claude: second })
    await expect(r.getCheapEval({ singleAttempt: true })!('prompt')).rejects.toThrow('temporary failure')
    fail = false
    await expect(r.getCheapEval()!('prompt')).resolves.toBe('ok-from-agy')
    expect(second).not.toHaveBeenCalled()
  })

  it('a single-attempt auth failure still cools the provider down for everyone', async () => {
    const first = vi.fn(async () => { throw new Error('auth_failed: token revoked') })
    const second = vi.fn(async () => 'ok-from-claude')
    const r = reg({ agy: first, claude: second })
    await expect(r.getCheapEval({ singleAttempt: true })!('prompt')).rejects.toThrow('auth_failed')
    await expect(r.getCheapEval()!('prompt')).resolves.toBe('ok-from-claude')
    expect(first).toHaveBeenCalledTimes(1)
  })

  it('falls through to the next provider when the preferred one throws', async () => {
    const calls: string[] = []
    const r = reg({
      agy: async () => { calls.push('agy'); throw new Error('authentication failed') },
      claude: async () => { calls.push('claude'); return 'ok-from-claude' },
    })
    const ce = r.getCheapEval()!
    expect(await ce('prompt')).toBe('ok-from-claude')
    expect(calls).toEqual(['agy', 'claude'])
  })

  it('puts a failing provider on cooldown — later calls skip it without retrying', async () => {
    const calls: string[] = []
    let t = 1000
    const r = reg({
      agy: async () => { calls.push('agy'); throw new Error('auth') },
      claude: async () => { calls.push('claude'); return 'ok' },
    }, () => t)
    const ce = r.getCheapEval()!
    await ce('a')                      // agy fails → cooldown, claude answers
    await ce('b')                      // agy skipped entirely
    expect(calls).toEqual(['agy', 'claude', 'claude'])
    t += 11 * 60_000                   // past the 10-minute cooldown
    await ce('c')                      // agy retried
    expect(calls[calls.length - 2]).toBe('agy')
  })

  it("agy's ambiguous 'authentication failed or timed out' is treated as TRANSIENT, not auth (owner can log in — it's network/timeout)", async () => {
    const calls: string[] = []
    let t = 1000
    const r = reg({
      agy: async () => { calls.push('agy'); throw new Error('agy result status=ERROR: authentication failed or timed out') },
      claude: async () => { calls.push('claude'); return 'ok' },
    }, () => t)
    const ce = r.getCheapEval()!
    await ce('a')                      // agy fails → SHORT (10min) cooldown, not 60min
    t += 11 * 60_000                   // past the 10min transient cooldown
    await ce('b')                      // agy retried (would still be sidelined if mis-classed as auth)
    expect(calls.filter(c => c === 'agy')).toHaveLength(2)
  })

  it('an auth failure gets a longer cooldown than a transient one (does not self-heal in 10min)', async () => {
    const calls: string[] = []
    let t = 1000
    const r = reg({
      agy: async () => { calls.push('agy'); throw new Error('auth_failed: credentials stale') },
      claude: async () => { calls.push('claude'); return 'ok' },
    }, () => t)
    const ce = r.getCheapEval()!
    await ce('a')                      // agy auth-fails → 60min cooldown
    t += 11 * 60_000                   // past the 10min transient cooldown…
    await ce('b')                      // …but agy still skipped (auth cooldown is 60min)
    expect(calls.filter(c => c === 'agy')).toHaveLength(1)
    t += 50 * 60_000                   // past the 60min auth cooldown
    await ce('c')                      // now agy retried
    expect(calls.filter(c => c === 'agy')).toHaveLength(2)
  })

  it('throws the last error when every provider fails (watermark-preserving semantics intact)', async () => {
    const r = reg({
      agy: async () => { throw new Error('agy down') },
      claude: async () => { throw new Error('claude down') },
    })
    await expect(r.getCheapEval()!('p')).rejects.toThrow('claude down')
  })

  it('single provider: failures still throw (no cooldown lockout with nowhere to go)', async () => {
    let fail = true
    const r = reg({ claude: async () => { if (fail) throw new Error('blip'); return 'ok' } })
    const ce = r.getCheapEval()!
    await expect(ce('p')).rejects.toThrow('blip')
    fail = false
    expect(await ce('p')).toBe('ok')   // immediately usable again
  })
})

describe('getCheapEval — network preflight (2026-08-29: boot-time agy spawn with Google unreachable popped the OAuth browser)', () => {
  function reg(
    impls: Record<string, (p: string) => Promise<string>>,
    preflight: (id: string) => Promise<boolean>,
    now = () => 1000,
  ) {
    const r = createProviderRegistry({ now, cheapEvalPreflight: preflight })
    for (const [id, cheapEval] of Object.entries(impls)) {
      r.register(id, { id, cheapEval } as never, {} as never)
    }
    return r
  }

  it('an unreachable candidate is skipped WITHOUT being called — the call lands on the next one', async () => {
    const calls: string[] = []
    const r = reg({
      agy: async () => { calls.push('agy'); return 'from-agy' },
      claude: async () => { calls.push('claude'); return 'from-claude' },
    }, async (id) => id !== 'agy')
    expect(await r.getCheapEval()!('p')).toBe('from-claude')
    expect(calls).toEqual(['claude'])                       // agy never spawned
  })

  it('a preflight skip does NOT cool the provider down — it is re-checked on the very next call', async () => {
    const calls: string[] = []
    let reachable = false
    const r = reg({
      agy: async () => { calls.push('agy'); return 'from-agy' },
      claude: async () => { calls.push('claude'); return 'from-claude' },
    }, async (id) => id === 'agy' ? reachable : true)
    await r.getCheapEval()!('a')                            // agy skipped → claude
    reachable = true                                        // network came back
    expect(await r.getCheapEval()!('b')).toBe('from-agy')   // no cooldown in the way
    expect(calls).toEqual(['claude', 'agy'])
  })

  it('ALL candidates unreachable → throws instead of force-calling anyone', async () => {
    const calls: string[] = []
    const r = reg({
      agy: async () => { calls.push('agy'); return 'x' },
      claude: async () => { calls.push('claude'); return 'y' },
    }, async () => false)
    await expect(r.getCheapEval()!('p')).rejects.toThrow(/reachable/)
    expect(calls).toEqual([])                               // nobody spawned
  })

  it('a preflight that THROWS fails open — the candidate still runs', async () => {
    const r = reg({
      agy: async () => 'from-agy',
    }, async () => { throw new Error('probe machinery broke') })
    expect(await r.getCheapEval()!('p')).toBe('from-agy')
  })

  it('everyone cooling down but reachable → the stale-blacklist escape still force-tries the first candidate', async () => {
    const calls: string[] = []
    let t = 1000
    const r = reg({
      agy: async () => { calls.push('agy'); throw new Error('down') },
      claude: async () => { calls.push('claude'); throw new Error('down') },
    }, async () => true, () => t)
    await r.getCheapEval()!('a').catch(() => {})            // both fail → both cooling
    calls.length = 0
    const r2 = await r.getCheapEval()!('b').catch(() => 'threw')
    expect(r2).toBe('threw')
    expect(calls).toEqual(['agy'])                          // escape hatch force-tried first
  })
})

// 2026-09-01:披露闸门写死 12s 超时,而 agy(订阅版 Gemini,CLI 冷启动)
// 单次实测 10.3–14.3s —— 派心愿时灵时不灵。一个常数服务不了 in-process
// (约 1s)和 CLI(10-20s)两档,所以延迟预算得由 provider 自己声明,
// 由 registry 汇总给延迟敏感的调用方。
describe('getCheapEvalBudgetMs —— 延迟预算由 provider 声明', () => {
  const bare = (cheap = true, budget?: number) => ({
    name: 'p', spawn: async () => ({}) as never,
    ...(cheap ? { cheapEval: async () => 'x' } : {}),
    ...(budget !== undefined ? { cheapEvalBudgetMs: budget } : {}),
  }) as never

  it('没人声明 → 默认(in-process 一档)', () => {
    const r = createProviderRegistry()
    r.register('claude', bare(), { displayName: 'P', canResume: () => false })
    expect(r.getCheapEvalBudgetMs()).toBe(DEFAULT_CHEAP_EVAL_BUDGET_MS)
  })

  it('取候选里最大的 —— 故障转移可能落到任何一个,不能按最快的那个定超时', () => {
    const r = createProviderRegistry()
    r.register('claude', bare(), { displayName: 'P', canResume: () => false })
    r.register('agy', bare(true, 30_000), { displayName: 'P', canResume: () => false })
    expect(r.getCheapEvalBudgetMs()).toBe(30_000)
  })

  it('钉死了 provider 就只看它的 —— 钉 claude 不该被 agy 的预算拖长', () => {
    const r = createProviderRegistry({ cheapEvalProvider: 'claude' })
    r.register('claude', bare(), { displayName: 'P', canResume: () => false })
    r.register('agy', bare(true, 30_000), { displayName: 'P', canResume: () => false })
    expect(r.getCheapEvalBudgetMs()).toBe(DEFAULT_CHEAP_EVAL_BUDGET_MS)
  })

  it('钉死的是 getter(bootstrap 就这么传)⇒ 同样只看它的,且每次重读', () => {
    let pin: string | undefined = 'claude'
    const r = createProviderRegistry({ cheapEvalProvider: () => pin })
    r.register('claude', bare(true, 12_000), { displayName: 'P', canResume: () => false })
    r.register('agy', bare(true, 30_000), { displayName: 'P', canResume: () => false })
    expect(r.getCheapEvalBudgetMs()).toBe(12_000)
    pin = undefined
    expect(r.getCheapEvalBudgetMs()).toBe(30_000)
  })

  it('钉的那个没注册 → 回落偏好序的最大值(与 getCheapEval 的回落一致)', () => {
    const r = createProviderRegistry({ cheapEvalProvider: 'nope' })
    r.register('agy', bare(true, 30_000), { displayName: 'P', canResume: () => false })
    expect(r.getCheapEvalBudgetMs()).toBe(30_000)
  })

  it('一个 cheapEval 都没有 → 默认值,不抛', () => {
    const r = createProviderRegistry()
    r.register('claude', bare(false), { displayName: 'P', canResume: () => false })
    expect(r.getCheapEvalBudgetMs()).toBe(DEFAULT_CHEAP_EVAL_BUDGET_MS)
  })
})

describe('cheapEvalProvider as a getter (hot-reload)', () => {
  it('re-reads the pin on every getCheapEval() so /set cheap takes effect without a restart', async () => {
    let pin: string | undefined = 'a'
    const r = createProviderRegistry({ cheapEvalProvider: () => pin })
    const evA = async () => 'A'
    const evB = async () => 'B'
    r.register('a', { spawn: async () => { throw new Error('x') }, cheapEval: evA } as never, { displayName: 'A', canResume: () => false })
    r.register('b', { spawn: async () => { throw new Error('x') }, cheapEval: evB } as never, { displayName: 'B', canResume: () => false })
    expect(await r.getCheapEval()!('q')).toBe('A')
    pin = 'b'
    expect(await r.getCheapEval()!('q')).toBe('B')
    pin = undefined
    expect(r.getCheapEval()).not.toBeNull()   // 回落偏好序
  })
})

describe('isAuthError — 冷却时长按 provider 码判(arch backlog #4 第 2 步)', () => {
  it('auth_failed / auth_rejected 码 ⇒ 长冷却;其它码 ⇒ 不是认证,哪怕正文带 auth_failed 前缀', () => {
    expect(isAuthError(errorWithProviderCode('Invalid Authentication', 'auth_rejected'))).toBe(true)
    expect(isAuthError(errorWithProviderCode('Not logged in', 'auth_failed'))).toBe(true)
    expect(isAuthError(errorWithProviderCode('auth_failed: but really a timeout', 'network'))).toBe(false)
  })
  it('无码回退到 `auth_failed:` 前缀(旧路径不变);agy 歧义句不算', () => {
    expect(isAuthError(new Error('auth_failed: Not logged in'))).toBe(true)
    expect(isAuthError(new Error('agy result status=ERROR: authentication failed or timed out'))).toBe(false)
  })
})

// 3c 第 1 步(2026-10-22):下游靠 onRegister 跟上晚到的执行者
describe('onRegister', () => {
  const p = { async spawn() { throw new Error('unused') } } as unknown as AgentProvider
  it('fires after the entry is in place, once per registration, and stops after unsubscribe', () => {
    const reg = createProviderRegistry()
    const seen: Array<[string, boolean]> = []
    const off = reg.onRegister(id => { seen.push([id, reg.has(id)]) })
    reg.register('codex', p, { displayName: 'Codex', canResume: () => true })
    expect(seen).toEqual([['codex', true]])
    off()
    reg.register('agy', p, { displayName: 'agy', canResume: () => true })
    expect(seen).toEqual([['codex', true]])
  })
  it('a throwing listener does not undo the registration or starve other listeners', () => {
    const reg = createProviderRegistry()
    const after = vi.fn()
    reg.onRegister(() => { throw new Error('downstream broke') })
    reg.onRegister(after)
    expect(() => reg.register('codex', p, { displayName: 'Codex', canResume: () => true })).not.toThrow()
    expect(reg.has('codex')).toBe(true)
    expect(after).toHaveBeenCalledWith('codex')
  })
})

it('keeps private cheap eval payloads out of logs, failure telemetry and failover', async () => {
  const onProviderFailure = vi.fn()
  const fallback = vi.fn(async () => 'fallback')
  const registry = createProviderRegistry({ cheapEvalProvider: 'claude', onProviderFailure })
  const secret = 'unique-private-evaluation-probe'
  registry.register('claude', { ...stub, cheapEval: async prompt => {
    await Promise.resolve()
    log('TEST_EVAL', prompt)
    throw new Error(prompt)
  } }, { displayName: 'Claude', canResume: () => true })
  registry.register('openai', { ...stub, cheapEval: fallback }, { displayName: 'OpenAI', canResume: () => true })
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
  try {
    await expect(registry.getCheapEval({ private: true })!(secret)).rejects.toThrow()
    expect(stderr.mock.calls.flat().join(' ')).not.toContain(secret)
    expect(registry.cheapEvalHealth?.().lastError).toBeNull()
    expect(onProviderFailure).not.toHaveBeenCalled()
    expect(fallback).not.toHaveBeenCalled()
  } finally { stderr.mockRestore() }
})

it.each(['agy', 'cursor'] as const)('keeps private prompts out of %s subprocess argv even when pinned', async id => {
  const argv: string[][] = []
  const spawn = (args: string[]) => {
    argv.push(args)
    return {
      stdout: (async function* () {
        yield '{"type":"result","subtype":"success","result":"ok"}\n'
        yield '{"event":"result","result":{"status":"SUCCESS","response":"ok","num_turns":1}}\n'
      })(),
      stderr: async () => '',
      exited: Promise.resolve(0),
      kill: () => {},
    }
  }
  const registry = createProviderRegistry({ cheapEvalProvider: id })
  registry.register(id, id === 'agy'
    ? createAgyAgentProvider({ bin: id, model: 'm', spawnFn: spawn, log: () => {} })
    : createAcpCursorChatProvider({ bin: id, model: 'm', evalSpawn: spawn, log: () => {}, mcpSpecs: { wechat: null, delegate: null } }),
  { displayName: id, canResume: () => false })
  const sentinel = 'synthetic-private-notebook-argv-marker'
  const onlyArgvProvider = registry.getCheapEval({ private: true })
  const safe = vi.fn(async () => 'safe')
  registry.register('openai', { ...stub, cheapEval: safe }, { displayName: 'OpenAI', canResume: () => false })
  const result = await registry.getCheapEval({ private: true })!(sentinel).catch(() => null)
  expect(argv.flat().some(arg => arg.includes(sentinel))).toBe(false)
  expect(result).toBe('safe')
  expect(onlyArgvProvider).toBeNull()
})

it('preflights private candidates and skips providers in refusal backoff', async () => {
  const preflight = vi.fn(async (id: string) => id !== 'openai')
  const registry = createProviderRegistry({ cheapEvalPreflight: preflight })
  const unreachable = vi.fn(async () => 'unreachable')
  const refuses = vi.fn(async () => { throw errorWithProviderCode('private stub refusal', 'region_unavailable') })
  const eligible = vi.fn(async () => 'eligible')
  for (const [id, cheapEval] of [['openai', unreachable], ['claude', refuses], ['codex', eligible]] as const) {
    registry.register(id, { ...stub, cheapEval }, { displayName: id, canResume: () => false })
  }
  const evaluate = registry.getCheapEval({ private: true })!
  await expect(evaluate('synthetic notebook prompt')).rejects.toThrow('Private model request failed')
  expect(preflight.mock.calls).toEqual([['openai'], ['claude']])
  expect(unreachable).not.toHaveBeenCalled()
  expect(refuses).toHaveBeenCalledTimes(1)
  expect(eligible).not.toHaveBeenCalled()
  preflight.mockClear()
  await expect(evaluate('synthetic second prompt')).resolves.toBe('eligible')
  expect(preflight.mock.calls).toEqual([['openai'], ['codex']])
  expect(refuses).toHaveBeenCalledTimes(1)
  expect(eligible).toHaveBeenCalledTimes(1)
})

it('skips a failed private provider on the next request until its cooldown expires', async () => {
  let now = 0
  const preflight = vi.fn(async () => true)
  const registry = createProviderRegistry({ now: () => now, cheapEvalPreflight: preflight })
  const preferred = vi.fn(async (): Promise<string> => { throw new Error('HTTP 500') })
  const healthy = vi.fn(async () => 'healthy')
  registry.register('openai', { ...stub, cheapEval: preferred }, { displayName: 'OpenAI', canResume: () => false })
  registry.register('claude', { ...stub, cheapEval: healthy }, { displayName: 'Claude', canResume: () => false })

  const evaluate = registry.getCheapEval({ private: true })!
  await expect(evaluate('first prompt')).rejects.toThrow('Private model request failed')
  expect(healthy).not.toHaveBeenCalled()
  await expect(evaluate('second prompt')).resolves.toBe('healthy')
  expect(preflight.mock.calls).toEqual([['openai'], ['claude']])
  expect(preferred).toHaveBeenCalledTimes(1)
  expect(healthy).toHaveBeenCalledExactlyOnceWith('second prompt')

  now += 10 * 60_000
  preferred.mockResolvedValueOnce('recovered')
  await expect(evaluate('third prompt')).resolves.toBe('recovered')
})
