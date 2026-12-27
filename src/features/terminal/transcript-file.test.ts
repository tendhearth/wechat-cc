import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, it } from 'vitest'
import { removeTempDir } from '../../lib/test-temp'
import { findTranscript } from './transcript-file'

it('记下的路径还在就用它;没记的按会话号找;Codex 压过的算在,交出没压的名字;真没了 ⇒ null', () => {
  const dir = mkdtempSync(join(tmpdir(), 'transcript-file-'))
  try {
    const roots = { claudeProjectsRoot: join(dir, 'projects'), codexRoot: join(dir, 'sessions') }
    const put = (path: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, ''); return path }
    const claude = put(join(roots.claudeProjectsRoot, '-w-proj', 'c1.jsonl'))
    const old = join(roots.codexRoot, '2026', '11', '30', 'rollout-2026-11-30T10-00-00-x1.jsonl')
    put(old + '.zst')
    const today = put(join(roots.codexRoot, '2026', '12', '26', 'rollout-2026-12-26T10-00-00-x2.jsonl'))
    const find = (source: string, session_id: string, transcript_path?: string) => findTranscript({ source, session_id, ...(transcript_path ? { transcript_path } : {}) }, roots)
    expect(find('claude', 'c1')).toBe(claude)
    expect(find('claude', 'c1', join(dir, 'moved.jsonl'))).toBe(claude)
    expect(find('codex', 'x1')).toBe(old)
    expect(find('codex', 'x1', old)).toBe(old)
    expect(find('codex', 'x2', today)).toBe(today)
    expect(find('codex', 'gone')).toBeNull()
    expect(find('claude', 'gone')).toBeNull()
    expect(find('cursor', 'x1')).toBeNull()
  } finally { removeTempDir(dir) }
})
