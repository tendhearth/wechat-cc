import { closeSync, constants, fstatSync, openSync } from 'node:fs'
import { join } from 'node:path'
import { readBounded } from '../../adapters/workbench/anchored-fs'
import { parseEnvFile } from '../../lib/env-file'

import { GOAL_KEY_NAME } from '../../lib/child-environment'

/** Daemon-only companion to daemon.env. Never loaded into the inherited environment. */
export function readGoalClaudeKey(stateDir: string): string | undefined {
  let fd: number | undefined
  try {
    fd = openSync(join(stateDir,'standing-goals.credentials'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) return undefined
    const {bytes} = readBounded(fd, 4096, 'goal_credentials_size', 'goal_credentials_changed')
    const key = parseEnvFile(bytes.toString('utf8'))[GOAL_KEY_NAME]
    return key && /^[\x21-\x7e]+$/.test(key) ? key : undefined
  } catch { return undefined }
  finally { if (fd !== undefined) closeSync(fd) }
}
