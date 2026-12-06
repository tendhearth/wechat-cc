/**
 * End-to-end cluster test for Tendhearth CC Personal AI Infrastructure (Wave 1 + Wave 2):
 *  1. Primary Hub seals & uploads a Sovereign Continuity Bundle (live SQLite WAL + memory + cluster identity; never daemon.env).
 *  2. Primary Hub disconnects → Standby Hub receives primary_offline, waits 90s, restores the bundle at epoch=2,
 *     promotes App surface while holding WeChat until 20m or explicit owner confirmation.
 *  3. Stale Primary (epoch=1) attempts reconnect → Relay rejects with epoch_stale → tunnel-client stops reconnect loop
 *     and hub-ha fences the stale primary (disabling continuity publishing).
 *  4. Remote CC Hand connects SOLELY over the v2 E2E Relay Tunnel (zero BX, zero Tailscale, zero open TCP port),
 *     survives a mid-task disconnect via disk outbox + 120s reconnect grace, and fails over from a quota-exhausted
 *     CredentialSeat to a healthy backup seat.
 */
import { describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { verifyRelayLogin } from '@wechat-cc/protocol'
import { openSqlite } from '../../lib/runtime/sqlite'
import { exportSealedBundle, restoreSealedBundle } from '../../adapters/continuity/sealed-bundle'
import { createDirSyncTarget } from '../../adapters/continuity/sync-target'
import { createFileYiOutboxStore } from '../../adapters/yi-outbox/file-outbox'
import { loadOrCreateRelayIdentity } from '../../features/phone/relay-identity'
import { makeTunnelClient, type TunnelWS } from '../../features/phone/tunnel-client'
import { createHubFailoverCoordinator } from '../../app/hub-failover'
import { createYiHub } from '../../app/yi-hub'
import { createYiHand } from '../../app/yi-hand'
import { attachYiHandStream } from '../yi-stream-transport'
import { openYiRelayStream } from '../yi-relay-client'
import { mintRelayHandInvite, acceptRelayHandInvite } from '../../cli/hand-pairing'
import { loadAgentConfig, saveAgentConfig } from '../../lib/agent-config'
import { configuredYiHandRecords } from '../bootstrap/wire-yi'
import { makeDelegateToHand } from '../wiring/pipeline-deps'
import { createFsSkillsVault } from '../../adapters/skills-vault/fs-skills-vault'
import { hubHaFeature, type HubHaHooks } from '../hub-ha'
import { readHubHaState } from '../../lib/hub-ha-state'
import type { ModuleCtx } from '../modules/container'

type WsHandler = (ev: { data?: unknown }) => void

/** Minimal in-memory WebSocket endpoint implementing TunnelWS. */
function makeSocketPair(): { client: TunnelWS; server: { send(s: string): void; close(): void; onMessage(cb: (s: string) => void): void; onClose(cb: () => void): void } } {
  const clientListeners = new Map<string, Set<WsHandler>>()
  const serverMsg = new Set<(s: string) => void>()
  const serverClose = new Set<() => void>()
  let closed = false

  const emitClient = (type: string, ev: { data?: unknown } = {}) => {
    for (const h of clientListeners.get(type) ?? []) h(ev)
  }

  const client: TunnelWS = {
    readyState: 1,
    send(data: string) {
      if (closed) return
      queueMicrotask(() => { for (const cb of serverMsg) cb(data) })
    },
    close() {
      if (closed) return
      closed = true
      client.readyState = 3
      queueMicrotask(() => {
        emitClient('close')
        for (const cb of serverClose) cb()
      })
    },
    addEventListener(type, handler) {
      let set = clientListeners.get(type)
      if (!set) { set = new Set(); clientListeners.set(type, set) }
      set.add(handler)
      if (type === 'open' && !closed) queueMicrotask(() => handler({}))
    },
  }

  const server = {
    send(s: string) {
      if (closed) return
      queueMicrotask(() => emitClient('message', { data: s }))
    },
    close() { client.close() },
    onMessage(cb: (s: string) => void) { serverMsg.add(cb) },
    onClose(cb: () => void) { serverClose.add(cb) },
  }
  return { client, server }
}

/** In-memory Relay Room mirroring apps/relay/src/room.ts epoch fencing + blind stream forwarding. */
function createInMemoryEpochRelay(daemonId: string) {
  let maxEpoch = 0
  let primarySock: ReturnType<typeof makeSocketPair>['server'] | null = null
  const standbySocks = new Set<ReturnType<typeof makeSocketPair>['server']>()
  const streams = new Map<string, ReturnType<typeof makeSocketPair>['server']>()
  let streamSeq = 0

  function connectDaemon(): TunnelWS {
    const { client, server } = makeSocketPair()
    const challenge = `ch-${randomBytes(8).toString('hex')}`
    let authed = false
    let role: 'primary' | 'standby' = 'primary'

    queueMicrotask(() => server.send(JSON.stringify({ challenge, ts: Date.now() })))

    server.onMessage((raw) => {
      const m = JSON.parse(raw) as Record<string, unknown>
      if (m.ping !== undefined) { server.send('{"pong":1}'); return }
      if (!authed && typeof m.pub === 'string' && typeof m.sig === 'string') {
        const epoch = typeof m.epoch === 'number' ? m.epoch : undefined
        const hubRole = (m.hubRole === 'primary' || m.hubRole === 'standby') ? m.hubRole : undefined
        const ok = verifyRelayLogin(daemonId, challenge, m.pub, m.sig, epoch !== undefined ? { epoch, hubRole } : undefined)
        if (!ok) { server.send(JSON.stringify({ error: 'login_failed' })); server.close(); return }

        if (hubRole === 'standby') {
          authed = true
          role = 'standby'
          standbySocks.add(server)
          server.send(JSON.stringify({ login_ok: true }))
          server.send(JSON.stringify({ primary_status: { online: primarySock !== null, epoch: maxEpoch } }))
          return
        }

        if (epoch !== undefined && epoch < maxEpoch) {
          server.send(JSON.stringify({ error: 'epoch_stale', currentEpoch: maxEpoch }))
          server.close()
          return
        }

        authed = true
        role = 'primary'
        if (epoch !== undefined && epoch > maxEpoch) maxEpoch = epoch
        if (primarySock && primarySock !== server) {
          primarySock.send(JSON.stringify({ error: 'epoch_stale', currentEpoch: maxEpoch }))
          primarySock.close()
        }
        primarySock = server
        server.send(JSON.stringify({ login_ok: true }))
        for (const s of standbySocks) s.send(JSON.stringify({ primary_status: { online: true, epoch: maxEpoch } }))
        return
      }

      if (authed && role === 'primary' && typeof m.stream === 'string') {
        const peer = streams.get(m.stream)
        if (!peer) return
        if (m.close === true) { peer.close(); streams.delete(m.stream); return }
        if (m.frame !== undefined) peer.send(JSON.stringify(m.frame))
      }
    })

    server.onClose(() => {
      if (primarySock === server) {
        primarySock = null
        for (const s of standbySocks) s.send(JSON.stringify({ primary_offline: { epoch: maxEpoch, at: Date.now() } }))
      }
      standbySocks.delete(server)
    })

    return client
  }

  function connectPhoneOrHand(): TunnelWS {
    const { client, server } = makeSocketPair()
    const streamId = `s${++streamSeq}`
    streams.set(streamId, server)
    server.onMessage((raw) => {
      if (!primarySock) { server.send(JSON.stringify({ error: 'daemon_offline' })); server.close(); return }
      primarySock.send(JSON.stringify({ stream: streamId, frame: JSON.parse(raw) }))
    })
    server.onClose(() => {
      streams.delete(streamId)
      primarySock?.send(JSON.stringify({ stream: streamId, closed: true }))
    })
    return client
  }

  return {
    connectDaemon,
    connectPhoneOrHand,
    dropPrimary: () => primarySock?.close(),
    maxEpoch: () => maxEpoch,
  }
}

describe('Personal AI Infrastructure — full cluster E2E (continuity + epoch HA + zero-VPN yi v3)', () => {
  it('survives primary outage via sealed continuity restore, fences stale primary, and runs zero-VPN E2E hand with outbox & seat failover', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wcc-pai-cluster-'))
    const primaryDir = join(root, 'primary-hub')
    const standbyDir = join(root, 'standby-hub')
    const handDir = join(root, 'remote-hand')
    const syncDir = join(root, 'sync-bucket')
    for (const d of [primaryDir, standbyDir, handDir, syncDir]) mkdirSync(d, { recursive: true })

    const masterKey = randomBytes(32)
    const handToken = 'hand-secret-token-for-e2e-0123456789'

    try {
      // 1. Seed Primary Hub with live WAL SQLite DB, memory note, paired device, cluster identity, AND forbidden daemon.env
      const identity = loadOrCreateRelayIdentity(primaryDir)
      writeFileSync(join(primaryDir, 'settings-devices.json'), JSON.stringify({ devices: [{ id: 'dev1', token: 'tok-phone-1' }] }), 'utf8')
      writeFileSync(join(primaryDir, 'daemon.env'), 'ANTHROPIC_API_KEY=sk-ant-never-export-me\n', 'utf8')
      mkdirSync(join(primaryDir, 'memory', 'owner'), { recursive: true })
      writeFileSync(join(primaryDir, 'memory', 'owner', 'profile.md'), '# Owner\nPrefers concise Chinese.\n', 'utf8')
      const db = openSqlite(join(primaryDir, 'wechat-cc.db'))
      db.exec('PRAGMA journal_mode = WAL; CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT); INSERT INTO notes (body) VALUES (\'sovereign-memory-v1\');')
      db.close()

      // Export & upload AEAD-sealed Continuity Bundle at epoch=1 (including cluster identity)
      const syncTarget = createDirSyncTarget(syncDir)
      const bundleOut = join(root, 'epoch-1.wcc-bundle')
      await exportSealedBundle({
        stateDir: primaryDir,
        outPath: bundleOut,
        masterKey,
        clusterId: 'nategu-personal',
        sourceComputerId: identity.id,
        epoch: 1,
        includeClusterIdentity: true,
      })
      const ptr = await syncTarget.putBundle({
        clusterId: 'nategu-personal',
        epoch: 1,
        bundleBytes: readFileSync(bundleOut),
      })
      expect(ptr.epoch).toBe(1)

      // 2. Wire Primary Hub (epoch=1) & Standby Hub (watching) against in-memory Epoch Relay
      const relay = createInMemoryEpochRelay(identity.id)
      let clockMs = 1_700_000_000_000
      let primaryPublishing = true
      let standbyAppPromoted = false
      let standbyWechatPromoted = false
      let standbyYiHub: ReturnType<typeof createYiHub> | null = null
      let standbyTunnel: ReturnType<typeof makeTunnelClient> | null = null

      const primaryHa = createHubFailoverCoordinator({
        initialRole: 'primary',
        initialEpoch: 1,
        now: () => clockMs,
        stopPrimaryDuties: () => { primaryPublishing = false },
        restoreLatestSnapshot: async () => {},
        promoteAppSurface: async () => {},
        promoteWechatSurface: async () => {},
      })

      const standbyHa = createHubFailoverCoordinator({
        initialRole: 'standby',
        initialEpoch: 1,
        appTakeoverMs: 90_000,
        wechatTakeoverMs: 1_200_000,
        now: () => clockMs,
        stopPrimaryDuties: () => {},
        restoreLatestSnapshot: async () => {
          const latest = await syncTarget.getLatestBundle('nategu-personal')
          expect(latest).not.toBeNull()
          const dlPath = join(root, 'standby-pull.wcc-bundle')
          writeFileSync(dlPath, latest!.bundleBytes)
          const res = await restoreSealedBundle({
            stateDir: standbyDir,
            bundlePath: dlPath,
            masterKey,
            daemonRunning: () => false,
          })
          expect(res.ok).toBe(true)
        },
        promoteAppSurface: async () => {
          standbyAppPromoted = true
          // Reconnect standby tunnel as new Primary at epoch=2 with Yi v3 relay-only Hub!
          standbyYiHub = createYiHub({ reconnectGraceMs: 120_000, seatCooldownMs: 60_000, now: () => clockMs })
          const restoredIdentity = loadOrCreateRelayIdentity(standbyDir)
          expect(restoredIdentity.id).toBe(identity.id)
          standbyTunnel?.stop()
          standbyTunnel = makeTunnelClient({
            daemonId: restoredIdentity.id,
            relayUrl: 'wss://relay.local/v2/daemon',
            connect: () => relay.connectDaemon(),
            handleRequest: async () => new Response('ok'),
            knownDeviceTokens: () => ['tok-phone-1'],
            login: restoredIdentity,
            loginOpts: () => ({ epoch: standbyHa.state().epoch, hubRole: 'primary' }),
            knownHands: () => [{ handId: 'vps-overseas', token: handToken }],
            onYiHandStream: (handId, stream) => { attachYiHandStream(standbyYiHub!, handId, stream) },
            onControl: (m) => {
              if (m.error === 'epoch_stale') standbyHa.onEpochStale(typeof m.currentEpoch === 'number' ? m.currentEpoch : 0)
            },
          })
          standbyTunnel.start()
        },
        promoteWechatSurface: async () => {
          standbyWechatPromoted = true
        },
      })

      const primaryTunnel = makeTunnelClient({
        daemonId: identity.id,
        relayUrl: 'wss://relay.local/v2/daemon',
        connect: () => relay.connectDaemon(),
        handleRequest: async () => new Response('ok'),
        knownDeviceTokens: () => ['tok-phone-1'],
        login: identity,
        loginOpts: () => ({ epoch: primaryHa.state().epoch, hubRole: 'primary' }),
        reconnectMs: 50,
        onControl: (m) => {
          if (m.error === 'epoch_stale') primaryHa.onEpochStale(typeof m.currentEpoch === 'number' ? m.currentEpoch : 0)
        },
      })

      standbyTunnel = makeTunnelClient({
        daemonId: identity.id,
        relayUrl: 'wss://relay.local/v2/daemon',
        connect: () => relay.connectDaemon(),
        handleRequest: async () => new Response('ok'),
        knownDeviceTokens: () => [],
        login: identity,
        loginOpts: () => ({ epoch: 1, hubRole: 'standby' }),
        onControl: (m) => {
          const ps = m.primary_status as { online?: boolean; epoch?: number } | undefined
          if (ps && typeof ps.online === 'boolean' && typeof ps.epoch === 'number') {
            standbyHa.onPrimaryStatus(ps.online, ps.epoch)
          }
          const po = m.primary_offline as { epoch?: number } | undefined
          if (po && typeof po.epoch === 'number') {
            standbyHa.onPrimaryOffline(po.epoch, clockMs)
          }
        },
      })

      primaryTunnel.start()
      standbyTunnel.start()
      await new Promise((r) => setTimeout(r, 40))
      expect(relay.maxEpoch()).toBe(1)

      // 3. Simulate Primary Hub outage (e.g. home power loss)
      primaryTunnel.stop()
      await new Promise((r) => setTimeout(r, 40))

      // At +60s: still below 90s App threshold → hold
      clockMs += 60_000
      await standbyHa.evaluateTick()
      expect(standbyAppPromoted).toBe(false)
      expect(standbyWechatPromoted).toBe(false)

      // At +95s: Standby pulls & restores Sealed Continuity Bundle, promotes App at epoch=2, holds WeChat!
      clockMs += 35_000
      await standbyHa.evaluateTick()
      await new Promise((r) => setTimeout(r, 50))
      expect(standbyAppPromoted).toBe(true)
      expect(standbyWechatPromoted).toBe(false)
      expect(standbyHa.state().epoch).toBe(2)
      expect(relay.maxEpoch()).toBe(2)

      // Verify restored sovereign data on Standby AND verify daemon.env was NEVER exported!
      expect(readFileSync(join(standbyDir, 'memory', 'owner', 'profile.md'), 'utf8')).toContain('concise Chinese')
      expect(existsSync(join(standbyDir, 'daemon.env'))).toBe(false)
      const restoredDb = openSqlite(join(standbyDir, 'wechat-cc.db'), { readonly: true })
      const row = restoredDb.query('SELECT body FROM notes').get() as { body: string }
      restoredDb.close()
      expect(row.body).toBe('sovereign-memory-v1')

      // 4. Stale Primary wakes up at epoch=1 → Relay fences it with epoch_stale → primaryHa becomes fenced!
      primaryTunnel.start()
      await new Promise((r) => setTimeout(r, 50))
      expect(primaryHa.state().role).toBe('fenced')
      expect(primaryPublishing).toBe(false)
      expect(primaryTunnel.connected()).toBe(false)

      // Explicit owner confirmation promotes WeChat immediately on Standby
      await standbyHa.confirmWechatTakeover()
      expect(standbyWechatPromoted).toBe(true)

      // 5. Remote CC Hand connects SOLELY over E2E Relay v2 Tunnel (zero BX, zero Tailscale, zero open TCP port)
      const outbox = createFileYiOutboxStore(join(handDir, 'yi-outbox.json'))
      let execCount = 0
      let releaseSlowTask!: () => void
      const slowGate = new Promise<void>((r) => { releaseSlowTask = r })

      const hand = createYiHand({
        handId: 'vps-overseas',
        authToken: handToken,
        capabilities: ['linux', 'overseas-coding'],
        seats: [
          { seatId: 'seat-claude', provider: 'claude', egressTag: 'vps-us-1' },
          { seatId: 'seat-codex', provider: 'codex', egressTag: 'vps-us-1' },
        ],
        platform: 'linux',
        outboxStore: outbox,
        onExec: async (task) => {
          execCount++
          if (task.prompt === 'slow-build') {
            await slowGate
            return { ok: true, response: 'build-green-after-reconnect' }
          }
          if (task.peer === 'claude') {
            return { ok: false, reason: 'quota_exceeded' }
          }
          return { ok: true, response: `handled-by-${task.peer}` }
        },
      })

      const connectHandViaRelay = async () => {
        const s = await openYiRelayStream({
          relayUrl: 'wss://relay.local',
          hubDaemonId: identity.id,
          authToken: handToken,
          connect: () => relay.connectPhoneOrHand(),
          keepaliveMs: 0,
        })
        s.onMessage((raw) => {
          void hand.onMessage(raw).then((replies) => {
            for (const r of replies) {
              try { s.send(r) } catch { /* stream closed mid-task; outbox will replay on reconnect */ }
            }
          })
        })
        s.send(hand.helloFrame())
        return s
      }

      const stream1 = await connectHandViaRelay()
      await new Promise((r) => setTimeout(r, 50))
      expect(standbyYiHub!.isConnected('vps-overseas')).toBe(true)

      // Dispatch a task, drop the E2E relay stream mid-flight, finish on Hand, reconnect, verify Outbox replay!
      const slowPromise = standbyYiHub!.dispatchTask('vps-overseas', { peer: 'codex', prompt: 'slow-build' }, 10_000)
      await new Promise((r) => setTimeout(r, 30))
      stream1.close()
      await new Promise((r) => setTimeout(r, 30))
      releaseSlowTask()
      await new Promise((r) => setTimeout(r, 40))

      // Reconnect Hand over a brand-new E2E Relay stream within 120s grace
      const stream2 = await connectHandViaRelay()
      await expect(slowPromise).resolves.toEqual({ ok: true, response: 'build-green-after-reconnect' })
      expect(execCount).toBe(1) // idempotent: never ran twice!

      // Seat failover: preferredProvider='claude' returns quota_exceeded → Hub cools down seat-claude & fails over to seat-codex!
      const routed = await standbyYiHub!.dispatchByCapability({
        requiredCapabilities: ['overseas-coding'],
        preferredProvider: 'claude',
        prompt: 'fix-bug',
      }, 10_000)
      expect(routed).toMatchObject({ ok: true, response: 'handled-by-codex', handId: 'vps-overseas', seatId: 'seat-codex' })

      stream2.close()
      standbyYiHub!.dispose()
      standbyTunnel!.stop()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }, 20_000)

  it('Wave 3 turnkey loop: zero-VPN invite URI + Chinese/cap delegation, sovereign skills replication, and reboot-safe epoch fencing', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wcc-pai-w3-'))
    const primaryDir = join(root, 'primary-hub')
    const standbyDir = join(root, 'standby-hub')
    const handDir = join(root, 'remote-hand')
    const rawSkillDir = join(root, 'raw-skills', 'deploy-check')
    const harnessDir = join(root, 'standby-harness-skills')
    const unmanagedDir = join(harnessDir, 'owner-custom-skill')
    for (const d of [primaryDir, standbyDir, handDir, rawSkillDir, unmanagedDir]) mkdirSync(d, { recursive: true })

    const masterKey = randomBytes(32)

    try {
      // 1. Zero-VPN URI pairing: Primary mints wcc-hand://v1#... invite, Hand joins with capabilities + seats
      const invite = mintRelayHandInvite(primaryDir, {
        id: 'vps-us',
        name: '海外机',
        relayUrl: 'wss://relay.local',
      })
      expect(invite.uri.startsWith('wcc-hand://v1#')).toBe(true)

      const joined = acceptRelayHandInvite(handDir, {
        uri: invite.uri,
        capabilities: ['linux', 'overseas-coding'],
        seats: [
          { seatId: 'seat-claude', provider: 'claude', egressTag: 'us-vps' },
          { seatId: 'seat-codex', provider: 'codex', egressTag: 'us-vps' },
        ],
      })
      expect(joined.handId).toBe('vps-us')
      expect(joined.hubId).toBe(invite.hubId)

      const primaryCfg = loadAgentConfig(primaryDir)
      const handCfg = loadAgentConfig(handDir)
      expect(configuredYiHandRecords(primaryCfg)).toEqual([
        { id: 'vps-us', name: '海外机', token: handCfg.yi_brain!.authToken },
      ])

      // Wire Hub + Hand over in-memory relay using minted credentials and test makeDelegateToHand
      const relay = createInMemoryEpochRelay(invite.hubId)
      const hubIdentity = loadOrCreateRelayIdentity(primaryDir)
      const yiHub = createYiHub({ reconnectGraceMs: 120_000, seatCooldownMs: 60_000 })
      const hubTunnel = makeTunnelClient({
        daemonId: hubIdentity.id,
        relayUrl: 'wss://relay.local/v2/daemon',
        connect: () => relay.connectDaemon(),
        handleRequest: async () => new Response('ok'),
        knownDeviceTokens: () => [],
        login: hubIdentity,
        loginOpts: () => ({ epoch: 1, hubRole: 'primary' }),
        knownHands: () => configuredYiHandRecords(primaryCfg).map((h) => ({ handId: h.id, token: h.token })),
        onYiHandStream: (handId, stream) => { attachYiHandStream(yiHub, handId, stream) },
      })
      hubTunnel.start()
      await new Promise((r) => setTimeout(r, 40))

      const hand = createYiHand({
        handId: handCfg.yi_brain!.handId,
        authToken: handCfg.yi_brain!.authToken,
        capabilities: handCfg.yi_brain!.capabilities ?? [],
        seats: handCfg.yi_brain!.seats,
        platform: 'linux',
        onExec: async (task) => ({ ok: true, response: `ran:${task.prompt}:${task.peer ?? 'default'}` }),
      })
      const handStream = await openYiRelayStream({
        relayUrl: handCfg.yi_brain!.relay!.relayUrl,
        hubDaemonId: handCfg.yi_brain!.relay!.hubDaemonId,
        authToken: handCfg.yi_brain!.authToken,
        connect: () => relay.connectPhoneOrHand(),
        keepaliveMs: 0,
      })
      handStream.onMessage((raw) => {
        void hand.onMessage(raw).then((replies) => {
          for (const r of replies) { try { handStream.send(r) } catch { /* ignore */ } }
        })
      })
      handStream.send(hand.helloFrame())
      await new Promise((r) => setTimeout(r, 50))

      const delegate = makeDelegateToHand({
        listHands: () => [],
        yiHands: () => configuredYiHandRecords(primaryCfg),
        hub: yiHub,
        pushDelegate: async () => ({ ok: false, reason: 'unused' }),
        selfId: invite.hubId,
        timeoutMs: 5_000,
      })

      // Route by Chinese display name ("海外机") and by capability tag ("cap:overseas-coding")
      const byName = await delegate('海外机', 'check-env')
      expect(byName).toEqual({ ok: true, response: 'ran:check-env:default' })

      const byCap = await delegate('cap:overseas-coding', 'run-tests')
      expect(byCap).toMatchObject({ ok: true, response: 'ran:run-tests:claude' })

      handStream.close()
      yiHub.dispose()
      hubTunnel.stop()

      // 2. Sovereign Skills Vault: import with vendor lock-in stripping → replicate via Sealed Continuity Bundle → materialize safely
      writeFileSync(
        join(rawSkillDir, 'SKILL.md'),
        '---\nname: Deploy Check\ndescription: Pre-deploy verification\naccountUuid: banned-acct-123\n@synced: true\n---\n# Deploy Check\nRun smoke tests before deploy.\n',
        'utf8',
      )
      writeFileSync(join(unmanagedDir, 'SKILL.md'), '# Owner Custom\nDo not touch.\n', 'utf8')

      const primaryVault = createFsSkillsVault(primaryDir)
      const imported = primaryVault.importSkill({ sourceDir: rawSkillDir })
      expect(imported.slug).toBe('deploy-check')
      const sanitizedMd = readFileSync(join(primaryDir, 'skills', 'deploy-check', 'SKILL.md'), 'utf8')
      expect(sanitizedMd).not.toContain('accountUuid')
      expect(sanitizedMd).not.toContain('@synced')
      expect(sanitizedMd).toContain('Run smoke tests before deploy.')

      const bundlePath = join(root, 'skills-epoch-1.wcc-bundle')
      await exportSealedBundle({
        stateDir: primaryDir,
        outPath: bundlePath,
        masterKey,
        clusterId: 'w3-cluster',
        sourceComputerId: hubIdentity.id,
        epoch: 1,
        includeClusterIdentity: true,
      })
      const restoreRes = await restoreSealedBundle({
        stateDir: standbyDir,
        bundlePath,
        masterKey,
        daemonRunning: () => false,
      })
      expect(restoreRes.ok).toBe(true)

      const standbyVault = createFsSkillsVault(standbyDir)
      expect(standbyVault.listSkills().map((s) => s.slug)).toEqual(['deploy-check'])
      const [mat] = standbyVault.materializeToTargets([harnessDir])
      expect(mat!.synced).toEqual(['deploy-check'])
      expect(existsSync(join(harnessDir, 'deploy-check', 'SKILL.md'))).toBe(true)
      expect(existsSync(join(harnessDir, 'deploy-check', '.wcc-managed-skill.json'))).toBe(true)
      // Owner's unmanaged skill directory is preserved untouched
      expect(readFileSync(join(unmanagedDir, 'SKILL.md'), 'utf8')).toContain('Do not touch.')

      // 3. Reboot-safe Hub HA epoch persistence:
      //    - Standby promotes to epoch=2 → rebooting with standby config stays primary at epoch=2
      //    - Primary gets fenced at epoch=2 → rebooting with primary/epoch=1 config stays fenced (loginOpts.hubRole === 'standby')
      let clockMs = 1_800_000_000_000
      const noopHooks: HubHaHooks = {
        stopPrimaryDuties: () => {},
        restoreLatestSnapshot: async () => {},
        promoteAppSurface: async () => {},
        promoteWechatSurface: async () => {},
      }
      const bootHubHa = async (dir: string) => {
        let tickFn: (() => unknown) | null = null
        const ctx: ModuleCtx = {
          get: () => { throw new Error('unused') },
          maybe: () => null,
          lazy: () => () => { throw new Error('unused') },
          late: () => () => null,
          interval: (_name, _ms, fn) => { tickFn = fn; return () => {} },
          onStart: () => {},
          own: () => {},
          log: () => {},
        }
        const mod = hubHaFeature({ stateDir: dir, now: () => clockMs, hooks: noopHooks })
        const rt = await mod.init(ctx)
        return { rt, tick: async () => { if (tickFn) await tickFn() } }
      }

      saveAgentConfig(standbyDir, {
        ...loadAgentConfig(standbyDir),
        hub_ha: { role: 'standby', initialEpoch: 1, appTakeoverMs: 1_000, wechatTakeoverMs: 60_000 },
      })
      const standby1 = await bootHubHa(standbyDir)
      standby1.rt.onRelayControl({ primary_offline: { epoch: 1 } })
      clockMs += 2_000
      await standby1.tick()
      expect(standby1.rt.state().role).toBe('primary')
      expect(standby1.rt.state().epoch).toBe(2)

      const standbyStateRead = readHubHaState(standbyDir)
      expect(standbyStateRead).toMatchObject({ ok: true, state: { role: 'primary', ownedEpoch: 2 } })

      // Simulate Standby reboot (agent-config still says standby / initialEpoch: 1)
      const standby2 = await bootHubHa(standbyDir)
      expect(standby2.rt.state().role).toBe('primary')
      expect(standby2.rt.state().epoch).toBe(2)
      expect(standby2.rt.loginOpts()).toEqual({ epoch: 2, hubRole: 'primary' })

      // Simulate Primary getting fenced at epoch=2 and then rebooting
      saveAgentConfig(primaryDir, {
        ...loadAgentConfig(primaryDir),
        hub_ha: { role: 'primary', initialEpoch: 1 },
      })
      const primary1 = await bootHubHa(primaryDir)
      primary1.rt.onRelayControl({ error: 'epoch_stale', currentEpoch: 2 })
      await new Promise((r) => setTimeout(r, 10))
      expect(primary1.rt.state().role).toBe('fenced')

      const primary2 = await bootHubHa(primaryDir)
      expect(primary2.rt.state().role).toBe('fenced')
      expect(primary2.rt.loginOpts().hubRole).toBe('standby')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }, 20_000)
})
