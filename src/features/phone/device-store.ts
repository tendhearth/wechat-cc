/**
 * 随身 CC 的长期设备令牌:落盘与注册表同步(梳理第 6 步,2026-09-29)。
 *
 * 文件仍是 `<stateDir>/settings-devices.json`(0600,上限 20 台),形状升级成
 * `{ "<token>": { id, created_at, last_seen_at, label? } }`;读到旧格式
 * (`{ "<token>": { created_at } }`)原地补齐。`id` = sha256(token) 前 8 位 hex ——
 * 撤销与展示都用它,秘钥本身不出现在界面和日志里。
 *
 * 设备令牌永不过期(导图 [定]:加主屏后一直能用),但能按台撤销。文件与内部 API 的
 * token-registry 的同步只在 `makeDeviceCredentials` 一处:面板与隧道都只认它。
 */
import { createHash, randomBytes } from 'node:crypto'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { readJsonFile } from '../../lib/read-json-file'
import type { PanelTokens } from '../../daemon/internal-api/token-registry'
import { readJsonObject, writeFileAtomic } from '../../lib/json-file'

const DEVICES_FILE = 'settings-devices.json'
const RESERVATIONS_FILE = 'phone-join-reservations.json'
const MAX_DEVICES = 20
const TOUCH_WRITE_INTERVAL_MS = 5 * 60_000
const MAX_LABEL = 24
const BUILD_REWRITE_MS = 24 * 60 * 60_000

/** `build`:这台最近一次握手报的 App 构建号(M6b,握手 `ClientHello.build`);兼容表(packages/protocol/src/wire-compat.ts)按它判退休。没报过 ⇒ 没有。 */
export interface DeviceRow { id: string; created_at: string; last_seen_at: string; label?: string; build?: string; build_seen_at?: string }
type PendingJoin = { requestId: string; expiresAt: number }
type DeviceCredential = { token: string; id: string }
type Stored = { ownerChatId?: string; pendingJoin?: PendingJoin; id?: string; created_at: string; last_seen_at?: string; label?: string; build?: string; build_seen_at?: string }

type Reservation = Stored & { pendingJoin: PendingJoin }

export interface DeviceStore {
  list(): DeviceRow[]
  belongsTo(id: string, ownerChatId: string): boolean
  tokens(): string[]
  pair(): DeviceCredential | null
  reserveJoin(join: PendingJoin, label: string): DeviceCredential | null
  activateJoin(requestId: string, id: string, nowSeconds: number): DeviceCredential | null
  clearPendingJoin(requestId?: string): void
  /** 返回被删的 token(调用方拿去撤注册表);不存在 ⇒ null。 */
  revoke(id: string): string | null
  /** 返回被删的全部 token。 */
  forgetAll(): string[]
  touch(id: string): void
  /** 记下这台握手报的构建号:变了才写盘;同一个号每天最多补写一次时间(和 touch 一样别每次连上都重写文件)。 */
  noteBuild(id: string, build: string): void
  label(id: string, text: string): boolean
  idOf(token: string): string | null
}

export const deviceIdOf = (token: string): string => createHash('sha256').update(token).digest('hex').slice(0, 8)
export const deviceSessionKey = (id: string): string => `device:${id}`

function cleanLabel(text: string): string {
  // eslint-disable-next-line no-control-regex
  return [...text.replace(/[\u0000-\u001f\u007f]/g, '').trim()].slice(0, MAX_LABEL).join('')
}

export function makeDeviceStore(stateDir: string, now: () => number = () => Date.now(), ownerChatId?: () => string | null): DeviceStore {
  const path = join(stateDir, DEVICES_FILE)
  const reservationsPath = join(stateDir, RESERVATIONS_FILE)
  const lastWrite = new Map<string, number>()

  const read = (strict = false): Record<string, Stored> => {
    let raw: Record<string, Stored>
    try { raw = readJsonFile(path) as Record<string, Stored> } catch (err) {
      if (strict && (err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
      return {}
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      if (strict) throw new Error('device_storage_failed')
      return {}
    }
    let upgraded = false
    const owner = ownerChatId?.()
    for (const [tok, row] of Object.entries(raw)) {
      if (!row || typeof row !== 'object' || typeof row.created_at !== 'string') { delete raw[tok]; upgraded = true; continue }
      if (!row.id) { row.id = deviceIdOf(tok); upgraded = true }
      // Existing daemon-local pairings already belong to the configured owner.
      // Record that association once so later owner changes do not transfer access.
      if (owner && !Object.hasOwn(row, 'ownerChatId') && !row.pendingJoin) { row.ownerChatId = owner; upgraded = true }
      if (!row.last_seen_at) { row.last_seen_at = row.created_at; upgraded = true }
    }
    if (upgraded) write(raw)
    return raw
  }
  // 原子写(临时文件 + rename):touch 每台每 5 分钟就要重写一次,写到一半断电留下半截
  // JSON,下一次读就是「没有设备」—— 评审 2026-09-29。
  const write = (rows: Record<string, Stored>) => {
    writeFileAtomic(path, JSON.stringify(rows, null, 2), { mode: 0o600 })
  }
  const toRow = (r: Stored): DeviceRow => {
    const row: DeviceRow = { id: r.id!, created_at: r.created_at, last_seen_at: r.last_seen_at! }
    if (r.label) row.label = r.label
    if (r.build) { row.build = r.build; if (r.build_seen_at) row.build_seen_at = r.build_seen_at }
    return row
  }
  const tokenFor = (rows: Record<string, Stored>, id: string, includePending = false) =>
    Object.keys(rows).find(t => rows[t]!.id === id && (includePending || !Object.hasOwn(rows[t]!, 'pendingJoin'))) ?? null
  const active = (row: Stored) => !Object.hasOwn(row, 'pendingJoin')

  const readReservations = () => readJsonObject(reservationsPath) as Record<string, Reservation>
  const writeReservations = (rows: Record<string, Reservation>) => {
    if (Object.keys(rows).length === 0) rmSync(reservationsPath, { force: true })
    else writeFileAtomic(reservationsPath, JSON.stringify(rows, null, 2), { mode: 0o600 })
  }

  function allocate(rows: Record<string, Stored>, reservations: Record<string, Reservation>) {
    if (Object.keys(rows).length + Object.keys(reservations).length >= MAX_DEVICES) return null
    let token: string
    let id: string
    do {
      token = 'd' + randomBytes(24).toString('hex')
      id = deviceIdOf(token)
    } while (tokenFor(rows, id, true) || tokenFor(reservations, id, true))
    const at = new Date(now()).toISOString()
    const owner = ownerChatId?.()
    return { token, id, row: { id, created_at: at, last_seen_at: at, ...(owner ? {ownerChatId:owner} : {}) } }
  }

  return {
    list: () => Object.values(read()).filter(active).map(toRow),
    belongsTo: (id, owner) => Object.values(read()).some(row => active(row) && row.id === id && row.ownerChatId === owner),
    tokens: () => Object.entries(read()).filter(([, row]) => active(row)).map(([token]) => token),
    pair() {
      const rows = read()
      const got = allocate(rows, readReservations())
      if (!got) return null
      const { token, id, row } = got
      rows[token] = row
      write(rows)
      return { token, id }
    },
    reserveJoin(pendingJoin, label) {
      const reservations = readReservations()
      const existing = Object.entries(reservations).find(([, row]) => row.pendingJoin.requestId === pendingJoin.requestId)
      if (existing) {
        if (existing[1].pendingJoin.expiresAt !== pendingJoin.expiresAt || existing[1].label !== label) {
          throw new Error('device_storage_failed')
        }
        return { token: existing[0], id: existing[1].id! }
      }
      const got = allocate(read(true), reservations)
      if (!got) return null
      const { token, id, row } = got
      reservations[token] = { ...row, label, pendingJoin }
      writeReservations(reservations)
      return { token, id }
    },
    activateJoin(requestId, id, nowSeconds) {
      const reservations = readReservations()
      const token = tokenFor(reservations, id, true)
      if (!token) return null
      const { pendingJoin, ...row } = reservations[token]!
      if (pendingJoin.requestId !== requestId || pendingJoin.expiresAt <= nowSeconds) return null
      const rows = read(true)
      // Consume the reservation before committing the active credential. A crash
      // between the two writes leaves no credential for either version to load.
      delete reservations[token]
      writeReservations(reservations)
      rows[token] = row
      write(rows)
      return { token, id }
    },
    clearPendingJoin(requestId) {
      if (requestId === undefined) {
        rmSync(reservationsPath, { force: true })
        // Discard reservations left in the device file by the initial C1a build.
        const rows = read()
        const activeRows = Object.entries(rows).filter(([, row]) => active(row))
        if (activeRows.length !== Object.keys(rows).length) write(Object.fromEntries(activeRows))
        return
      }
      const reservations = readReservations()
      const token = Object.keys(reservations).find(t => reservations[t]!.pendingJoin.requestId === requestId)
      if (!token) return
      delete reservations[token]
      writeReservations(reservations)
    },
    revoke(id) {
      const rows = read()
      const token = tokenFor(rows, id, true)
      if (token) {
        delete rows[token]
        write(rows)
        lastWrite.delete(id)
        return token
      }
      const reservations = readReservations()
      const reserved = tokenFor(reservations, id, true)
      if (!reserved) return null
      delete reservations[reserved]
      writeReservations(reservations)
      return reserved
    },
    forgetAll() {
      const toks = Object.keys(read())
      rmSync(reservationsPath, { force: true })
      write({})
      lastWrite.clear()
      return toks
    },
    touch(id) {
      const at = now()
      const prev = lastWrite.get(id)
      if (prev !== undefined && at - prev < TOUCH_WRITE_INTERVAL_MS) return
      const rows = read()
      const tok = tokenFor(rows, id)
      if (!tok) return
      rows[tok]!.last_seen_at = new Date(at).toISOString()
      write(rows)
      lastWrite.set(id, at)
    },
    noteBuild(id, build) {
      const rows = read()
      const tok = tokenFor(rows, id)
      if (!tok) return
      const row = rows[tok]!, at = now()
      if (row.build === build && row.build_seen_at && at - Date.parse(row.build_seen_at) < BUILD_REWRITE_MS) return
      row.build = build
      row.build_seen_at = new Date(at).toISOString()
      write(rows)
    },
    label(id, text) {
      const rows = read()
      const tok = tokenFor(rows, id)
      if (!tok) return false
      const clean = cleanLabel(text)
      if (clean) rows[tok]!.label = clean
      else delete rows[tok]!.label
      write(rows)
      return true
    },
    idOf(token) {
      const row = read()[token]
      return row && active(row) ? row.id ?? null : null
    },
  }
}

export interface DeviceCredentials {
  bootRegister(): void
  pair(): DeviceCredential | null
  reserveJoin(join: PendingJoin, label: string): DeviceCredential | null
  activateJoin(requestId: string, id: string, nowSeconds: number): DeviceCredential | null
  clearPendingJoin(requestId?: string): void
  revoke(id: string): boolean
  forgetAll(): void
  touch(id: string): void
  noteBuild(id: string, build: string): void
  label(id: string, text: string): boolean
  list(): DeviceRow[]
  tokens(): string[]
}

/** 文件与注册表同时改的唯一一处。 */
export function makeDeviceCredentials(deps: { store: DeviceStore; tokens: PanelTokens; routeAllow: ReadonlySet<string> }): DeviceCredentials {
  const { store, tokens, routeAllow } = deps
  const register = (token: string, id: string) =>
    tokens.register(token, { tier: 'admin', origin: 'device', sessionKey: deviceSessionKey(id), routeAllow })
  return {
    bootRegister() {
      store.clearPendingJoin()
      for (const token of store.tokens()) {
        const id = store.idOf(token)
        if (id) register(token, id)
      }
    },
    pair() {
      const got = store.pair()
      if (got) register(got.token, got.id)
      return got
    },
    reserveJoin: (join, label) => store.reserveJoin(join, label),
    activateJoin(requestId, id, nowSeconds) {
      const got = store.activateJoin(requestId, id, nowSeconds)
      if (got) register(got.token, got.id)
      return got
    },
    clearPendingJoin: requestId => store.clearPendingJoin(requestId),
    // 撤销以注册表为准(评审 2026-09-29):文件被截断 / 手改后与注册表对不上时,内存里的
    // 令牌在局域网上会一直活到重启。文件里有没有这一行都去注册表撤一遍。
    revoke(id) {
      const key = deviceSessionKey(id)
      const live = tokens.listSessions('device').some(s => s.sessionKey === key)
      const inFile = store.revoke(id) !== null
      tokens.invalidateSession(key)
      return live || inFile
    },
    forgetAll() {
      const keys = new Set(store.list().map(r => deviceSessionKey(r.id)))
      for (const s of tokens.listSessions('device')) keys.add(s.sessionKey)
      store.forgetAll()
      for (const key of keys) tokens.invalidateSession(key)
    },
    touch: (id) => store.touch(id),
    noteBuild: (id, build) => store.noteBuild(id, build),
    label: (id, text) => store.label(id, text),
    list: () => store.list(),
    tokens: () => store.tokens(),
  }
}
