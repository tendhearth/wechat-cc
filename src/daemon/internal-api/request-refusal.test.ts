import { afterEach, beforeEach, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parsePermissionRequest, postCliEvent, relayPermission } from '../../cli/hook'
import { removeTempDir } from '../../lib/test-temp'
import { createInternalApi } from './index'

let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'request-refusal-')) })
afterEach(() => removeTempDir(dir))

it('很长的命令和很长的最后一段话都过得了真的接口;不合格的那条,日志说得出是哪个字段、不带内容', async () => {
  const lines: string[] = []
  const api = createInternalApi({ stateDir: dir, daemonPid: 1, log: (_tag, line) => { lines.push(line) } })
  const got: { summary?: string; text?: string }[] = []
  api.mount('terminal', {
    'POST /v1/cli/permission': async (_q, body) => { got.push(body as object); return { status: 200, body: { status: 'owner_present' } } },
    'POST /v1/cli/event': async (_q, body) => { got.push(body as object); return { status: 200, body: { ok: true, action: 'scheduled' } } },
  })
  const { port, tokenFilePath } = await api.start()
  try {
    writeFileSync(join(dir, 'internal-api-info.json'), JSON.stringify({ baseUrl: `http://127.0.0.1:${port}`, tokenFilePath }))
    const req = parsePermissionRequest('claude', { hook_event_name: 'PermissionRequest', session_id: 's', cwd: '/w', tool_name: 'Bash',
      tool_input: { command: `git commit -m "${'私'.repeat(5000)}"` } })!
    expect(await relayPermission(dir, req)).toEqual({ decision: null, status: 'owner_present' })
    const event = { source: 'claude' as const, kind: 'stop' as const, session_id: 's', cwd: '/w' }
    expect(await postCliEvent(dir, { ...event, text: '私'.repeat(9000) })).toEqual({ ok: true, action: 'scheduled' })
    expect([got[0]!.summary?.length, got[1]!.text?.length]).toEqual([2000, 4000])

    const bad = await fetch(`http://127.0.0.1:${port}/v1/cli/event`, { method: 'POST',
      headers: { authorization: `Bearer ${readFileSync(tokenFilePath, 'utf8').trim()}`, 'content-type': 'application/json' },
      body: JSON.stringify({ ...event, cwd: '', text: '私'.repeat(9000) }) })
    expect(bad.status).toBe(400)
    expect(lines).toContain('400 POST /v1/cli/event schema mismatch: cwd too_small, text too_big')
  } finally { await api.stop() }
})
