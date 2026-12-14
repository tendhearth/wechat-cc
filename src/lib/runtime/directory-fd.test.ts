import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, lstatSync, mkdtempSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { removeTempDir } from '../test-temp'
import { directoryFdSupported, lockDirectoryWriter } from './directory-fd'

let directory: string
beforeEach(() => { directory = realpathSync.native(mkdtempSync(join(tmpdir(), 'goal-writer-'))) })
afterEach(() => { removeTempDir(directory) })

it.skipIf(!directoryFdSupported)('preserves a live owner claim and reclaims it after a process crash', async () => {
  const key = lstatSync(directory, { bigint: true })
  const child = spawn(process.execPath, ['-e', `
    const { execFileSync } = require('node:child_process');
    const { writeFileSync } = require('node:fs');
    const { randomUUID } = require('node:crypto');
    const ps = process.platform === 'darwin' ? '/bin/ps' : '/usr/bin/ps';
    const started = Date.parse(execFileSync(ps, ['-o', 'lstart=', '-p', String(process.pid)], {
      encoding: 'utf8', env: { LC_ALL: 'C', TZ: 'UTC' }
    }).trim() + ' UTC');
    writeFileSync(process.argv[1] + process.pid + '-' + started + '-' + randomUUID(), '', { flag: 'wx', mode: 0o600 });
    process.stdout.write('ready');
    setInterval(() => {}, 1000);
  `, join(directory, `.git-standing-goal-writer-${key.dev}-${key.ino}-`)], { stdio: ['ignore', 'pipe', 'ignore'] })
  const exited = once(child, 'exit')
  let claim: string | undefined
  try {
    await Promise.race([once(child.stdout!, 'data'), exited.then(() => { throw Error('lock owner exited before publishing') })])
    claim = readdirSync(directory)[0]
    expect(claim).toBeDefined()
    expect(() => lockDirectoryWriter(directory, key)).toThrow('directory_writer_busy')
    expect(readdirSync(directory)).toEqual([claim])
  } finally {
    child.kill('SIGKILL')
    await exited
  }
  const writer = lockDirectoryWriter(directory, key)
  try {
    expect(existsSync(join(directory, claim!))).toBe(false)
    expect(readdirSync(directory)).toHaveLength(1)
    writer.check()
  } finally { writer.release() }
  expect(readdirSync(directory)).toEqual([])
})

it.skipIf(!directoryFdSupported)('reclaims an old start time for a reused PID and preserves an unverified link', () => {
  const key = lstatSync(directory, { bigint: true })
  const prefix = `.git-standing-goal-writer-${key.dev}-${key.ino}-${process.pid}-1-`
  const stale = join(directory, prefix + '11111111-1111-1111-1111-111111111111')
  writeFileSync(stale, '', { flag: 'wx', mode: 0o600 })
  lockDirectoryWriter(directory, key).release()
  expect(existsSync(stale)).toBe(false)

  const linked = prefix + '22222222-2222-2222-2222-222222222222'
  symlinkSync('missing', join(directory, linked))
  expect(() => lockDirectoryWriter(directory, key)).toThrow('directory_writer_busy')
  expect(readdirSync(directory)).toEqual([linked])
})
