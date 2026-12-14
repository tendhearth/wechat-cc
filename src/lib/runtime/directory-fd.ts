import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, unlinkSync, type BigIntStats } from 'node:fs'
import { join } from 'node:path'
import { O_NOFOLLOW, sameFile, verifyFromFilesystemRoot, type FileIdentity } from './anchored-path'

export const directoryFdSupported = process.platform === 'linux' || process.platform === 'darwin'

const busy = 'directory_writer_busy'
const errno = (error: unknown) => (error as NodeJS.ErrnoException).code

function startTime(pid: number): number | undefined {
  if (process.platform === 'win32') return 0 // Offline fixtures only.
  try {
    const start = execFileSync(process.platform === 'darwin' ? '/bin/ps' : '/usr/bin/ps', ['-o', 'lstart=', '-p', String(pid)], {
      encoding: 'utf8', timeout: 1000, stdio: ['ignore', 'pipe', 'ignore'], env: { LC_ALL: 'C', TZ: 'UTC' },
    }).trim()
    const ms = Date.parse(`${start} UTC`)
    return start && Number.isSafeInteger(ms) && ms > 0 ? ms : undefined
  } catch { return undefined }
}

function ownerExited(pid: number, started: number): boolean {
  try { process.kill(pid, 0) }
  catch (error) { return errno(error) === 'ESRCH' }
  const current = startTime(pid)
  return current !== undefined && current !== started
}

function lockStat(path: string): BigIntStats | undefined {
  try { return lstatSync(path, {bigint: true}) }
  catch (error) { if (errno(error) !== 'ENOENT') throw error }
}

/**
 * Each attempt publishes a unique wx claim before scanning for other writers.
 * Overlapping writers cannot both proceed: the later publication must see the
 * earlier claim while it is held. Simultaneous attempts may both return busy.
 * PID/start time are part of the name so death during creation leaves an
 * identifiable claim. Reapers never reuse a name or unlink a successor's claim.
 */
export function lockDirectoryWriter(directory: string, workspace: FileIdentity): { check(): void; release(): void } {
  const anchor = verifyFromFilesystemRoot(directory, busy).stat
  const checkDirectory = () => {
    if (!sameFile(anchor, verifyFromFilesystemRoot(directory, busy).stat)) throw Error(busy)
  }
  const started = startTime(process.pid)
  if (started === undefined) throw Error(busy)
  const prefix = `.git-standing-goal-writer-${workspace.dev}-${workspace.ino}-`
  const name = `${prefix}${process.pid}-${started}-${randomUUID()}`
  const path = join(directory, name)
  checkDirectory()
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | O_NOFOLLOW, 0o600)
  let ours: BigIntStats
  try { ours = fstatSync(fd, {bigint: true}) }
  catch (error) { closeSync(fd); throw error }
  const check = () => {
    checkDirectory()
    const current = lockStat(path)
    if (!current?.isFile() || current.nlink !== 1n || !sameFile(ours, current)) throw Error(busy)
  }
  const remove = (path: string, expected: FileIdentity) => {
    checkDirectory()
    const current = lockStat(path)
    if (!current) return
    if (!sameFile(expected, current)) throw Error(busy)
    try { unlinkSync(path) } catch (error) { if (errno(error) !== 'ENOENT') throw error }
  }
  const release = () => { try { remove(path, ours) } finally { closeSync(fd) } }
  try {
    check()
    for (const entry of readdirSync(directory)) {
      if (entry === name || !entry.startsWith(prefix)) continue
      const other = join(directory, entry)
      const stat = lockStat(other)
      if (!stat) continue
      const owner = /^([1-9]\d{0,9})-(\d{1,16})-[0-9a-f-]{36}$/.exec(entry.slice(prefix.length))
      const pid = Number(owner?.[1]), time = Number(owner?.[2])
      if (!owner || pid > 0x7fffffff || !Number.isSafeInteger(time) ||
        (time === 0 && directoryFdSupported) || !stat.isFile() || stat.nlink !== 1n ||
        stat.size !== 0n || (directoryFdSupported && (stat.uid !== BigInt(process.getuid!()) || (stat.mode & 0o077n) !== 0n)) ||
        !ownerExited(pid, time)) throw Error(busy)
      remove(other, stat)
    }
    check()
    return { check, release }
  } catch (error) {
    release()
    throw error
  }
}
