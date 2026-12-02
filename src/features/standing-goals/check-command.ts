import { UNTIL_COMMAND_MAX } from '../../adapters/workbench/until'
import { credentialKind } from '../../domain/cli-transcript'

/** A direct Bun invocation. Paths are relative to the approved scope and never parsed by a shell. */
export function parseGoalCheck(command: unknown) {
  if (typeof command !== 'string' || command.length > UNTIL_COMMAND_MAX || /[\r\n]/.test(command) || !/^bun +[A-Za-z0-9_./@ -]+$/.test(command) || credentialKind(command)) return null
  const args = command.trimEnd().split(/ +/).slice(1)
  const test = args[0] === 'test'
  const paths = (test ? args.slice(1) : args).map(path => path.replace(/^\.\//, '').replace(/\/$/, ''))
  if (!paths.length || (!test && paths.length !== 1) || paths.some(path => !path.split('/').every(
    part => /^[A-Za-z0-9_@][A-Za-z0-9_.@-]*$/.test(part),
  ))) return null
  if (!test && !/\.(?:[cm]?[jt]s|tsx|jsx)$/.test(paths[0]!)) return null
  return {paths, test, argv: [...(test ? ['test'] : []), '--no-env-file', '--no-install', ...paths.map(path => './' + path)]}
}
