/**
 * Wave 5B:委派跑的过程中吐节流的进度(dispatchDelegate 第 4 参 opts.onProgress)。
 * 纯的那一半(makeDelegateProgressTap / clipProgressSummary)用注入的时钟测节流;接线的那一半经
 * delegateProviders 换上假 provider,走真的 buildDelegateDispatch → collectTurn。没有起任何 CLI / 模型。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  buildDelegateDispatch, clipProgressSummary, makeDelegateProgressTap,
  DELEGATE_PROGRESS_MAX_CHARS, DELEGATE_PROGRESS_MIN_INTERVAL_MS, type DelegateProgressEvent,
} from './delegate'
import { makeFakeSession } from '../../test-support/test-helpers'
import type { AgentEvent, AgentProvider } from '../../ports/agent-provider'

const dirs: string[] = []
function stateDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'delegate-progress-'))
  dirs.push(d)
  return d
}
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })

const tool = (name: string, extra: Partial<Extract<AgentEvent, { kind: 'tool_call' }>> = {}): AgentEvent => ({ kind: 'tool_call', tool: name, ...extra })
const text = (t: string, extra: Partial<Extract<AgentEvent, { kind: 'text' }>> = {}): AgentEvent => ({ kind: 'text', text: t, ...extra })
const result: AgentEvent = { kind: 'result', sessionId: 's', numTurns: 1, durationMs: 1 }

function tapWithClock(opts: { minIntervalMs?: number; maxChars?: number } = {}) {
  let t = 10_000
  const seen: DelegateProgressEvent[] = []
  const tap = makeDelegateProgressTap((ev) => { seen.push(ev) }, { now: () => t, ...opts })
  return { tap, seen, advance: (ms: number) => { t += ms } }
}

describe('clipProgressSummary', () => {
  it('collapses whitespace, trims, keeps short text as is', () => {
    expect(clipProgressSummary('  reading\n\n  the   README\t ')).toBe('reading the README')
  })
  it('caps at 160 chars by default with a trailing ellipsis', () => {
    const out = clipProgressSummary('x'.repeat(500))
    expect(out).toHaveLength(DELEGATE_PROGRESS_MAX_CHARS)
    expect(out.endsWith('…')).toBe(true)
  })
  it('never splits a surrogate pair', () => {
    const out = clipProgressSummary('😀'.repeat(10), 6)   // 5 chars of budget would land mid-pair
    expect(out).toBe('😀😀…')
    expect(out.length).toBeLessThanOrEqual(6)
  })
})

describe('makeDelegateProgressTap', () => {
  it('a tool_call names the tool only (server-qualified for MCP), never its input', () => {
    const { tap, seen } = tapWithClock()
    tap(tool('Read', { activity: { id: 'a', type: 'read', status: 'running', label: 'Read /secret/path.txt', detail: 'secret' } }))
    tap(tool('search', { server: 'web' }))
    expect(seen).toEqual([{ kind: 'step', summary: 'tool: Read' }, { kind: 'step', summary: 'tool: web/search' }])
    expect(JSON.stringify(seen)).not.toContain('secret')
  })

  it('an edit activity is reported as an artifact', () => {
    const { tap, seen } = tapWithClock()
    tap(tool('Write', { activity: { id: 'w', type: 'edit', status: 'running', label: 'Write a.ts' } }))
    expect(seen).toEqual([{ kind: 'artifact', summary: 'edit: Write' }])
  })

  it('throttles to one note per 500ms, but a CHANGED tool always gets through', () => {
    const { tap, seen, advance } = tapWithClock()
    tap(tool('Read'))
    tap(text('looking at the files'))           // same window, not a tool change ⇒ dropped
    advance(100); tap(tool('Read'))             // same tool, same window ⇒ dropped
    advance(100); tap(tool('Bash'))             // tool changed ⇒ through despite the window
    advance(100); tap(tool('Read'))             // changed again ⇒ through
    advance(DELEGATE_PROGRESS_MIN_INTERVAL_MS); tap(text('all done, summarising'))   // window elapsed ⇒ through
    expect(seen.map(e => e.summary)).toEqual(['tool: Read', 'tool: Bash', 'tool: Read', 'all done, summarising'])
  })

  it('drops an identical consecutive note even after the window', () => {
    const { tap, seen, advance } = tapWithClock()
    tap(text('same'))
    advance(1_000); tap(text('same'))
    advance(1_000); tap(text('different'))
    expect(seen.map(e => e.summary)).toEqual(['same', 'different'])
  })

  it('accumulates streamed append deltas of one item; a new item / replace starts over', () => {
    const { tap, seen, advance } = tapWithClock({ minIntervalMs: 0 })
    tap(text('Hel', { itemId: 'm1', textMode: 'append' }))
    tap(text('lo wor', { itemId: 'm1', textMode: 'append' }))
    tap(text('ld', { itemId: 'm1', textMode: 'append' }))
    advance(1); tap(text('Second', { itemId: 'm2', textMode: 'append' }))
    tap(text('Replaced', { itemId: 'm2', textMode: 'replace' }))
    expect(seen.map(e => e.summary)).toEqual(['Hel', 'Hello wor', 'Hello world', 'Second', 'Replaced'])
  })

  it('caps every summary (default 160 chars) and ignores whitespace-only text, init, result and error', () => {
    const { tap, seen, advance } = tapWithClock()
    tap({ kind: 'init', sessionId: 's' })
    tap(text('   \n  '))
    tap({ kind: 'error', message: 'boom' })
    tap(result)
    expect(seen).toEqual([])
    advance(1_000); tap(text('y'.repeat(400)))
    expect(seen).toHaveLength(1)
    expect(seen[0]!.summary.length).toBeLessThanOrEqual(DELEGATE_PROGRESS_MAX_CHARS)
  })

  it('a throwing onProgress is swallowed and later events still flow', () => {
    let calls = 0
    const tap = makeDelegateProgressTap(() => { calls++; throw new Error('sink bug') }, { minIntervalMs: 0 })
    expect(() => tap(tool('Read'))).not.toThrow()
    expect(() => tap(tool('Bash'))).not.toThrow()
    expect(calls).toBe(2)
  })
})

describe('buildDelegateDispatch — opts.onProgress', () => {
  const events: AgentEvent[] = [
    { kind: 'init', sessionId: 's' },
    tool('Read'),
    tool('Grep'),
    text('The answer is 42.'),
    result,
  ]
  const fake = (): AgentProvider => ({ spawn: async () => makeFakeSession({ events }) })
  const build = () => buildDelegateDispatch({ stateDir: stateDir(), claudeAvailable: false, delegateProviders: { claude: fake() } })

  it('streams tool progress while the turn runs and still returns the full result', async () => {
    const seen: DelegateProgressEvent[] = []
    const r = await build()('claude', 'what is the answer', undefined, { onProgress: (ev) => { seen.push(ev) } })
    expect(r).toMatchObject({ ok: true, response: 'The answer is 42.' })
    // Tool changes always get through; the text right after them may be throttled (same 500ms window).
    expect(seen.slice(0, 2)).toEqual([{ kind: 'step', summary: 'tool: Read' }, { kind: 'step', summary: 'tool: Grep' }])
    for (const ev of seen) expect(ev.summary.length).toBeLessThanOrEqual(DELEGATE_PROGRESS_MAX_CHARS)
  })

  it('3-arg callers (no opts) are unchanged', async () => {
    const r = await build()('claude', 'what is the answer')
    expect(r).toMatchObject({ ok: true, response: 'The answer is 42.' })
  })

  it('opts without onProgress behaves like no opts', async () => {
    await expect(build()('claude', 'q', '/tmp', {})).resolves.toMatchObject({ ok: true, response: 'The answer is 42.' })
  })

  it('a throwing onProgress never breaks the delegated run', async () => {
    const r = await build()('claude', 'q', undefined, { onProgress: () => { throw new Error('sink bug') } })
    expect(r).toMatchObject({ ok: true, response: 'The answer is 42.' })
  })

  it('an unknown peer fails fast without any progress', async () => {
    const seen: DelegateProgressEvent[] = []
    const r = await build()('codex', 'q', undefined, { onProgress: (ev) => { seen.push(ev) } })
    expect(r.ok).toBe(false)
    expect(seen).toEqual([])
  })
})
