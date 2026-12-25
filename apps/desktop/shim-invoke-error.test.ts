import { describe, expect, it } from 'vitest'
import { invokeErrorMessage } from './shim-invoke-error.js'

describe('shim invoke 的错误串与 lib.rs 一致', () => {
  it('码一律原样,带了 reason 也不拼;不是 JSON ⇒ HTTP 状态', () => {
    expect(invokeErrorMessage(409, JSON.stringify({ error: 'workbench_busy', reason: 'x' }))).toBe('workbench_busy')
    expect(invokeErrorMessage(428, JSON.stringify({ error: 'unattended_ack_required', reason: 'y' }))).toBe('unattended_ack_required')
    expect(invokeErrorMessage(400, JSON.stringify({ error: 'invalid', reason: 'z' }))).toBe('invalid')
    expect(invokeErrorMessage(500, 'oops')).toBe('HTTP 500')
  })
  it('toString 出来的源码能在页面里直接跑', () => {
    const fn = new Function(`${invokeErrorMessage.toString()}; return invokeErrorMessage`)() as typeof invokeErrorMessage
    expect(fn(422, JSON.stringify({ error: 'some_code', reason: 'r' }))).toBe('some_code')
  })
})
