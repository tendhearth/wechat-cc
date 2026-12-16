import { expect, it, vi } from 'vitest'
import { terminalFocusPlan } from './focus-plan'
import { makeTerminalFocus } from './focus'

const uuid = '12345678-1234-1212-abcd-123456789abc'
const app = (id: string, path?: string) => ({ command: '/usr/bin/open', args: ['-b', id, ...(path ? [path] : [])] })
const tty = '/dev/ttys004'
const terminal = { bundle_id: 'com.apple.Terminal', tty }

it.each([
  ['old session', null, [], undefined],
  ['empty location', {}, [], undefined],
  ['app without a tty or a pane', { bundle_id: 'com.example.agentapp' }, [], app('com.example.agentapp')],
  ['unknown terminal', { term_program: 'other' }, [], undefined],
  ['Warp', { bundle_id: 'dev.warp.Warp-Stable' }, [], app('dev.warp.Warp-Stable')],
  ['VS Code', { bundle_id: 'com.microsoft.VSCode' }, [], app('com.microsoft.VSCode', '/my repo')],
  ['Cursor', { bundle_id: 'com.todesktop.230313mzl4w4u92' }, [], app('com.todesktop.230313mzl4w4u92', '/my repo')],
  ['other app', { bundle_id: 'org.example.Terminal' }, [], app('org.example.Terminal')],
  ['tmux', { term_program: 'Apple_Terminal', tmux: '/tmp/tmux-501/default,123,0', tmux_pane: '%90', tty }, [
    { command: 'tmux', args: ['-S', '/tmp/tmux-501/default', 'select-window', '-t', '%90'] },
    { command: 'tmux', args: ['-S', '/tmp/tmux-501/default', 'select-pane', '-t', '%90'] },
  ], app('com.apple.Terminal')],
  ['WezTerm', { wezterm_pane: '99', wezterm_socket: '/tmp/wez.sock' }, [
    { command: 'wezterm', args: ['cli', 'activate-pane', '--pane-id', '99'], env: { WEZTERM_UNIX_SOCKET: '/tmp/wez.sock' } },
  ], app('com.github.wez.wezterm')],
  ['kitty', { kitty_window_id: '9', kitty_socket: 'unix:/tmp/kitty.sock' }, [
    { command: 'kitten', args: ['@', '--to', 'unix:/tmp/kitty.sock', 'focus-window', '--match', 'id:9'] },
  ], app('net.kovidgoyal.kitty')],
  ['kitty without a local socket', { kitty_window_id: '9' }, [], app('net.kovidgoyal.kitty')],
  ['Ghostty without a tty', { term_program: 'ghostty' }, [], app('com.mitchellh.ghostty')],
  ['invalid args', { bundle_id: '-bad', tmux: '/tmp/s,1,0', tmux_pane: '%1; x', iterm_session_id: `${uuid}"` }, [], undefined],
])('%s plans only documented argv', (_name, position, select, activate) => {
  const plan = terminalFocusPlan(position, '/my repo')
  expect(plan.select).toEqual(select)
  expect(plan.activate).toEqual(activate)
})

it.each([
  [{ iterm_session_id: `w0t1p0:${uuid}` }, 'com.googlecode.iterm2', [uuid, 'unique id', 'select targetTab', 'select targetSession', 'select targetWindow', 'activate']],
  [terminal, 'com.apple.Terminal', [tty, 'set selected of targetTab to true', 'set index of targetWindow to 1', 'activate']],
  [{ term_program: 'ghostty', tty }, 'com.mitchellh.ghostty', [tty, 'focus targetTerminal']],
] as const)('matches the locator and raises the exact tab or pane in AppleScript', (position, bundle, statements) => {
  const plan = terminalFocusPlan(position)
  expect(plan).toMatchObject({ selectsApp: true, activate: app(bundle), select: [{ command: '/usr/bin/osascript', expect: 'focused' }] })
  const [flag, script] = plan.select[0]!.args
  expect(flag).toBe('-e')
  expect(script).toContain(`tell application id "${bundle}"`)
  for (const statement of statements) expect(script).toContain(statement)
  expect(script).toContain('return "missing"')
})

const current = { machine: 'here', origin_agent: null, cwd: '/work', terminal_json: JSON.stringify(terminal) }
const located = (location: object) => ({ ...current, terminal_json: JSON.stringify(location) })
it.each([
  [{ term_program: 'Apple_Terminal' }, { kind: 'terminal', name: 'Terminal' }],
  [{ term_program: 'iTerm.app' }, { kind: 'terminal', name: 'iTerm2' }],
  [{ term_program: 'ghostty' }, { kind: 'terminal', name: 'Ghostty' }],
  [{ wezterm_pane: '6' }, { kind: 'terminal', name: 'WezTerm' }],
  [{ kitty_window_id: '3' }, { kind: 'terminal', name: 'kitty' }],
  [{ bundle_id: 'dev.warp.Warp-Stable' }, { kind: 'terminal', name: 'Warp' }],
  [{ bundle_id: 'com.microsoft.VSCode', tty }, { kind: 'editor', name: 'VS Code' }],
  [{ bundle_id: 'com.todesktop.230313mzl4w4u92' }, { kind: 'editor', name: 'Cursor' }],
  [{ tmux: '/tmp/s,1,0', tmux_pane: '%1' }, { kind: 'terminal' }],
  [{ tty }, { kind: 'terminal' }],
] as const)('identifies %o without querying the system', async (location, host) => {
  const run = vi.fn()
  const focus = makeTerminalFocus({ lookup: () => located(location), platform: 'darwin', machine: current.machine, run })
  expect(focus.metadata('s')).toMatchObject({ host })
  await Promise.resolve()
  expect(run).not.toHaveBeenCalled()
})

it('leaves missing, invalid and unrecognized locations unnamed', () => {
  const run = vi.fn()
  const focus = makeTerminalFocus({ lookup: id => located(JSON.parse(id)), platform: 'darwin', machine: current.machine, run })
  for (const raw of [{}, { bundle_id: 'invalid"query' }, { term_program: 'unknown' }]) {
    expect(focus.metadata(JSON.stringify(raw))).not.toHaveProperty('host')
  }
  expect(run).not.toHaveBeenCalled()
})

const agentApp = { bundle_id: 'com.example.agentapp' }
it('activates an app with the bundle alone, without waiting for a name or selecting a window', async () => {
  const run = vi.fn(async () => ({ ok: true }))
  const resolveAppName = vi.fn()
  const focus = makeTerminalFocus({ lookup: () => located(agentApp), platform: 'darwin', machine: current.machine, run, resolveAppName })
  await expect(focus.focus('s')).resolves.toEqual({ ok: true, method: 'app' })
  expect(run).toHaveBeenCalledExactlyOnceWith(app('com.example.agentapp'), 1500)
  expect(resolveAppName).not.toHaveBeenCalled()
})

it('does not use Spotlight on a non-macOS daemon', async () => {
  const run = vi.fn()
  const focus = makeTerminalFocus({ lookup: () => located(agentApp), platform: 'linux', machine: current.machine, run })
  expect(focus.metadata('s')).toEqual({ terminal: agentApp, host: { kind: 'app' } })
  await Promise.resolve()
  expect(run).not.toHaveBeenCalled()
})

it('keeps distinct bundle results separate after a failed lookup', async () => {
  const resolveAppName = vi.fn().mockRejectedValueOnce(Error('missing')).mockResolvedValueOnce('Second')
  const focus = makeTerminalFocus({ lookup: id => located({ bundle_id: id }), platform: 'darwin', machine: current.machine, resolveAppName })
  for (const id of ['com.example.first', 'com.example.second']) expect(focus.metadata(id).host).toEqual({ kind: 'app' })
  await vi.waitFor(() => expect(focus.metadata('com.example.second').host).toEqual({ kind: 'app', name: 'Second' }))
  expect(focus.metadata('com.example.first').host).toEqual({ kind: 'app' })
  expect(resolveAppName.mock.calls).toEqual([['com.example.first'], ['com.example.second']])
})

it('uses one bounded Spotlight query per local bundle and only exposes the app filename', async () => {
  const run = vi.fn(async () => ({ ok: true, stdout: '/tmp/other.txt\0/Applications/Example Preview.app\0' }))
  const focus = makeTerminalFocus({ lookup: () => located(agentApp), platform: 'darwin', machine: current.machine, run })
  expect(focus.metadata('one')).toEqual({ terminal: agentApp, can_focus: true, host: { kind: 'app' } })
  expect(focus.metadata('two').host).toEqual({ kind: 'app' })
  await vi.waitFor(() => expect(focus.metadata('one').host).toEqual({ kind: 'app', name: 'Example Preview' }))
  expect(run).toHaveBeenCalledExactlyOnceWith({
    command: '/usr/bin/mdfind', args: ['-0', 'kMDItemCFBundleIdentifier == "com.example.agentapp"'],
  }, 1000)
})

it.each([{ ok: true, stdout: '/tmp/result.txt\0' }, { ok: false, stdout: '/tmp/Partial.app\0' }, null])(
  'caches a failed or empty lookup without guessing a name (%o)', async result => {
    const run = vi.fn(async () => { if (!result) throw Error('timeout'); return result })
    const focus = makeTerminalFocus({ lookup: () => located(agentApp), platform: 'darwin', machine: current.machine, run })
    expect(focus.metadata('s').host).toEqual({ kind: 'app' })
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(focus.metadata('s').host).toEqual({ kind: 'app' })
    expect(run).toHaveBeenCalledTimes(1)
  },
)

it('never uses local app names or focus actions for a forwarded bundle', async () => {
  const run = vi.fn()
  const lookup = () => ({ ...located(agentApp), origin_agent: 'remote' })
  const focus = makeTerminalFocus({ lookup, platform: 'darwin', machine: current.machine, run })
  expect(focus.metadata('s')).toEqual({ terminal: agentApp, host: { kind: 'app' } })
  await expect(focus.focus('s')).resolves.toMatchObject({ ok: false, reason: 'other_machine' })
  expect(run).not.toHaveBeenCalled()
})

it.each([
  [current, { ok: true, stdout: 'focused\n' }, { ok: true, method: 'exact' }, 1],
  [current, { ok: false, stderr: 'AppleEvents (-1743)' }, { ok: true, method: 'app', reason: 'automation_denied' }, 2],
  [current, { ok: true, stdout: 'missing\n' }, { ok: true, method: 'app', reason: 'not_found' }, 2],
  [{ ...current, machine: 'away' }, { ok: true }, { ok: false, method: 'none', reason: 'other_machine' }, 0],
  [{ ...current, origin_agent: 'paired-peer' }, { ok: true }, { ok: false, method: 'none', reason: 'other_machine' }, 0],
  [{ ...current, terminal_json: null }, { ok: true }, { ok: false, method: 'none', reason: 'no_location' }, 0],
  [null, { ok: true }, { ok: false, method: 'none', reason: 'not_found' }, 0],
] as const)('executes only for a local session and reports exact vs fallback', async (session, first, result, calls) => {
  const run = vi.fn().mockResolvedValueOnce(first).mockResolvedValue({ ok: true })
  const focus = makeTerminalFocus({ platform: 'darwin', machine: 'here', lookup: () => session, run })
  await expect(focus.focus('session')).resolves.toEqual(result)
  expect(run).toHaveBeenCalledTimes(calls)
  if (calls) expect(run.mock.calls[0]?.[1]).toBe(8000)
  if (calls === 2) expect(run).toHaveBeenLastCalledWith(app(terminal.bundle_id), 1500)
})

it('uses a verified directory only for editor activation and surfaces failure', async () => {
  const editor = 'com.microsoft.VSCode'
  const run = vi.fn().mockRejectedValue(Error('unavailable'))
  const isDirectory = vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(false)
  const focus = makeTerminalFocus({
    platform: 'darwin', machine: 'here', lookup: () => ({ ...current, terminal_json: JSON.stringify({ bundle_id: editor }) }),
    run, isDirectory,
  })
  await expect(focus.focus('session')).resolves.toMatchObject({ method: 'none', reason: 'app_unavailable' })
  expect(run).toHaveBeenLastCalledWith(app(editor, '/work'), 1500)
  await focus.focus('session')
  expect(run).toHaveBeenLastCalledWith(app(editor), 1500)
})
