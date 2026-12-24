/** Read-only mirror of openai/codex trust identities. Never grants trust.
 * See docs/reference/codex-hook-trust.md and rust-v0.178.0 codex-rs/hooks/src/engine/discovery.rs.
 */
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { parse } from 'smol-toml'
import { ownedHookDefinitions } from './hook'
import { readJsonFile } from '../lib/read-json-file'
import { writeFileAtomic } from '../lib/json-file'

import type { CodexTrustState, CodexHookTrust } from '../domain/codex-hook-trust'
export { codexTrustMessage, type CodexHookTrust } from '../domain/codex-hook-trust'
type Options = { evidenceFile?: string; version?: string | null }
const labels: Record<string, string> = { SessionStart: 'session_start', Stop: 'stop', PermissionRequest: 'permission_request', UserPromptSubmit: 'user_prompt_submit', SessionEnd: 'session_end' }
const sorted = (v: unknown): unknown => Array.isArray(v) ? v.map(sorted) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([k, x]) => [k, sorted(x)])) : v
const digest = (v: unknown) => `sha256:${createHash('sha256').update(JSON.stringify(sorted(v))).digest('hex')}`
const supportedVersion = (version?: string | null) => version?.trim().match(/^(?:codex-cli )?(0\.144\.4|0\.167\.0|0\.177\.4|0\.178\.0|0\.179\.0)$/)?.[1]

export function codexHookDefinitions(file: string, version?: string | null) {
  const rule = supportedVersion(version)
  const legacy = rule === '0.144.4', since178 = rule === '0.178.0' || rule === '0.179.0', since177 = rule === '0.177.4' || since178
  return ownedHookDefinitions(file, 'codex').flatMap(d => {
    const h = d.handler, event = labels[d.event]
    if (!event || (legacy && (d.event === 'SessionEnd' || h.async === true))) return []
    const timeout = typeof h.timeout === 'number' ? h.timeout : d.event === 'SessionEnd' ? 1 : 600
    const normalized: Record<string, unknown> = {
      type: 'command', command: process.platform === 'win32' ? h.commandWindows ?? h.command_windows ?? h.command : h.command,
      timeout: d.event === 'SessionEnd' ? Math.max(1, Math.min(3, timeout)) : Math.max(1, timeout), async: h.async ?? false,
      ...(typeof h.statusMessage === 'string' ? { statusMessage: h.statusMessage } : {}),
      ...(since177 && typeof h.onFailure === 'string' ? { onFailure: h.onFailure } : {}),
      // 0.178.0/0.179.0 serialize this opt-in only when it is true, so approvals given under 0.177.4 still match.
      ...(since178 && h.includeWorkspaceRoots === true ? { includeWorkspaceRoots: true } : {}),
    }
    if (!legacy && ['SessionStart', 'UserPromptSubmit'].includes(d.event) && typeof h.additionalContextLimit === 'number' && h.additionalContextLimit !== 2500) normalized.additionalContextLimit = h.additionalContextLimit
    const matcher = ['SessionStart', 'PermissionRequest', 'SessionEnd'].includes(d.event) ? d.matcher : undefined
    return [{ event: d.event, key: `${file}:${event}:${d.groupIndex}:${d.handlerIndex}`, hash: digest({ event_name: event, ...(typeof matcher === 'string' ? { matcher } : {}), hooks: [normalized] }) }]
  })
}

/** Includes raw owned definitions and positions; evidence cannot survive any definition change. */
function fingerprint(file: string): string { return digest({ file, definitions: ownedHookDefinitions(file, 'codex') }) }
export function codexEvidencePath(stateDir: string): string { return join(stateDir, 'codex-hook-evidence.json') }

export function recordCodexHookDefinitionChange(evidenceFile: string): void {
  try {
    mkdirSync(dirname(evidenceFile), { recursive: true })
    writeFileAtomic(evidenceFile, JSON.stringify({ fingerprint: 'definition-changed', changedAt: Date.now() }) + '\n')
  } catch { /* Install succeeds even when optional local evidence is unwritable. */ }
}

export function readCodexHookTrust(file: string, options: Options = {}): CodexHookTrust {
  const result = (state: CodexTrustState, evidence: CodexHookTrust['evidence'], disabled = false): CodexHookTrust => ({ state, evidence, ...(disabled ? { disabled: true } : {}), version: options.version ?? null })
  let observed: string | undefined
  let observedVersion: string | null | undefined
  try {
    if (options.evidenceFile) {
      const saved = readJsonFile<{ fingerprint: string; version?: string | null }>(options.evidenceFile)
      observed = saved.fingerprint; observedVersion = saved.version
    }
  } catch { /* no evidence */ }
  let current: string
  const rule = supportedVersion(options.version)
  try { current = fingerprint(file) } catch { return result(rule ? 'untrusted' : 'unknown', 'none') }
  let config: Record<string, any> | undefined
  try {
    const path = join(dirname(file), 'config.toml'), st = statSync(path)
    if (!st.isFile() || st.size > 2 * 1024 * 1024) throw Error('not_small_config')
    config = parse(readFileSync(path, 'utf8'))
  } catch { /* Missing or inaccessible config cannot prove approval of the current definitions. */ }
  if ((config?.features?.hooks ?? config?.features?.codex_hooks) === false) return result('untrusted', 'config', true)
  const states = config?.hooks?.state ?? {}
  const defs = codexHookDefinitions(file, options.version)
  if (defs.some(d => states[d.key]?.enabled === false)) return result('untrusted', 'config', true)
  // A cold probe or an unverified release cannot prove either approval or a need to review.
  if (!rule) return result('unknown', 'none')
  if (config) {
    if (defs.length > 0 && defs.every(d => states[d.key]?.trusted_hash === d.hash)) return result('trusted', 'config')
    const changed = defs.some(d => typeof states[d.key]?.trusted_hash === 'string' && states[d.key].trusted_hash !== d.hash)
      || Object.entries(states).some(([key, state]: [string, any]) => key.startsWith(`${file}:`) && defs.some(d => d.hash === state?.trusted_hash && d.key !== key))
    return result(changed || (!!observed && observed !== current) ? 'changed' : 'untrusted', 'config')
  }
  // Legacy invocation receipts cannot prove the loaded definition, position, process version,
  // or approval after invalidation. A fresh request must never relabel an old session as trusted.
  return result(observed && (observed !== current || observedVersion !== rule) ? 'changed' : 'untrusted', 'none')
}
