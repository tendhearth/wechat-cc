import { closeSync, constants, openSync, unlinkSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'

type DarwinFs = {
  openat(fd: number, name: Buffer, flags: number): number
  flock(fd: number, operation: number): number
}
let darwinFs: DarwinFs | undefined
if (process.platform === 'darwin' && process.versions.bun) {
  try {
    const ffi = createRequire(import.meta.url)('bun:ffi') as typeof import('bun:ffi')
    darwinFs = ffi.dlopen('/usr/lib/libSystem.B.dylib', {
      openat: {args:['i32','ptr','i32'],returns:'i32'},
      flock: {args:['i32','i32'],returns:'i32'},
    }).symbols
  } catch { /* Admission fails closed if the native primitives cannot load. */ }
}

export const directoryFdSupported = process.platform === 'linux' || !!darwinFs

/** The caller validates the single component before opening it. */
export function openDirectoryChild(parent: number, name: string, flags: number, windowsPath: string): number {
  const noFollow = flags | constants.O_NOFOLLOW | constants.O_NONBLOCK
  if (darwinFs) {
    // Darwin O_CLOEXEC: the descriptor must not escape into child processes.
    const fd = darwinFs.openat(parent, Buffer.from(name + '\0'), noFollow | 0x1000000)
    if (fd < 0) throw Error('directory_child_open_failed')
    return fd
  }
  if (process.platform === 'linux') return openSync(join('/proc/self/fd', String(parent), name), noFollow)
  // Windows is not admitted. Keep the ordinary broker available to offline fixtures.
  if (process.platform === 'win32') return openSync(windowsPath, flags)
  throw Error('directory_fd_unavailable')
}

/** Serialize broker writers across processes. The caller holds the directory descriptor throughout. */
export function lockDirectoryWriter(fd: number, windowsPath: string): () => void {
  if (darwinFs) {
    if (darwinFs.flock(fd, 2 | 4) !== 0) throw Error('directory_writer_busy') // LOCK_EX | LOCK_NB
    return () => { darwinFs!.flock(fd, 8) } // LOCK_UN
  }
  const directory = process.platform === 'linux' ? join('/proc/self/fd', String(fd)) : windowsPath
  const path = join(directory, '.git-standing-goal-writer')
  const lock = openSync(path, 'wx', 0o600)
  return () => { try { unlinkSync(path) } finally { closeSync(lock) } }
}
