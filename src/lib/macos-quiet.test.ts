import { describe, expect, it } from 'vitest'
import {
  MACOS_QUIET_PROTECTIONS, QUIET_SUBPROCESS_ENV, applyMacosQuietDefaults, inspectMacosQuietState, setDarwinBackgroundQos,
  type MacosQuietRunResult,
} from './macos-quiet'

/** 假的命令执行器:记下每条命令,按脚本回结果。绝不碰真的 `defaults` / `taskpolicy`。 */
function fakeRunner(script: (cmd: string[]) => MacosQuietRunResult) {
  const calls: string[][] = []
  return { calls, run: (cmd: string[]) => { calls.push(cmd); return script(cmd) } }
}
const ok = (stdout = ''): MacosQuietRunResult => ({ exitCode: 0, stdout, stderr: '' })
const fail = (stderr = 'boom', exitCode = 1): MacosQuietRunResult => ({ exitCode, stdout: '', stderr })

describe('QUIET_SUBPROCESS_ENV', () => {
  it('is the exact non-interactive env and frozen', () => {
    expect(QUIET_SUBPROCESS_ENV).toEqual({
      CI: '1', GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', SSH_ASKPASS: '/usr/bin/false', SSH_ASKPASS_REQUIRE: 'force',
      HOMEBREW_NO_AUTO_UPDATE: '1', HOMEBREW_NO_INSTALL_CLEANUP: '1', NEXT_TELEMETRY_DISABLED: '1',
    })
    expect(Object.isFrozen(QUIET_SUBPROCESS_ENV)).toBe(true)
    expect(() => { (QUIET_SUBPROCESS_ENV as Record<string, string>).CI = '0' }).toThrow()
  })
  it('lists four protections', () => {
    expect(MACOS_QUIET_PROTECTIONS).toHaveLength(4)
    expect(MACOS_QUIET_PROTECTIONS.join('\n')).toMatch(/DialogType=none[\s\S]*taskpolicy -b[\s\S]*QUIET_SUBPROCESS_ENV[\s\S]*127\.0\.0\.1/)
  })
})

describe('inspectMacosQuietState', () => {
  it('non-darwin ⇒ unsupported, nothing to suppress, runs nothing', () => {
    const f = fakeRunner(() => ok('none'))
    expect(inspectMacosQuietState({ platform: 'linux', run: f.run })).toEqual({ supported: false, crashDialogSuppressed: true, dialogType: null })
    expect(f.calls).toEqual([])
  })
  it('reads com.apple.CrashReporter DialogType', () => {
    const f = fakeRunner(() => ok('none\n'))
    expect(inspectMacosQuietState({ platform: 'darwin', run: f.run })).toEqual({ supported: true, crashDialogSuppressed: true, dialogType: 'none' })
    expect(f.calls).toEqual([['defaults', 'read', 'com.apple.CrashReporter', 'DialogType']])
  })
  it.each([['None', true], ['SERVER', true], ['server', true], ['crashreport', false], ['developer', false], ['basic', false]])(
    'DialogType %s ⇒ suppressed %s (case-insensitive)', (value, suppressed) => {
      const f = fakeRunner(() => ok(`${value}\n`))
      expect(inspectMacosQuietState({ platform: 'darwin', run: f.run })).toEqual({ supported: true, crashDialogSuppressed: suppressed, dialogType: value })
    })
  it('non-zero exit (key never set) ⇒ dialogType null, not suppressed', () => {
    const f = fakeRunner(() => fail('The domain/default pair of (com.apple.CrashReporter, DialogType) does not exist'))
    expect(inspectMacosQuietState({ platform: 'darwin', run: f.run })).toEqual({ supported: true, crashDialogSuppressed: false, dialogType: null })
  })
  it('a throwing runner is treated as a failed read', () => {
    expect(inspectMacosQuietState({ platform: 'darwin', run: () => { throw new Error('ENOENT') } }))
      .toEqual({ supported: true, crashDialogSuppressed: false, dialogType: null })
  })
})

describe('applyMacosQuietDefaults', () => {
  it('non-darwin ⇒ ok without running anything', () => {
    const f = fakeRunner(() => fail())
    expect(applyMacosQuietDefaults({ platform: 'win32', run: f.run })).toEqual({ ok: true, state: { supported: false, crashDialogSuppressed: true, dialogType: null } })
    expect(f.calls).toEqual([])
  })
  it('writes DialogType none and re-inspects', () => {
    let written: string | null = null
    const f = fakeRunner(cmd => {
      if (cmd[1] === 'write') { written = cmd[4]!; return ok() }
      return written ? ok(`${written}\n`) : fail('does not exist')
    })
    expect(applyMacosQuietDefaults({ platform: 'darwin', run: f.run })).toEqual({ ok: true, state: { supported: true, crashDialogSuppressed: true, dialogType: 'none' } })
    expect(f.calls).toEqual([
      ['defaults', 'write', 'com.apple.CrashReporter', 'DialogType', 'none'],
      ['defaults', 'read', 'com.apple.CrashReporter', 'DialogType'],
    ])
  })
  it('write fails ⇒ ok false with the error, state still reported', () => {
    const f = fakeRunner(cmd => cmd[1] === 'write' ? fail('permission denied', 2) : ok('crashreport'))
    const r = applyMacosQuietDefaults({ platform: 'darwin', run: f.run })
    expect(r.ok).toBe(false)
    expect(r.error).toContain('permission denied')
    expect(r.error).toContain('exited 2')
    expect(r.state).toEqual({ supported: true, crashDialogSuppressed: false, dialogType: 'crashreport' })
  })
  it('write "succeeds" but read-back disagrees ⇒ ok false', () => {
    const f = fakeRunner(cmd => cmd[1] === 'write' ? ok() : ok('developer'))
    const r = applyMacosQuietDefaults({ platform: 'darwin', run: f.run })
    expect(r).toMatchObject({ ok: false, state: { crashDialogSuppressed: false, dialogType: 'developer' } })
    expect(r.error).toMatch(/read back developer/)
  })
})

describe('setDarwinBackgroundQos', () => {
  it('non-darwin ⇒ ok, runs nothing', () => {
    const f = fakeRunner(() => fail())
    expect(setDarwinBackgroundQos(123, true, { platform: 'linux', run: f.run })).toEqual({ ok: true })
    expect(f.calls).toEqual([])
  })
  it('enabled ⇒ taskpolicy -b -p <pid>; disabled ⇒ -B', () => {
    const f = fakeRunner(() => ok())
    expect(setDarwinBackgroundQos(4242, true, { platform: 'darwin', run: f.run })).toEqual({ ok: true })
    expect(setDarwinBackgroundQos(4242, false, { platform: 'darwin', run: f.run })).toEqual({ ok: true })
    expect(f.calls).toEqual([['/usr/sbin/taskpolicy', '-b', '-p', '4242'], ['/usr/sbin/taskpolicy', '-B', '-p', '4242']])
  })
  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])('rejects pid %s without running anything', (pid) => {
    const f = fakeRunner(() => ok())
    const r = setDarwinBackgroundQos(pid, true, { platform: 'darwin', run: f.run })
    expect(r.ok).toBe(false)
    expect(r.error).toMatch(/invalid pid/)
    expect(f.calls).toEqual([])
  })
  it('non-zero exit ⇒ ok false with stderr', () => {
    const f = fakeRunner(() => fail('Operation not permitted'))
    const r = setDarwinBackgroundQos(7, true, { platform: 'darwin', run: f.run })
    expect(r).toEqual({ ok: false, error: '/usr/sbin/taskpolicy -b -p 7 exited 1: Operation not permitted' })
  })
})
