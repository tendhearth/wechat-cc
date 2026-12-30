import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest'
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  normalizeHookPayload, shouldSkipHook, postCliEvent, hookCommandLine,
  installHooks, uninstallHooks, hookStatus, claudeSettingsPath, codexHooksPath, summarizeToolInput,
  parsePermissionRequest, relayPermission, permissionDecisionOutput, isAutomatedPrompt, withMachineContext,
  cursorHooksPath, cursorPermissionOutput, cursorEventOutput, withCursorStopText,
  CLAUDE_RELAY_TOTAL_MS, RELAY_TOTAL_MS, extendClaudePermissionTimeout, terminalStillAsks,
} from './hook'
import { hostname } from 'node:os'
import { CliEventRequest, CliPermissionRequest } from '@wechat-cc/protocol/desktop-api'

const tmpDirs: string[] = []
let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'wechat-cc-hook-')); tmpDirs.push(dir) })
afterAll(() => { for (const d of tmpDirs) { try { rmSync(d, { recursive: true, force: true }) } catch {} } })

const common = { session_id: 'abc-123', transcript_path: '/t.jsonl', cwd: '/w/p', permission_mode: 'default' }

describe('normalizeHookPayload — claude', () => {
  it('Stop → stop 带 last_assistant_message 与 transcript_path', () => {
    expect(normalizeHookPayload('claude', { ...common, hook_event_name: 'Stop', stop_hook_active: false, last_assistant_message: '搞定' }))
      .toEqual({ source: 'claude', kind: 'stop', session_id: 'abc-123', cwd: '/w/p', text: '搞定', transcript_path: '/t.jsonl' })
  })
  it('withMachineContext:主机名 + 取整的空闲秒数;探不到就只有主机名', async () => {
    expect(await withMachineContext({ a: 1 }, async () => 12.6)).toEqual({ a: 1, machine: hostname(), idle_s: 13 })
    expect(await withMachineContext({ a: 1 }, async () => null)).toEqual({ a: 1, machine: hostname() })
    expect(await withMachineContext({ a: 1 }, async () => { throw new Error('x') })).toEqual({ a: 1, machine: hostname() })
  })
  it('Notification / PermissionRequest 不是事件 → null(PermissionRequest 走 parsePermissionRequest)', () => {
    expect(normalizeHookPayload('claude', { ...common, hook_event_name: 'Notification', notification_type: 'permission_prompt', message: 'x' })).toBeNull()
    expect(normalizeHookPayload('claude', { ...common, hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: {} })).toBeNull()
  })
  it('UserPromptSubmit → prompt;harness 塞的 prompt 标 automated;SessionEnd → session_end;其他事件 → null', () => {
    expect(normalizeHookPayload('claude', { ...common, hook_event_name: 'UserPromptSubmit', prompt: 'hi' })).toEqual({ source: 'claude', kind: 'prompt', session_id: 'abc-123', cwd: '/w/p', transcript_path: '/t.jsonl' })
    expect(normalizeHookPayload('claude', { ...common, hook_event_name: 'UserPromptSubmit', prompt: '/loop 完善这部分' })?.automated).toBe(true)
    expect(normalizeHookPayload('claude', { ...common, hook_event_name: 'UserPromptSubmit', prompt: '<task-notification>\n<task-id>x</task-id>' })?.automated).toBe(true)
    expect(isAutomatedPrompt('  <system-reminder>x')).toBe(true)
    expect(isAutomatedPrompt('<command-message>loop</command-message>\n<command-name>/loop</command-name>')).toBe(true)
    expect(isAutomatedPrompt('<command-message>commit</command-message>')).toBe(false)
    expect(isAutomatedPrompt('帮我看看 loop 这个函数')).toBe(false)
    expect(normalizeHookPayload('claude', { ...common, hook_event_name: 'SessionEnd', reason: 'exit' })?.kind).toBe('session_end')
    expect(normalizeHookPayload('claude', { ...common, hook_event_name: 'PreToolUse', tool_name: 'Bash' })).toBeNull()
  })
  it('子代理(带 agent_id)、缺 session_id / cwd、不是对象 → null', () => {
    expect(normalizeHookPayload('claude', { ...common, hook_event_name: 'Stop', agent_id: 'sub-1' })).toBeNull()
    expect(normalizeHookPayload('claude', { hook_event_name: 'Stop', cwd: '/w' })).toBeNull()
    expect(normalizeHookPayload('claude', 'nope')).toBeNull()
    expect(normalizeHookPayload('claude', null)).toBeNull()
  })
})

describe('normalizeHookPayload — codex', () => {
  const cx = { ...common, turn_id: 't1', model: 'gpt', permission_mode: 'default' }
  it('Stop → stop;last_assistant_message 为 null 时 text 省略', () => {
    expect(normalizeHookPayload('codex', { ...cx, hook_event_name: 'Stop', stop_hook_active: false, last_assistant_message: null }))
      .toEqual({ source: 'codex', kind: 'stop', session_id: 'abc-123', cwd: '/w/p', transcript_path: '/t.jsonl' })
  })
  it('PermissionRequest 不进 normalize', () => {
    expect(normalizeHookPayload('codex', { ...cx, hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'rm -rf ./tmp' } })).toBeNull()
  })
  it('UserPromptSubmit / SessionEnd 同 claude', () => {
    expect(normalizeHookPayload('codex', { ...cx, hook_event_name: 'UserPromptSubmit', prompt: 'x' })?.kind).toBe('prompt')
    expect(normalizeHookPayload('codex', { ...cx, hook_event_name: 'SessionEnd' })?.kind).toBe('session_end')
  })
})

describe('parsePermissionRequest', () => {
  it('两家形状相同:tool_name + tool_input 摘要;子代理 / 别的事件 / 缺字段 → null', () => {
    expect(parsePermissionRequest('claude', { ...common, hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'rm -rf ./tmp' }, permission_suggestions: [] }))
      .toEqual({ source: 'claude', session_id: 'abc-123', cwd: '/w/p', tool_name: 'Bash', summary: 'rm -rf ./tmp', command: 'rm -rf ./tmp', truncated: false, execution_cwd: '/w/p', display: { body: { kind: 'command', command: 'rm -rf ./tmp' } } })
    expect(parsePermissionRequest('codex', { ...common, turn_id: 't', hook_event_name: 'PermissionRequest', tool_name: 'apply_patch', tool_input: null }))
      .toEqual({ source: 'codex', session_id: 'abc-123', cwd: '/w/p', tool_name: 'apply_patch', truncated: false, execution_cwd: '/w/p' })
    expect(parsePermissionRequest('claude', { ...common, hook_event_name: 'PermissionRequest', tool_name: 'Bash', agent_id: 'sub' })).toBeNull()
    expect(parsePermissionRequest('claude', { ...common, hook_event_name: 'Stop' })).toBeNull()
    expect(parsePermissionRequest('claude', { ...common, hook_event_name: 'PermissionRequest' })).toBeNull()
  })
  it.each(['claude', 'codex'] as const)('uses the validated tool cwd for %s command previews only', source => {
    const command = 'cat ./sample.txt'
    const toolCwd = 'C:\\example\\work'
    const parse = (cwd: unknown) => parsePermissionRequest(source, {
      ...common, hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command, cwd },
    })
    const req = parse(toolCwd)
    expect(req?.execution_cwd === toolCwd).toBe(true)
    expect(req?.cwd === common.cwd && req?.session_id === common.session_id && req?.command === command && req?.summary === command).toBe(true)
    expect(req?.display?.body.kind === 'command' && req.display.body.command === command).toBe(true)
    for (const invalid of ['relative/work', '/example/\nwork', 42, undefined]) {
      expect(parse(invalid)?.execution_cwd === common.cwd).toBe(true)
    }
  })
  it('records the exact hook cut and preserves the complete edit independently', () => {
    const path = 'C:\\sample\\a.ts'
    const old = 'before\r\nline'
    const input = { file_path: path, old_string: old, new_string: '后'.repeat(250) + '\r\n' }
    const raw = { ...common, cwd: 'C:\\sample', hook_event_name: 'PermissionRequest', tool_name: 'Edit', tool_input: input }
    const req = parsePermissionRequest('claude', raw)!
    expect(req.display?.body.kind).toBe('edit')
    expect(req.display?.body.kind === 'edit' && req.display.body.path === path &&
      req.display.body.changes[0]?.before === old && req.display.body.changes[0]?.after === input.new_string).toBe(true)
    expect(req.execution_cwd === raw.cwd && req.summary === summarizeToolInput(input)).toBe(true)
    expect(req.truncated).toBe(true)
    for (const n of [200, 201]) {
      const shell = parsePermissionRequest('cursor', { ...raw, conversation_id: 'sample', hook_event_name: 'beforeShellExecution', command: 'x'.repeat(n) })
      expect(shell?.truncated).toBe(n > 200)
    }
  })
  it('很长的命令:摘要截到收得下,标上不完整,画面那份照样完整;规则要的原文不给(不凭半截放行)', () => {
    const command = `git commit -m "${'说'.repeat(2500)}"`
    for (const [source, tool_input] of [['claude', { command }], ['codex', { command: ['git', 'commit', '-m', '说'.repeat(5000)] }]] as const) {
      const req = parsePermissionRequest(source, { ...common, hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input })!
      expect(CliPermissionRequest.safeParse(req).success).toBe(true)
      expect(req.summary).toHaveLength(2000)
      expect(req.summary!.endsWith('…')).toBe(true)
      expect(req.truncated).toBe(true)
      expect(req.command).toBeUndefined()
    }
    const req = parsePermissionRequest('claude', { ...common, hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command } })!
    expect(req.display).toEqual({ body: { kind: 'command', command } })
    const fits = 'x'.repeat(2000)
    expect(parsePermissionRequest('claude', { ...common, hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: fits } }))
      .toMatchObject({ summary: fits, command: fits, truncated: false })
  })
  it('放行规则要的原文:命令(数组拼空格,超过 2000 字不给)与文件路径', () => {
    const p = (tool_name: string, tool_input: unknown) => parsePermissionRequest('claude', { ...common, hook_event_name: 'PermissionRequest', tool_name, tool_input })
    expect(p('Bash', { command: 'x'.repeat(5000) })!.command).toBeUndefined()
    expect(parsePermissionRequest('codex', { ...common, hook_event_name: 'PermissionRequest', tool_name: 'shell', tool_input: { command: ['git', 'status'] } })!.command).toBe('git status')
    expect(p('Edit', { file_path: '/w/p/a.ts', old_string: 'a', new_string: 'b' })).toMatchObject({ paths: ['/w/p/a.ts'] })
    expect(p('Edit', { file_path: '/w/p/a.ts' })!.command).toBeUndefined()
    expect(p('NotebookEdit', { notebook_path: '/w/p/n.ipynb' })).toMatchObject({ paths: ['/w/p/n.ipynb'] })
    expect(p('Read', { path: '/w/p/x' })).toMatchObject({ paths: ['/w/p/x'] })
    expect(p('Read', { file_path: 3 })!.paths).toBeUndefined()
  })
})

describe('relayPermission — 登记 + 轮询', () => {
  const preq = { source: 'claude' as const, session_id: 's', cwd: '/w', tool_name: 'Bash', summary: 'ls' }
  function api(dir: string) {
    const tokenFile = join(dir, 'tok'); writeFileSync(tokenFile, 'secret')
    writeFileSync(join(dir, 'internal-api-info.json'), JSON.stringify({ baseUrl: 'http://127.0.0.1:1', tokenFilePath: tokenFile }))
  }
  it('daemon 没跑 → decision null', async () => {
    expect(await relayPermission(dir, preq)).toEqual({ decision: null, status: 'daemon_not_running' })
  })
  it('POST 回 owner_present → null,不轮询', async () => {
    api(dir)
    const f = vi.fn(async () => new Response(JSON.stringify({ status: 'owner_present' }), { status: 200 }))
    expect(await relayPermission(dir, preq, { fetchImpl: f as unknown as typeof fetch })).toEqual({ decision: null, status: 'owner_present' })
    expect(f).toHaveBeenCalledTimes(1)
  })
  it('pending → 轮询到 allow;GET 带 hash 与 wait_ms', async () => {
    api(dir)
    const urls: string[] = []
    const answers = ['pending', 'allow']
    const f = vi.fn(async (url: string, init: RequestInit) => {
      urls.push(url)
      if (init.method === 'POST') return new Response(JSON.stringify({ status: 'pending', hash: 'k3x9z' }), { status: 200 })
      return new Response(JSON.stringify({ hash: 'k3x9z', status: answers.shift() }), { status: 200 })
    })
    expect(await relayPermission(dir, preq, { fetchImpl: f as unknown as typeof fetch, pollMs: 100 })).toEqual({ decision: 'allow', status: 'allow' })
    expect(urls[1]).toContain('/v1/cli/permission?hash=k3x9z&wait_ms=100')
    expect(f).toHaveBeenCalledTimes(3)
  })
  it('轮询到 timeout / undelivered → null 带原因;总时限到 → deadline', async () => {
    api(dir)
    const f1 = vi.fn(async (_u: string, init: RequestInit) => new Response(JSON.stringify(init.method === 'POST' ? { status: 'pending', hash: 'h' } : { hash: 'h', status: 'undelivered' }), { status: 200 }))
    expect(await relayPermission(dir, preq, { fetchImpl: f1 as unknown as typeof fetch })).toEqual({ decision: null, status: 'undelivered' })
    let t = 0
    const f2 = vi.fn(async (_u: string, init: RequestInit) => { t += 60; return new Response(JSON.stringify(init.method === 'POST' ? { status: 'pending', hash: 'h' } : { hash: 'h', status: 'pending' }), { status: 200 }) })
    expect(await relayPermission(dir, preq, { fetchImpl: f2 as unknown as typeof fetch, totalMs: 200, pollMs: 50, now: () => t })).toEqual({ decision: null, status: 'deadline' })
  })
  it('permissionDecisionOutput:两家同一形状', () => {
    expect(JSON.parse(permissionDecisionOutput('allow'))).toEqual({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } })
    expect(JSON.parse(permissionDecisionOutput('deny')).hookSpecificOutput.decision.behavior).toBe('deny')
  })
})

describe('summarizeToolInput', () => {
  it('有 command 就用 command;否则 JSON 截断', () => {
    expect(summarizeToolInput({ command: 'ls -la' })).toBe('ls -la')
    expect(summarizeToolInput({ command: ['git', 'status'] })).toBe('git status')
    expect(summarizeToolInput({ path: '/a', content: 'x'.repeat(500) }).length).toBeLessThanOrEqual(200)
    expect(summarizeToolInput(undefined)).toBe('')
  })
})

describe('shouldSkipHook — 回环守卫', () => {
  it('daemon 的孩子(WECHAT_CC_DAEMON_CHILD=1)跳过;否则不跳', () => {
    expect(shouldSkipHook({ WECHAT_CC_DAEMON_CHILD: '1' })).toBe(true)
    expect(shouldSkipHook({})).toBe(false)
  })
})

describe('postCliEvent', () => {
  const ev = { source: 'claude' as const, kind: 'stop' as const, session_id: 's', cwd: '/w', text: 't' }
  it('daemon 没跑(无 info 文件)→ ok:false daemon_not_running,不抛', async () => {
    expect(await postCliEvent(dir, ev)).toEqual({ ok: false, reason: 'daemon_not_running' })
  })
  it('有 info + token → POST /v1/cli/event 带 Bearer;非 2xx → http_<status>;fetch 抛 → reason', async () => {
    const tokenFile = join(dir, 'tok'); writeFileSync(tokenFile, 'secret\n')
    writeFileSync(join(dir, 'internal-api-info.json'), '\uFEFF' + JSON.stringify({ baseUrl: 'http://127.0.0.1:1', tokenFilePath: tokenFile }))
    const calls: { url: string; init: RequestInit }[] = []
    const fetchOk = vi.fn(async (url: string, init: RequestInit) => { calls.push({ url, init }); return new Response('{"ok":true,"action":"scheduled"}', { status: 200 }) })
    expect(await postCliEvent(dir, ev, { fetchImpl: fetchOk as unknown as typeof fetch })).toEqual({ ok: true, action: 'scheduled' })
    expect(calls[0]!.url).toBe('http://127.0.0.1:1/v1/cli/event')
    expect((calls[0]!.init.headers as Record<string, string>)['authorization']).toBe('Bearer secret')
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual(ev)

    // 最后一段话很长:截到收得下,不然整条被拒,「做完了」就没人说了
    await postCliEvent(dir, { ...ev, text: '完'.repeat(6000) }, { fetchImpl: fetchOk as unknown as typeof fetch })
    const long = CliEventRequest.parse(JSON.parse(calls[1]!.init.body as string))
    expect(long.text).toHaveLength(4000)

    const fetch503 = vi.fn(async () => new Response('{"error":"cli_events_not_wired"}', { status: 503 }))
    expect(await postCliEvent(dir, ev, { fetchImpl: fetch503 as unknown as typeof fetch })).toEqual({ ok: false, reason: 'http_503' })

    const fetchBoom = vi.fn(async () => { throw new Error('ECONNREFUSED') })
    expect(await postCliEvent(dir, ev, { fetchImpl: fetchBoom as unknown as typeof fetch })).toEqual({ ok: false, reason: 'ECONNREFUSED' })
  })
})

describe('hookCommandLine', () => {
  it('源码模式 = "bun" "cli.ts" hook <source>;编译包 = "binary" hook <source>', () => {
    expect(hookCommandLine({ execPath: '/opt/bun', compiled: false, cliEntry: '/r/cli.ts', source: 'claude' })).toBe('"/opt/bun" "/r/cli.ts" hook claude')
    expect(hookCommandLine({ execPath: 'C:\\App\\wechat-cc-cli.exe', compiled: true, cliEntry: '/ignored', source: 'codex' })).toBe('"C:\\App\\wechat-cc-cli.exe" hook codex')
  })
})

describe('installHooks / uninstallHooks / hookStatus', () => {
  const cmd = '"/opt/bun" "/r/cli.ts" hook claude'
  it('claude:文件不存在 → 建;五个事件各一组;PermissionRequest 同步 + 12 小时多一点,SessionStart 同步 + 1s,其余 async + 5s', () => {
    const file = join(dir, 'settings.json')
    expect(installHooks(file, 'claude', cmd)).toEqual({ changed: true })
    const cfg = JSON.parse(readFileSync(file, 'utf8'))
    expect(Object.keys(cfg.hooks).sort()).toEqual(['PermissionRequest', 'SessionEnd', 'SessionStart', 'Stop', 'UserPromptSubmit'])
    expect(cfg.hooks.SessionStart[0].hooks[0]).toMatchObject({ type: 'command', command: cmd, async: false, timeout: 1 })
    expect(cfg.hooks.PermissionRequest[0].hooks[0]).toMatchObject({ type: 'command', command: cmd, async: false, timeout: CLAUDE_RELAY_TOTAL_MS / 1000 + 30 })
    expect(cfg.hooks.Stop[0].matcher).toBeUndefined()
    expect(cfg.hooks.Stop[0].hooks[0]).toMatchObject({ type: 'command', command: cmd, async: true, timeout: 5 })
    expect(hookStatus(file, 'claude')).toEqual({ installed: true, command: cmd })
  })
  it('幂等;别人的 hook 与别的设置原样保留;命令变了会替换', () => {
    const file = join(dir, 'settings.json')
    writeFileSync(file, JSON.stringify({
      model: 'opus',
      hooks: { Stop: [{ hooks: [{ type: 'command', command: 'ntfy send done' }] }], PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'lint' }] }] },
    }))
    installHooks(file, 'claude', cmd)
    expect(installHooks(file, 'claude', cmd)).toEqual({ changed: false })
    const cfg = JSON.parse(readFileSync(file, 'utf8'))
    expect(cfg.model).toBe('opus')
    expect(cfg.hooks.PreToolUse).toEqual([{ matcher: 'Bash', hooks: [{ type: 'command', command: 'lint' }] }])
    expect(cfg.hooks.Stop.map((g: { hooks: { command: string }[] }) => g.hooks[0]!.command)).toEqual(['ntfy send done', cmd])
    const cmd2 = '"/new/wechat-cc-cli" hook claude'
    expect(installHooks(file, 'claude', cmd2)).toEqual({ changed: true })
    const cfg2 = JSON.parse(readFileSync(file, 'utf8'))
    expect(cfg2.hooks.Stop.map((g: { hooks: { command: string }[] }) => g.hooks[0]!.command)).toEqual(['ntfy send done', cmd2])
    expect(cfg2.hooks.Stop).toHaveLength(2)
  })
  it('codex:hooks.json 形状同款,包含同步 SessionStart,没有 matcher', () => {
    const file = join(dir, '.codex', 'hooks.json')
    const c = '"/opt/bun" "/r/cli.ts" hook codex'
    installHooks(file, 'codex', c)
    const cfg = JSON.parse(readFileSync(file, 'utf8'))
    expect(Object.keys(cfg.hooks).sort()).toEqual(['PermissionRequest', 'SessionEnd', 'SessionStart', 'Stop', 'UserPromptSubmit'])
    expect(cfg.hooks.SessionStart[0].hooks[0]).toMatchObject({ command: c, async: false, timeout: 1 })
    expect(cfg.hooks.PermissionRequest[0].matcher).toBeUndefined()
    expect(cfg.hooks.PermissionRequest[0].hooks[0].command).toBe(c)
  })
  it('uninstall 只删自己的;删空的事件键一并去掉;没装过 → changed:false', () => {
    const file = join(dir, 'settings.json')
    writeFileSync(file, JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'ntfy send done' }] }] } }))
    installHooks(file, 'claude', cmd)
    expect(uninstallHooks(file, 'claude')).toEqual({ changed: true, removed: 5 })
    const cfg = JSON.parse(readFileSync(file, 'utf8'))
    expect(cfg.hooks).toEqual({ Stop: [{ hooks: [{ type: 'command', command: 'ntfy send done' }] }] })
    expect(uninstallHooks(file, 'claude')).toEqual({ changed: false, removed: 0 })
    expect(hookStatus(file, 'claude')).toEqual({ installed: false, command: null })
    expect(hookStatus(join(dir, 'missing.json'), 'claude')).toEqual({ installed: false, command: null })
  })
  it('settings.json 坏了 → 抛错,不覆盖', () => {
    const file = join(dir, 'settings.json')
    writeFileSync(file, '{ not json')
    expect(() => installHooks(file, 'claude', cmd)).toThrow(/parse/)
    expect(readFileSync(file, 'utf8')).toBe('{ not json')
  })
  it('路径:claude 在 ~/.claude/settings.json;codex 认 CODEX_HOME,缺省 ~/.codex/hooks.json', () => {
    expect(claudeSettingsPath('/home/u')).toBe(join('/home/u', '.claude', 'settings.json'))
    expect(codexHooksPath('/home/u', {})).toBe(join('/home/u', '.codex', 'hooks.json'))
    expect(codexHooksPath('/home/u', { CODEX_HOME: '/x/codex' })).toBe(join(resolve('/x/codex'), 'hooks.json')) // 与 Codex 一样先绝对化(Windows 上带盘符)
    expect(existsSync(dir)).toBe(true); mkdirSync(join(dir, 'z'))
  })
})

// ── Cursor(~/.cursor/hooks.json;事件名 / 字段 / 答复都和另两家不同)──────────────
describe('Cursor — payload 归一化', () => {
  const cc = { conversation_id: 'conv-1', generation_id: 'gen-1', workspace_roots: ['/w/cur', '/w/other'], transcript_path: '/t/conv-1.jsonl', model: 'auto', cursor_version: '2026.10.01' }
  it('stop → stop(会话 id = conversation_id,目录 = workspace_roots[0],带 transcript_path,不带 text)', () => {
    expect(normalizeHookPayload('cursor', { ...cc, hook_event_name: 'stop', status: 'completed', loop_count: 0 }))
      .toEqual({ source: 'cursor', kind: 'stop', session_id: 'conv-1', cwd: '/w/cur', transcript_path: '/t/conv-1.jsonl' })
  })
  it('beforeSubmitPrompt → prompt;harness 塞的标 automated', () => {
    expect(normalizeHookPayload('cursor', { ...cc, hook_event_name: 'beforeSubmitPrompt', prompt: '改一下' })).toMatchObject({ kind: 'prompt', session_id: 'conv-1' })
    expect(normalizeHookPayload('cursor', { ...cc, hook_event_name: 'beforeSubmitPrompt', prompt: '改一下' })!.automated).toBeUndefined()
    expect(normalizeHookPayload('cursor', { ...cc, hook_event_name: 'beforeSubmitPrompt', prompt: '/loop 5m check' })).toMatchObject({ kind: 'prompt', automated: true })
  })
  it('sessionEnd → session_end(只有 session_id 也认)', () => {
    expect(normalizeHookPayload('cursor', { ...cc, hook_event_name: 'sessionEnd', reason: 'user_close' })).toMatchObject({ kind: 'session_end', session_id: 'conv-1' })
    expect(normalizeHookPayload('cursor', { session_id: 's9', workspace_roots: ['/w'], hook_event_name: 'sessionEnd' })).toEqual({ source: 'cursor', kind: 'session_end', session_id: 's9', cwd: '/w' })
  })
  it('权限类 / 不认的事件 / 缺会话或目录 → null', () => {
    expect(normalizeHookPayload('cursor', { ...cc, hook_event_name: 'beforeShellExecution', command: 'ls' })).toBeNull()
    expect(normalizeHookPayload('cursor', { ...cc, hook_event_name: 'afterFileEdit' })).toBeNull()
    expect(normalizeHookPayload('cursor', { ...cc, conversation_id: undefined, hook_event_name: 'stop' })).toBeNull()
    expect(normalizeHookPayload('cursor', { ...cc, workspace_roots: [], hook_event_name: 'stop' })).toBeNull()
    // Claude 形状的 Stop 不会被 cursor 误认
    expect(normalizeHookPayload('cursor', { ...common, hook_event_name: 'Stop' })).toBeNull()
  })
  it('beforeShellExecution → Shell 权限请求,摘要就是命令;目录用 workspace_roots[0](不是命令的 cwd)', () => {
    expect(parsePermissionRequest('cursor', { ...cc, hook_event_name: 'beforeShellExecution', command: 'rm -rf build', cwd: '/w/cur/sub', sandbox: false }))
      .toEqual({ source: 'cursor', session_id: 'conv-1', cwd: '/w/cur', tool_name: 'Shell', summary: 'rm -rf build', truncated: false, execution_cwd: '/w/cur/sub', display: { body: { kind: 'command', command: 'rm -rf build' } } })
    expect(parsePermissionRequest('cursor', { ...cc, workspace_roots: undefined, cwd: '/only/cwd', hook_event_name: 'beforeShellExecution', command: 'ls' }))
      .toMatchObject({ cwd: '/only/cwd' })
    expect(parsePermissionRequest('cursor', { ...cc, hook_event_name: 'beforeShellExecution' })).toBeNull()
  })
  it('beforeMCPExecution → server:tool,tool_input 是 JSON 字符串也拆得开', () => {
    expect(parsePermissionRequest('cursor', { ...cc, hook_event_name: 'beforeMCPExecution', mcp_server_name: 'github', tool_name: 'create_issue', tool_input: '{"title":"bug"}' }))
      .toEqual({ source: 'cursor', session_id: 'conv-1', cwd: '/w/cur', tool_name: 'github:create_issue', summary: '{"title":"bug"}', truncated: false })
    expect(parsePermissionRequest('cursor', { ...cc, hook_event_name: 'beforeMCPExecution', tool_name: 'run', tool_input: { command: ['make', 'test'] } }))
      .toEqual({ source: 'cursor', session_id: 'conv-1', cwd: '/w/cur', tool_name: 'run', summary: 'make test', truncated: false, display: { body: { kind: 'fields', fields: [{ name: 'command', value: JSON.stringify(['make', 'test'], null, 2) }] } } })
    expect(parsePermissionRequest('cursor', { ...cc, hook_event_name: 'beforeMCPExecution' })).toBeNull()
    expect(parsePermissionRequest('cursor', { ...cc, hook_event_name: 'stop' })).toBeNull()
  })
})

describe('Cursor — 答复', () => {
  it('allow / deny 照主人的;其余一律 ask,绝不放行', () => {
    expect(JSON.parse(cursorPermissionOutput('allow'))).toEqual({ permission: 'allow' })
    const d = JSON.parse(cursorPermissionOutput('deny'))
    expect(d.permission).toBe('deny'); expect(d.user_message).toContain('拒绝'); expect(typeof d.agent_message).toBe('string')
    expect(JSON.parse(cursorPermissionOutput(null))).toEqual({ permission: 'ask' })
  })
  it('relayPermission 回 owner_present / undelivered / timeout / daemon 没跑 → decision null → ask', async () => {
    const tokenFile = join(dir, 'tok'); writeFileSync(tokenFile, 'secret')
    writeFileSync(join(dir, 'internal-api-info.json'), JSON.stringify({ baseUrl: 'http://127.0.0.1:1', tokenFilePath: tokenFile }))
    const req = { source: 'cursor' as const, session_id: 'conv-1', cwd: '/w', tool_name: 'Shell', summary: 'ls' }
    for (const status of ['owner_present', 'undelivered']) {
      const f = vi.fn(async () => new Response(JSON.stringify({ status }), { status: 200 }))
      const r = await relayPermission(dir, req, { fetchImpl: f as unknown as typeof fetch })
      expect(r.decision).toBeNull()
      expect(JSON.parse(cursorPermissionOutput(r.decision))).toEqual({ permission: 'ask' })
    }
    let calls = 0
    const f = vi.fn(async () => new Response(JSON.stringify(calls++ === 0 ? { status: 'pending', hash: 'h1' } : { status: 'timeout' }), { status: 200 }))
    const r = await relayPermission(dir, req, { fetchImpl: f as unknown as typeof fetch })
    expect(r).toEqual({ decision: null, status: 'timeout' })
    expect(JSON.parse(cursorPermissionOutput(r.decision))).toEqual({ permission: 'ask' })
    expect(JSON.parse(cursorPermissionOutput((await relayPermission(join(dir, 'none'), req)).decision))).toEqual({ permission: 'ask' })
  })
  it('beforeSubmitPrompt 回 continue:true;其余事件回 {}', () => {
    expect(JSON.parse(cursorEventOutput({ hook_event_name: 'beforeSubmitPrompt' }))).toEqual({ continue: true })
    expect(JSON.parse(cursorEventOutput({ hook_event_name: 'stop' }))).toEqual({})
    expect(JSON.parse(cursorEventOutput(null))).toEqual({})
  })
})

describe('Cursor — stop 从 transcript 补最后一句', () => {
  const ev = { source: 'cursor' as const, kind: 'stop' as const, session_id: 'c', cwd: '/w', transcript_path: '/t.jsonl' }
  const jsonl = [
    { role: 'user', message: { content: [{ type: 'text', text: '<timestamp>Tue</timestamp>\n<user_query>\n改好\n</user_query>' }] } },
    { role: 'assistant', message: { content: [{ type: 'text', text: '先看看' }, { type: 'tool_use', name: 'Read', input: {} }] } },
    { role: 'assistant', message: { content: [{ type: 'text', text: '改好了,测试全过。' }] } },
    { type: 'turn_ended', status: 'success' },
  ].map(l => JSON.stringify(l)).join('\n') + '\n'
  it('读到最后一句助手的话', () => {
    expect(withCursorStopText(ev, () => jsonl)).toEqual({ ...ev, text: '改好了,测试全过。' })
  })
  it('真文件(临时目录)也读得到', () => {
    const f = join(dir, 'conv.jsonl'); writeFileSync(f, jsonl)
    expect(withCursorStopText({ ...ev, transcript_path: f }).text).toBe('改好了,测试全过。')
  })
  it('读不到 / 最后是 user / 没有路径 / 不是 cursor 的 stop / 已有 text → 原样', () => {
    expect(withCursorStopText(ev, () => { throw new Error('ENOENT') })).toEqual(ev)
    expect(withCursorStopText(ev, () => JSON.stringify({ role: 'user', message: { content: 'hi' } }))).toEqual(ev)
    const { transcript_path: _t, ...noPath } = ev
    expect(withCursorStopText(noPath, () => jsonl)).toEqual(noPath)
    const claudeStop = { ...ev, source: 'claude' as const }
    expect(withCursorStopText(claudeStop, () => jsonl)).toEqual(claudeStop)
    expect(withCursorStopText({ ...ev, text: 'already' }, () => jsonl).text).toBe('already')
  })
})

describe('Cursor — ~/.cursor/hooks.json 安装 / 卸载 / 状态(临时目录)', () => {
  const cmd = '"/A/tendhearth-cc-cli" hook cursor'
  // 先只看不拍(10-15):权限两件不挂,免得 Cursor 每条命令都要问(见 hook.ts CURSOR_EVENTS)
  const EVENTS = ['beforeSubmitPrompt', 'sessionEnd', 'stop']
  it('路径', () => {
    expect(cursorHooksPath('/home/u')).toBe(join('/home/u', '.cursor', 'hooks.json'))
  })
  it('文件不存在 → 建 {version:1,hooks};三个事件各一条(5s);不挂 beforeShellExecution / beforeMCPExecution', () => {
    const file = join(dir, '.cursor', 'hooks.json')
    expect(installHooks(file, 'cursor', cmd)).toEqual({ changed: true })
    const cfg = JSON.parse(readFileSync(file, 'utf8'))
    expect(cfg.version).toBe(1)
    expect(Object.keys(cfg.hooks).sort()).toEqual(EVENTS)
    expect(cfg.hooks.beforeShellExecution).toBeUndefined()
    expect(cfg.hooks.beforeMCPExecution).toBeUndefined()
    expect(cfg.hooks.stop).toEqual([{ command: cmd, timeout: 5 }])
    expect(hookStatus(file, 'cursor')).toEqual({ installed: true, command: cmd })
    expect(hookStatus(file, 'claude')).toEqual({ installed: false, command: null })
  })
  it('幂等;别人的条目与别的键原样保留;命令变了会替换;卸载还原', () => {
    const file = join(dir, '.cursor', 'hooks.json')
    mkdirSync(join(dir, '.cursor'), { recursive: true })
    const foreign = { version: 1, extra: 'keep', hooks: { stop: [{ command: './audit.sh' }], afterFileEdit: [{ command: 'prettier', timeout: 3 }] } }
    writeFileSync(file, JSON.stringify(foreign))
    installHooks(file, 'cursor', cmd)
    const once = readFileSync(file, 'utf8')
    expect(installHooks(file, 'cursor', cmd)).toEqual({ changed: false })
    expect(readFileSync(file, 'utf8')).toBe(once)
    const cfg = JSON.parse(once)
    expect(cfg.extra).toBe('keep')
    expect(cfg.hooks.afterFileEdit).toEqual([{ command: 'prettier', timeout: 3 }])
    expect(cfg.hooks.stop).toEqual([{ command: './audit.sh' }, { command: cmd, timeout: 5 }])
    const cmd2 = '"/new/tendhearth-cc-cli" hook cursor'
    expect(installHooks(file, 'cursor', cmd2)).toEqual({ changed: true })
    expect(JSON.parse(readFileSync(file, 'utf8')).hooks.stop).toEqual([{ command: './audit.sh' }, { command: cmd2, timeout: 5 }])
    expect(uninstallHooks(file, 'cursor')).toEqual({ changed: true, removed: 3 })
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(foreign)
    expect(uninstallHooks(file, 'cursor')).toEqual({ changed: false, removed: 0 })
    expect(hookStatus(file, 'cursor')).toEqual({ installed: false, command: null })
  })
  it('claude 的卸载不碰 cursor 的条目', () => {
    const file = join(dir, '.cursor', 'hooks.json')
    installHooks(file, 'cursor', cmd)
    expect(uninstallHooks(file, 'claude')).toEqual({ changed: false, removed: 0 })
    expect(hookStatus(file, 'cursor').installed).toBe(true)
  })
  it('hooks.json 坏了 → 抛错,不覆盖', () => {
    const file = join(dir, 'hooks.json'); writeFileSync(file, '{ nope')
    expect(() => installHooks(file, 'cursor', cmd)).toThrow(/parse/)
    expect(readFileSync(file, 'utf8')).toBe('{ nope')
  })
})

it('passes the total deadline to the daemon and abandons a late poll result', async () => {
  const tokenFile = join(dir, 'tok')
  writeFileSync(tokenFile, 'test')
  writeFileSync(join(dir, 'internal-api-info.json'), JSON.stringify({ baseUrl: 'http://127.0.0.1:1', tokenFilePath: tokenFile }))
  let t = 1000
  const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
    if (init.method === 'POST') return Response.json({ status: 'pending', hash: 'abc12' })
    if (!url.includes('abandon=')) t += 125
    return Response.json({ status: 'allow' })
  })
  expect(await relayPermission(dir, { source: 'claude', session_id: 's', cwd: '/fixture', tool_name: 'Bash' }, {
    fetchImpl: fetchImpl as unknown as typeof fetch, now: () => t, totalMs: 125,
  })).toEqual({ decision: null, status: 'deadline' })
  expect(JSON.parse(String(fetchImpl.mock.calls[0]![1].body))).toMatchObject({ deadline_at: 1125 })
  expect(fetchImpl.mock.calls.at(-1)?.[0]).toContain('hash=abc12&abandon=1')
})

describe('等很久(2026-12-30:两周 13 条里 11 条在两分钟时作废)', () => {
  const api = () => {
    const tokenFile = join(dir, 'tok')
    writeFileSync(tokenFile, 'test')
    writeFileSync(join(dir, 'internal-api-info.json'), JSON.stringify({ baseUrl: 'http://127.0.0.1:1', tokenFilePath: tokenFile }))
  }
  const ask = (source: 'claude' | 'codex') => ({ source, session_id: 's', cwd: '/fixture', tool_name: 'Bash' })
  const as = (f: unknown) => f as typeof fetch

  it('Claude Code 等 12 小时;Codex 改时限要主人重新确认,仍是两分钟', async () => {
    api()
    for (const [source, ms] of [['claude', CLAUDE_RELAY_TOTAL_MS], ['codex', RELAY_TOTAL_MS]] as const) {
      const f = vi.fn(async (_u: string, _i: RequestInit) => Response.json({ status: 'owner_present' }))
      await relayPermission(dir, ask(source), { fetchImpl: as(f), now: () => 1000 })
      expect(JSON.parse(String(f.mock.calls[0]![1].body)).deadline_at).toBe(1000 + ms)
    }
  })

  it('会话退出(SIGTERM)⇒ 立刻不等,告诉 daemon 收卡', async () => {
    api()
    const quit = new AbortController()
    const urls: string[] = []
    const f = async (url: string, init: RequestInit) => {
      urls.push(url)
      if (init.method === 'POST') return Response.json({ status: 'pending', hash: 'abc12' })
      if (url.includes('abandon=1')) return Response.json({ status: 'timeout' })
      return new Promise<Response>((_, reject) => {
        init.signal!.addEventListener('abort', () => reject(new Error('aborted')))
        queueMicrotask(() => quit.abort())
      })
    }
    expect(await relayPermission(dir, ask('claude'), { fetchImpl: as(f), signal: quit.signal })).toEqual({ decision: null, status: 'cancelled' })
    expect(urls.at(-1)).toContain('hash=abc12&abandon=1')
  })

  it('等着等着有人动了那台电脑 ⇒ 主人回来了,收卡交还终端;开卡时就说不清在不在的、探不到的,接着等', async () => {
    api()
    const run = async (idle_s: number | undefined, probes: (number | null)[]) => {
      const answers = ['pending', 'pending', 'allow']
      const urls: string[] = []
      const f = async (url: string, init: RequestInit) => {
        urls.push(url)
        if (init.method === 'POST') return Response.json({ status: 'pending', hash: 'abc12' })
        return Response.json({ status: url.includes('abandon=1') ? 'timeout' : answers.shift() })
      }
      const r = await relayPermission(dir, { ...ask('claude'), ...(idle_s === undefined ? {} : { idle_s }) }, { fetchImpl: as(f), idle: async () => probes.shift() ?? null })
      return { ...r, withdrawn: urls.some(u => u.includes('abandon=1')) }
    }
    expect(await run(900, [920, 3])).toEqual({ decision: null, status: 'owner_present', withdrawn: true })
    expect(await run(900, [920, 940])).toEqual({ decision: 'allow', status: 'allow', withdrawn: false })
    expect(await run(900, [null, null])).toEqual({ decision: 'allow', status: 'allow', withdrawn: false })
    expect(await run(undefined, [3, 3])).toEqual({ decision: 'allow', status: 'allow', withdrawn: false })
  })

  it('没拿到决定:终端还在问的才补「等你批准」;没到点就收掉的(会话往前走了)不补', () => {
    expect(terminalStillAsks('owner_present', 'claude', 0)).toBe(true)
    expect(terminalStillAsks('undelivered', 'codex', 0)).toBe(true)
    expect(terminalStillAsks('timeout', 'codex', RELAY_TOTAL_MS)).toBe(true)
    expect(terminalStillAsks('timeout', 'claude', RELAY_TOTAL_MS)).toBe(false)
    expect(terminalStillAsks('cancelled', 'claude', 0)).toBe(false)
  })

  it('问结果时偶尔没回话 ⇒ 接着等;连着三次 ⇒ 算了', async () => {
    api()
    const script = (steps: string[]) => async (url: string, init: RequestInit) => {
      if (init.method === 'POST') return Response.json({ status: 'pending', hash: 'abc12' })
      if (url.includes('abandon=1')) return Response.json({ status: 'timeout' })
      const step = steps.shift()!
      if (step === 'down') throw new Error('down')
      return Response.json({ status: step })
    }
    const sleep = async () => {}
    expect(await relayPermission(dir, ask('claude'), { fetchImpl: as(script(['down', 'down', 'pending', 'down', 'allow'])), sleep })).toEqual({ decision: 'allow', status: 'allow' })
    expect(await relayPermission(dir, ask('claude'), { fetchImpl: as(script(['down', 'down', 'down', 'allow'])), sleep })).toEqual({ decision: null, status: 'down' })
  })

  it('早先接上的:只把自家权限那一条的旧 150 秒加长;主人改过的、别人的、Codex 的不动', () => {
    const file = join(dir, 'settings.json')
    installHooks(file, 'claude', '"/x/cli" hook claude')
    const read = () => JSON.parse(readFileSync(file, 'utf8'))
    const fresh = read()
    const old = structuredClone(fresh)
    old.hooks.PermissionRequest[0].hooks[0].timeout = 150
    old.hooks.PermissionRequest.unshift({ hooks: [{ type: 'command', command: './mine.sh', timeout: 150 }] })
    writeFileSync(file, JSON.stringify(old))
    expect(extendClaudePermissionTimeout(file, true)).toBe(true)
    expect(read()).toEqual(old)
    expect(extendClaudePermissionTimeout(file)).toBe(true)
    fresh.hooks.PermissionRequest.unshift(old.hooks.PermissionRequest[0])
    expect(read()).toEqual(fresh)
    expect(extendClaudePermissionTimeout(file)).toBe(false)
    old.hooks.PermissionRequest[1].hooks[0].timeout = 60
    writeFileSync(file, JSON.stringify(old))
    expect(extendClaudePermissionTimeout(file)).toBe(false)
    expect(extendClaudePermissionTimeout(join(dir, 'none.json'))).toBe(false)
  })
})
