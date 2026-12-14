/**
 * `<stateDir>/permissions.json` —— 设置时要过的系统权限,每一项的结果(设计稿 2026-12-07 §3.1)。
 *
 * 形状:`{ version: 1, items: { screen?: { state, requestedAt?, checkedAt }, documents?: …, desktop?: …, downloads?: … } }`。
 * requestedAt:最近一次在设置时请求的时间(没请求过就没有);checkedAt:最近一次知道结果的时间。
 * doctor / `/v1/health` / `GET /v1/permissions` 读它。读坏了 ⇒ 当没有(下次写会覆盖),不让 daemon 起不来。
 */
import { join } from 'node:path'
import { existsSync } from 'node:fs'
import { readJsonFile } from '../../lib/read-json-file'
import { writeJsonAtomic } from '../../lib/json-file'
import { SETUP_PERMISSION_ITEMS, type SetupPermissionItemT, type SetupPermissionStateT } from '@wechat-cc/protocol/desktop-api'

export type PermissionItem = SetupPermissionItemT
export type PermissionState = SetupPermissionStateT
export const PERMISSION_ITEMS: readonly PermissionItem[] = SETUP_PERMISSION_ITEMS
export const FOLDER_ITEMS = ['documents', 'desktop', 'downloads'] as const satisfies readonly PermissionItem[]
export type FolderItem = (typeof FOLDER_ITEMS)[number]

export interface PermissionRecord {
  state: PermissionState
  requestedAt?: string
  checkedAt: string
}

export interface PermissionsFile {
  version: 1
  items: Partial<Record<PermissionItem, PermissionRecord>>
}

const STATES: ReadonlySet<string> = new Set(['granted', 'denied', 'pending', 'unsupported'])

export function permissionsPath(stateDir: string): string {
  return join(stateDir, 'permissions.json')
}

function parseRecord(raw: unknown): PermissionRecord | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  if (typeof r.state !== 'string' || !STATES.has(r.state) || typeof r.checkedAt !== 'string') return null
  return {
    state: r.state as PermissionState,
    ...(typeof r.requestedAt === 'string' ? { requestedAt: r.requestedAt } : {}),
    checkedAt: r.checkedAt,
  }
}

/** 不存在 / 读坏 / 形状不对 ⇒ 空表;只认识的项、合法的状态才留下。 */
export function readPermissions(stateDir: string): PermissionsFile {
  const path = permissionsPath(stateDir)
  const empty: PermissionsFile = { version: 1, items: {} }
  if (!existsSync(path)) return empty
  let raw: unknown
  try { raw = readJsonFile(path) } catch { return empty }
  const items = (raw as { items?: unknown } | null)?.items
  if (!items || typeof items !== 'object') return empty
  const out: PermissionsFile = { version: 1, items: {} }
  for (const key of PERMISSION_ITEMS) {
    const rec = parseRecord((items as Record<string, unknown>)[key])
    if (rec) out.items[key] = rec
  }
  return out
}

/** 原子写(tmp + rename,0600)。 */
export function writePermissions(stateDir: string, file: PermissionsFile): void {
  writeJsonAtomic(permissionsPath(stateDir), file, { mode: 0o600 })
}
