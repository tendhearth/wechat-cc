import { execFile } from 'node:child_process'
import { statSync, accessSync, constants } from 'node:fs'
import { homedir, hostname } from 'node:os'
import { basename, isAbsolute, join } from 'node:path'
import { terminalBundle, terminalLocation, type TerminalLocation } from '@wechat-cc/protocol'
import type { CliFocusResult, CliSessionHostT, TerminalTopicRowT } from '@wechat-cc/protocol/desktop-api'
import type { CliSessionRow } from '../../ports/cli-session'
import { knownSessionHost, terminalFocusPlan, type FocusCommand } from './focus-plan'

type FocusSession = Pick<CliSessionRow, 'machine' | 'cwd' | 'terminal_json' | 'origin_agent'>
interface FocusDeps {
  lookup: (id: string) => FocusSession | null
  run?: (command: FocusCommand, timeout: number) => Promise<{ ok: boolean; stdout?: string; stderr?: string }>
  platform?: NodeJS.Platform
  machine?: string
  isDirectory?: (path: string) => boolean
  resolveAppName?: (bundle: string) => Promise<string | undefined>
  onHostName?: () => void
}

const bundledTools: Record<string, string> = {
  wezterm: 'WezTerm.app/Contents/MacOS/wezterm',
  kitten: 'kitty.app/Contents/MacOS/kitten',
}
function executable(command: string): string {
  if (isAbsolute(command)) return command
  const bundle = bundledTools[command]
  const paths = bundle ? [join('/Applications', bundle), join(homedir(), 'Applications', bundle)] : []
  paths.push(join('/opt/homebrew/bin', command), join('/usr/local/bin', command), join('/opt/local/bin', command))
  for (const candidate of paths) {
    try { accessSync(candidate, constants.X_OK); return candidate } catch { /* Try the next installation. */ }
  }
  return command
}

const runCommand: NonNullable<FocusDeps['run']> = ({ command, args, env }, timeout) => new Promise(resolve => {
  execFile(executable(command), args, {
    timeout, killSignal: 'SIGKILL', maxBuffer: 64 * 1024,
    ...(env ? { env: { ...process.env, ...env } } : {}),
  }, (error, stdout, stderr) => resolve({ ok: !error, stdout, stderr }))
})

function locationOf(session: FocusSession): TerminalLocation | undefined {
  try { return session.terminal_json ? terminalLocation(JSON.parse(session.terminal_json)) : undefined }
  catch { return undefined }
}

const isDirectory = (path: string) => isAbsolute(path) && (statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false)

async function spotlightName(bundle: string, run: NonNullable<FocusDeps['run']>) {
  const result = await run({ command: '/usr/bin/mdfind', args: ['-0', `kMDItemCFBundleIdentifier == "${bundle}"`] }, 1_000)
  if (!result.ok) return
  const path = result.stdout?.split('\0').find(p => p.endsWith('.app'))
  if (path) return basename(path, '.app').trim() || undefined
}

export function makeTerminalFocus(deps: FocusDeps) {
  const machine = deps.machine ?? hostname()
  const supported = (deps.platform ?? process.platform) === 'darwin'
  const local = (session: FocusSession) => session.machine === machine && !session.origin_agent
  const run = deps.run ?? runCommand
  const resolveAppName = deps.resolveAppName ?? ((bundle: string) => spotlightName(bundle, run))
  // undefined covers both pending and failed queries. Serialize lookups even for a long list.
  const names = new Map<string, string | undefined>()
  let pending = Promise.resolve()
  function hostOf(terminal: TerminalLocation, isLocal: boolean): CliSessionHostT | undefined {
    const bundle = terminalBundle(terminal)
    if (!bundle) return terminal.tmux || terminal.tmux_pane || terminal.tty ? { kind: 'terminal' } : undefined
    const known = knownSessionHost(bundle)
    if (known) return known
    if (!supported || !isLocal) return { kind: 'app' }
    if (!names.has(bundle)) {
      names.set(bundle, undefined)
      pending = pending.then(async () => {
        const name = await resolveAppName(bundle)
        if (!name) return
        names.set(bundle, name)
        deps.onHostName?.()
      }).catch(() => { /* A missing name never blocks the list or later queries. */ })
    }
    const name = names.get(bundle)
    return name ? { kind: 'app', name } : { kind: 'app' }
  }
  const none = (reason: NonNullable<CliFocusResult['reason']>): CliFocusResult => ({ ok: false, method: 'none', reason })
  const execute = async (command: FocusCommand) => {
    try { return await run(command, command.expect ? 8_000 : 1_500) }
    catch { return { ok: false } }
  }

  return {
    metadata(id: string): Pick<TerminalTopicRowT, 'terminal' | 'can_focus' | 'host'> {
      const session = deps.lookup(id)
      const terminal = session && locationOf(session)
      if (!terminal) return {}
      const plan = terminalFocusPlan(terminal)
      const host = hostOf(terminal, local(session))
      const canFocus = supported && local(session) && (plan.select.length > 0 || !!plan.activate)
      return { terminal, ...(host ? { host } : {}), ...(canFocus ? { can_focus: true as const } : {}) }
    },
    async focus(id: string): Promise<CliFocusResult> {
      const session = deps.lookup(id)
      if (!session) return none('not_found')
      if (!local(session)) return none('other_machine')
      const terminal = locationOf(session)
      if (!supported || !terminal) return none('no_location')
      const plan = terminalFocusPlan(terminal, session.cwd)
      const directory = plan.activate?.args[2]
      if (directory) {
        let exists = false
        try { exists = (deps.isDirectory ?? isDirectory)(directory) }
        catch { /* An unavailable directory still permits opening the app. */ }
        if (!exists) plan.activate?.args.pop()
      }
      let reason: CliFocusResult['reason']
      for (const command of plan.select) {
        const result = await execute(command)
        if (result.ok && (!command.expect || result.stdout?.trim() === command.expect)) continue
        reason = command.expect && /(?:^|\D)-1743(?:\D|$)/.test(result.stderr ?? '') ? 'automation_denied' : 'not_found'
        break
      }
      const selected = !reason && plan.select.length > 0
      if (selected && (plan.selectsApp || !plan.activate)) return { ok: true, method: 'exact' }
      if (!plan.activate) return none(reason ?? 'no_location')
      if (!(await execute(plan.activate)).ok) return none(reason === 'automation_denied' ? reason : 'app_unavailable')
      return { ok: true, method: selected ? 'exact' : 'app', ...(reason ? { reason } : {}) }
    },
  }
}
