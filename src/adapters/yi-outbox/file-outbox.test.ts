import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createFileYiOutboxStore } from './file-outbox'

let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'yi-outbox-')) })
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

describe('createFileYiOutboxStore', () => {
  it('missing file ⇒ empty outbox', () => {
    expect(createFileYiOutboxStore(join(dir, 'none.json')).load()).toEqual({ completed: [] })
  })

  it('round-trips completed items', () => {
    const file = join(dir, 'sub', 'outbox.json')
    const store = createFileYiOutboxStore(file)
    const item = { taskId: 't1', requestId: 4, ok: false, reason: 'rate_limited', errorKind: 'rate_limited' as const, completedAt: 123 }
    store.save({ completed: [item, { taskId: 't2', ok: true, response: 'done', completedAt: 124 }] })
    expect(createFileYiOutboxStore(file).load()).toEqual({ completed: [item, { taskId: 't2', ok: true, response: 'done', completedAt: 124 }] })
    expect(JSON.parse(readFileSync(file, 'utf8')).completed).toHaveLength(2)
  })

  it.skipIf(process.platform === 'win32')('writes the file with mode 0600', () => {
    const file = join(dir, 'outbox.json')
    createFileYiOutboxStore(file).save({ completed: [] })
    expect(statSync(file).mode & 0o777).toBe(0o600)
  })

  it('corrupt / wrong-shaped file ⇒ empty outbox, bad entries dropped', () => {
    const file = join(dir, 'outbox.json')
    writeFileSync(file, '{not json')
    expect(createFileYiOutboxStore(file).load()).toEqual({ completed: [] })
    writeFileSync(file, '﻿' + JSON.stringify({ completed: [{ taskId: 'ok', ok: true, completedAt: 1 }, { junk: true }] }))
    expect(createFileYiOutboxStore(file).load()).toEqual({ completed: [{ taskId: 'ok', ok: true, completedAt: 1 }] })
  })
})
