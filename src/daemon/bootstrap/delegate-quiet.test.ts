/**
 * 静音后台手(Wave 4A-1):委派的 claude 子进程拿到非交互环境(QUIET_SUBPROCESS_ENV)。
 * 在真的 SDK 边界抓 spawn(spawnClaudeCodeProcess),没有起任何 CLI / 模型 —— 断言的是子进程真正拿到的 env。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildDelegateDispatch, delegateClaudeOptions } from './delegate'
import { saveAgentConfig } from '../../lib/agent-config'
import { QUIET_SUBPROCESS_ENV } from '../../lib/macos-quiet'

const boundary = vi.hoisted(() => ({ claude: vi.fn() }))
vi.mock('@anthropic-ai/claude-agent-sdk', async importOriginal => {
  const sdk = await importOriginal<typeof import('@anthropic-ai/claude-agent-sdk')>()
  return { ...sdk, query: (input: Parameters<typeof sdk.query>[0]) => sdk.query({ ...input, options: {
    ...input.options, executable: 'node', pathToClaudeCodeExecutable: '/offline/fake-claude.js',
    spawnClaudeCodeProcess: opts => { boundary.claude(opts); throw Error('captured_offline_delegate_spawn') },
  } }) }
})

const dirs: string[] = []
function stateDir(yiBrainQuiet?: boolean): string {
  const dir = mkdtempSync(join(tmpdir(), 'delegate-quiet-'))
  dirs.push(dir)
  if (yiBrainQuiet !== undefined) {
    saveAgentConfig(dir, {
      provider: 'claude', dangerouslySkipPermissions: true, autoStart: true, closeStopsDaemon: false,
      yi_brain: { relay: { relayUrl: 'wss://relay.example', hubDaemonId: 'hub-1' }, handId: 'home', authToken: 'k'.repeat(16), quiet: yiBrainQuiet },
    })
  }
  return dir
}
afterEach(() => {
  vi.unstubAllEnvs()
  boundary.claude.mockReset()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

/** 跑一次 claude 委派,返回 SDK 要交给子进程的 env。 */
async function capturedClaudeEnv(deps: Parameters<typeof buildDelegateDispatch>[0]): Promise<Record<string, string | undefined>> {
  const dispatch = buildDelegateDispatch({ claudeAvailable: true, ...deps })
  const r = await dispatch('claude', 'offline')
  expect(r.ok).toBe(false)   // captured at the SDK boundary; nothing was started
  expect(boundary.claude).toHaveBeenCalledOnce()
  return boundary.claude.mock.calls[0]![0].env
}

function stubAmbient(): void {
  // 先放一组「环境里本来就有」的值:不 quiet ⇒ 原样;quiet ⇒ 被 QUIET_SUBPROCESS_ENV 盖掉。其余变量照样继承。
  vi.stubEnv('GIT_TERMINAL_PROMPT', 'ambient')
  vi.stubEnv('SSH_ASKPASS_REQUIRE', 'ambient')
  vi.stubEnv('GCM_INTERACTIVE', 'ambient')
  vi.stubEnv('QUIET_TEST_KEEP_ME', 'kept')
}
const expectQuiet = (env: Record<string, string | undefined>) => {
  expect(env).toMatchObject({ ...QUIET_SUBPROCESS_ENV })
  expect(env.QUIET_TEST_KEEP_ME).toBe('kept')
}
const expectNotQuiet = (env: Record<string, string | undefined>) => {
  expect(env).toMatchObject({ GIT_TERMINAL_PROMPT: 'ambient', SSH_ASKPASS_REQUIRE: 'ambient', GCM_INTERACTIVE: 'ambient', QUIET_TEST_KEEP_ME: 'kept' })
}

describe('delegate claude subprocess env (quiet hand)', () => {
  it('quietSubprocess: true ⇒ the child env carries QUIET_SUBPROCESS_ENV on top of process.env', async () => {
    stubAmbient()
    expectQuiet(await capturedClaudeEnv({ stateDir: stateDir(), quietSubprocess: true }))
  })

  it('quietSubprocess unset ⇒ follows yi_brain.quiet === true from agent-config', async () => {
    stubAmbient()
    expectQuiet(await capturedClaudeEnv({ stateDir: stateDir(true) }))
  })

  it('quietSubprocess unset and yi_brain.quiet false / absent ⇒ env untouched', async () => {
    stubAmbient()
    expectNotQuiet(await capturedClaudeEnv({ stateDir: stateDir(false) }))
    boundary.claude.mockReset()
    expectNotQuiet(await capturedClaudeEnv({ stateDir: stateDir() }))
  })

  it('explicit quietSubprocess: false wins over yi_brain.quiet: true', async () => {
    stubAmbient()
    expectNotQuiet(await capturedClaudeEnv({ stateDir: stateDir(true), quietSubprocess: false }))
  })
})

describe('delegateClaudeOptions', () => {
  it('quiet ⇒ env = process.env + QUIET_SUBPROCESS_ENV; otherwise no env key (SDK inherits as before)', () => {
    vi.stubEnv('QUIET_TEST_KEEP_ME', 'kept')
    const quiet = delegateClaudeOptions({ path: '/w', claudeModel: 'm', claudeBin: '/bin/claude', quiet: true })
    expect(quiet).toMatchObject({
      cwd: '/w', model: 'm', pathToClaudeCodeExecutable: '/bin/claude', permissionMode: 'default',
      systemPrompt: { type: 'preset', preset: 'claude_code' }, settingSources: ['project', 'local'],
    })
    expect(quiet.env).toMatchObject({ ...QUIET_SUBPROCESS_ENV, QUIET_TEST_KEEP_ME: 'kept' })
    const plain = delegateClaudeOptions({ path: '/w', quiet: false })
    expect('env' in plain).toBe(false)
    expect(plain).toEqual({
      cwd: '/w', systemPrompt: { type: 'preset', preset: 'claude_code' }, settingSources: ['project', 'local'], permissionMode: 'default',
    })
  })
})
