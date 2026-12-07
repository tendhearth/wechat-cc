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
 *  5. Wave 5: `cluster setup-primary` on an R2 target from env credentials (secret never echoed), `sync-now` /
 *     `doctor --probe` / `pull-latest` across two hubs sharing one sync dir, live `task/progress` from a relay Hand into
 *     `YiHub.recentProgress()`, and the /set skills-vault sync op (lan-only) materializing into a sandboxed home.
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
import { attachYiHandStream, connectYiHandTransport } from '../yi-stream-transport'
import { openYiRelayStream } from '../yi-relay-client'
import { mintRelayHandInvite, acceptRelayHandInvite } from '../../cli/hand-pairing'
import { loadAgentConfig, saveAgentConfig } from '../../lib/agent-config'
import { configuredYiHandRecords } from '../bootstrap/wire-yi'
import { makeDelegateToHand } from '../wiring/pipeline-deps'
import { createFsSkillsVault, MANAGED_MARKER_FILE } from '../../adapters/skills-vault/fs-skills-vault'
import { hubHaFeature, type HubHaHooks } from '../hub-ha'
import { readHubHaState } from '../../lib/hub-ha-state'
import { createContinuityService, applyPendingContinuityRestore } from '../../features/continuity'
import { createSealedBundleAdapter } from '../../adapters/continuity/sealed-bundle'
import { writeMasterKeyFile } from '../../adapters/continuity/master-key'
import { makeSettingsPanel } from '../../features/phone'
import { buildConnections } from '../connections'
import { inspectMacosQuietState, applyMacosQuietDefaults, setDarwinBackgroundQos, QUIET_SUBPROCESS_ENV } from '../../lib/macos-quiet'
import type { ModuleCtx } from '../modules/container'
import { runClusterDoctor, runClusterPullLatest, runClusterSetupPrimary, runClusterSetupStandby, runClusterSyncNow, type ClusterCliIo } from '../../cli/commands/cluster'
import { makeDelegateProgressTap } from '../bootstrap/delegate'
import { collectTurn, type AgentEvent } from '../../ports/agent-provider'
import { makePaiSkillsProgress, paiSkillsVaultTargets } from '../wiring/pai-skills-progress'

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

  it('Wave 3.5 production hardening: pre-boot staged WAL restore + accounts/.multidevice + local config preservation + 20m WeChat reboot window + real error failover + chunked outbox', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wcc-pai-w35-'))
    const primaryDir = join(root, 'primary')
    const standbyDir = join(root, 'standby')
    const syncDir = join(root, 'sync')
    for (const d of [primaryDir, standbyDir, syncDir]) mkdirSync(d, { recursive: true })

    const masterKey = randomBytes(32)
    writeMasterKeyFile(join(primaryDir, 'continuity.key'), masterKey)
    writeMasterKeyFile(join(standbyDir, 'continuity.key'), masterKey)

    try {
      // 1. Seed Primary with live WAL DB, WeChat account (account.json + token + sync_buf), relay-invite (sets remote_tunnel: true!), and Primary-specific continuity_sync
      const invite = mintRelayHandInvite(primaryDir, { id: 'vps-cn', name: '国内机', relayUrl: 'wss://relay.local' })
      expect(loadAgentConfig(primaryDir).remote_tunnel).toBe(true)

      saveAgentConfig(primaryDir, {
        ...loadAgentConfig(primaryDir),
        hub_ha: { role: 'primary', initialEpoch: 1 },
        continuity_sync: {
          clusterId: 'w35-cluster',
          includeClusterIdentity: true,
          target: { kind: 'dir', dirPath: syncDir },
        },
      })
      mkdirSync(join(primaryDir, 'accounts', 'bot-1'), { recursive: true })
      writeFileSync(join(primaryDir, 'accounts', 'bot-1', 'account.json'), JSON.stringify({ id: 'bot-1', baseUrl: 'https://ilink.local' }), 'utf8')
      writeFileSync(join(primaryDir, 'accounts', 'bot-1', 'token'), 'ilink-tok-1', 'utf8')
      writeFileSync(join(primaryDir, 'accounts', 'bot-1', 'sync_buf'), 'cursor-42', 'utf8')

      const pDb = openSqlite(join(primaryDir, 'wechat-cc.db'))
      pDb.exec("PRAGMA journal_mode = WAL; CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT); INSERT INTO notes (body) VALUES ('primary-wal-live-row');")
      pDb.close()

      // Seed Standby with its OWN machine-local continuity_sync, hub_ha, custom unknown key, and a stale DB + stale -wal file
      writeFileSync(
        join(standbyDir, 'agent-config.json'),
        JSON.stringify({
          provider: 'claude',
          dangerouslySkipPermissions: true,
          autoStart: true,
          closeStopsDaemon: false,
          hub_ha: { role: 'standby', initialEpoch: 1, appTakeoverMs: 1_000, wechatTakeoverMs: 60_000 },
          continuity_sync: {
            clusterId: 'w35-cluster',
            includeClusterIdentity: true,
            target: { kind: 'dir', dirPath: syncDir },
          },
          custom_standby_flag: 'keep-me',
        }),
        'utf8',
      )
      // Verify saveAgentConfig preserves unknown custom key
      saveAgentConfig(standbyDir, loadAgentConfig(standbyDir))
      expect(JSON.parse(readFileSync(join(standbyDir, 'agent-config.json'), 'utf8')).custom_standby_flag).toBe('keep-me')

      const sDb = openSqlite(join(standbyDir, 'wechat-cc.db'))
      sDb.exec("PRAGMA journal_mode = WAL; CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT); INSERT INTO notes (body) VALUES ('stale-standby-row');")
      // Intentionally leave a dummy -wal file to verify eviction on pre-boot restore
      writeFileSync(join(standbyDir, 'wechat-cc.db-wal'), 'stale-wal-garbage', 'utf8')
      sDb.close()

      // Primary seals & pushes epoch 1
      const syncTarget = createDirSyncTarget(syncDir)
      const primaryCont = createContinuityService({
        stateDir: primaryDir,
        clusterId: 'w35-cluster',
        masterKey,
        syncTarget,
        bundle: createSealedBundleAdapter(),
        includeClusterIdentity: true,
        currentEpoch: () => 1,
      })
      const pushed1 = await primaryCont.syncOnce()
      expect(pushed1.epoch).toBe(1)

      // 2. Standby hits T+90s → stages snapshot, persists primary @ epoch 2 (appPromoted: true, wechatPromoted: false), triggers restart
      let clockMs = 1_900_000_000_000
      let restartReason: string | null = null
      let wechatReconciled = false

      const standbyCont1 = createContinuityService({
        stateDir: standbyDir,
        clusterId: 'w35-cluster',
        masterKey,
        syncTarget,
        bundle: createSealedBundleAdapter(),
        includeClusterIdentity: true,
        initiallyPublishing: false,
      })
      const bootHa = async (dir: string, hooks: HubHaHooks) => {
        let tickFn: (() => unknown) | null = null
        const ctx: ModuleCtx = {
          get: () => { throw new Error('unused') },
          maybe: () => null,
          lazy: () => () => { throw new Error('unused') },
          late: () => () => null,
          interval: (_n, _ms, fn) => { tickFn = fn; return () => {} },
          onStart: () => {},
          own: () => {},
          log: () => {},
        }
        const rt = await hubHaFeature({ stateDir: dir, now: () => clockMs, hooks }).init(ctx)
        return { rt, tick: async () => { if (tickFn) await tickFn() } }
      }

      const standbyHa1 = await bootHa(standbyDir, {
        stopPrimaryDuties: () => {},
        restoreLatestSnapshot: async (nextEpoch) => { await standbyCont1.stageLatestForPromotion(nextEpoch) },
        promoteAppSurface: async () => {
          if (standbyCont1.hasPendingRestore()) restartReason = 'hub-ha-promote'
        },
        promoteWechatSurface: async () => { wechatReconciled = true },
      })
      expect(standbyHa1.rt.shouldHoldWechatAtStartup()).toBe(true)

      standbyHa1.rt.onRelayControl({ primary_offline: { epoch: 1 } })
      clockMs += 2_000
      await standbyHa1.tick()
      expect(restartReason).toBe('hub-ha-promote')
      expect(standbyCont1.hasPendingRestore()).toBe(true)

      // 3. Simulated process respawn: openFoundation runs applyPendingContinuityRestore BEFORE opening SQLite!
      const applied = await applyPendingContinuityRestore(standbyDir)
      expect(applied).toBe(true)
      expect(existsSync(join(standbyDir, 'wechat-cc.db-wal'))).toBe(false)

      // Verify restored SQLite row, replicated WeChat account + .multidevice, replicated yi_hands, AND preserved Standby hub_ha!
      const restoredDb = openSqlite(join(standbyDir, 'wechat-cc.db'), { readonly: true })
      const rows = restoredDb.query('SELECT body FROM notes').all() as Array<{ body: string }>
      restoredDb.close()
      expect(rows.map(r => r.body)).toEqual(['primary-wal-live-row'])
      expect(readFileSync(join(standbyDir, 'accounts', 'bot-1', 'sync_buf'), 'utf8')).toBe('cursor-42')
      expect(existsSync(join(standbyDir, 'accounts', 'bot-1', '.multidevice'))).toBe(true)
      const standbyCfgAfter = loadAgentConfig(standbyDir)
      expect(standbyCfgAfter.hub_ha?.role).toBe('standby') // machine-local preserved!
      expect(standbyCfgAfter.yi_hands?.map(h => h.handId)).toEqual(['vps-cn']) // cluster-shared carried over!

      // Rebooted promoted Standby at T+5s: STILL holds WeChat, publishes Continuity at epoch=2, then promotes WeChat at T+65s!
      const standbyHa2 = await bootHa(standbyDir, {
        stopPrimaryDuties: () => {},
        restoreLatestSnapshot: async () => {},
        promoteAppSurface: async () => {},
        promoteWechatSurface: async () => { wechatReconciled = true },
      })
      expect(standbyHa2.rt.state()).toMatchObject({ role: 'primary', epoch: 2, appPromoted: true, wechatPromoted: false })
      expect(standbyHa2.rt.shouldHoldWechatAtStartup()).toBe(true)

      const standbyCont2 = createContinuityService({
        stateDir: standbyDir,
        clusterId: 'w35-cluster',
        masterKey,
        syncTarget,
        bundle: createSealedBundleAdapter(),
        includeClusterIdentity: true,
      })
      standbyCont2.setEpochSource(() => Math.max(1, standbyHa2.rt.state().epoch))
      const pushed2 = await standbyCont2.syncOnce()
      expect(pushed2.epoch).toBe(2)

      clockMs += 65_000
      await standbyHa2.tick()
      expect(wechatReconciled).toBe(true)
      expect(standbyHa2.rt.state().wechatPromoted).toBe(true)
      expect(standbyHa2.rt.shouldHoldWechatAtStartup()).toBe(false)

      // 4. Real-shaped provider error failover ("rate_limited: HTTP 429") → openai seat + chunked outbox under byte cap
      const hub = createYiHub({ reconnectGraceMs: 60_000, seatCooldownMs: 60_000 })
      const handFrames: string[] = []
      const hand = createYiHand({
        handId: 'vps-cn',
        authToken: invite.hubId,
        capabilities: ['domestic'],
        seats: [
          { seatId: 'seat-claude', provider: 'claude', egressTag: 'cn' },
          { seatId: 'seat-openai', provider: 'openai', egressTag: 'cn' },
        ],
        maxOutboxBatchBytes: 1_024,
        onExec: async (task) => {
          if (task.provider === 'claude') return { ok: false, reason: 'rate_limited: HTTP 429 Too Many Requests' }
          return { ok: true, response: `ok:${task.provider}:${task.prompt}` }
        },
      })
      const sendToHand = (raw: string) => {
        void hand.onMessage(raw).then((replies) => {
          for (const r of replies) { handFrames.push(r); hub.onMessage('vps-cn', r) }
        })
      }
      hub.attach('vps-cn', sendToHand)
      hub.reconcileHand('vps-cn', {
        capabilities: ['domestic'],
        seats: [
          { seatId: 'seat-claude', provider: 'claude', egressTag: 'cn' },
          { seatId: 'seat-openai', provider: 'openai', egressTag: 'cn' },
        ],
      })
      const routed = await hub.dispatchByCapability({ requiredCapabilities: ['domestic'], preferredProvider: 'claude', prompt: 'hello' }, 5_000)
      expect(routed).toMatchObject({ ok: true, response: 'ok:openai:hello', handId: 'vps-cn', seatId: 'seat-openai' })

      // Verify chunked outbox drains cleanly under 1024-byte frame budget
      const bigBody = 'x'.repeat(280)
      for (let i = 1; i <= 5; i++) {
        await hand.onMessage(JSON.stringify({ jsonrpc: '2.0', id: 100 + i, method: 'task/dispatch', params: { taskId: `chunk-${i}`, prompt: bigBody } }))
      }
      const hello = hand.helloFrame()
      expect(Buffer.byteLength(hello, 'utf8')).toBeLessThanOrEqual(1_024)
      // Simulate Hub acking each batch until outbox is drained
      const ackLoopFrames: string[] = [hello]
      let current = JSON.parse(hello) as { params?: { completedOutbox?: Array<{ taskId: string }> } }
      const drainedIds: string[] = []
      let guard = 0
      while ((current.params?.completedOutbox?.length ?? 0) > 0 && guard++ < 10) {
        const batchIds = current.params!.completedOutbox!.map(x => x.taskId)
        drainedIds.push(...batchIds)
        const replies = await hand.onMessage(JSON.stringify({ jsonrpc: '2.0', method: 'task/ack', params: { taskIds: batchIds } }))
        if (replies.length === 0) break
        expect(Buffer.byteLength(replies[0]!, 'utf8')).toBeLessThanOrEqual(1_024)
        ackLoopFrames.push(replies[0]!)
        current = JSON.parse(replies[0]!) as { params?: { completedOutbox?: Array<{ taskId: string }> } }
      }
      expect(drainedIds.filter(id => id.startsWith('chunk-')).length).toBe(5)
      expect(ackLoopFrames.length).toBeGreaterThanOrEqual(2)
      hub.dispose()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }, 20_000)

  it('Wave 4A: /set PAI state & LAN/tunnel ops + connections extraComputers + macOS quiet hand', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wcc-pai-w4a-'))
    const stateDir = join(root, 'hub')
    mkdirSync(stateDir, { recursive: true })

    try {
      let wechatConfirmed = false
      const panel = makeSettingsPanel({
        stateDir,
        ownerChatId: () => 'owner-1',
        chatPrefs: { get: () => ({}), set: () => ({}) },
        getUserName: () => 'Owner',
        setUserName: async () => {},
        log: () => {},
        pai: {
          readState: () => ({
            hubHa: {
              configured: true,
              role: 'primary',
              epoch: 2,
              primaryOnline: false,
              appPromoted: true,
              wechatPromoted: wechatConfirmed,
              canConfirmWechatTakeover: !wechatConfirmed,
            },
            continuity: {
              configured: true,
              clusterId: 'w4a-cluster',
              targetSummary: 'S3 https://r2.example/cc-continuity',
              publishingEnabled: true,
              lastSync: { at: '2026-12-06T12:00:00.000Z', ok: true, epoch: 2 },
            },
            hands: [
              { id: 'la209', name: '海外机', online: true, capabilities: ['linux', 'overseas-coding'], seats: [{ seatId: 's1', provider: 'claude', egressTag: 'us-la' }] },
            ],
          }),
          confirmWechatTakeover: async () => { wechatConfirmed = true; return { ok: true, steps: ['wechat'] } },
          mintHandInvite: async (o) => {
            const inv = mintRelayHandInvite(stateDir, o)
            return { ok: true, uri: inv.uri, handId: inv.handId }
          },
          revokeHand: async () => ({ ok: true }),
        },
      })

      const token = panel.issueToken()
      const stateRes = await panel.handleRequest(new Request(`http://127.0.0.1/set/api/state?t=${encodeURIComponent(token)}`))
      expect(stateRes.status).toBe(200)
      const stateJson = await stateRes.json() as { pai?: { hubHa?: { canConfirmWechatTakeover?: boolean }; continuity?: { targetSummary?: string }; hands?: Array<{ id: string }> } }
      expect(stateJson.pai?.hubHa?.canConfirmWechatTakeover).toBe(true)
      expect(stateJson.pai?.continuity?.targetSummary).toBe('S3 https://r2.example/cc-continuity')
      expect(stateJson.pai?.hands?.map(h => h.id)).toEqual(['la209'])

      // Over tunnel: confirm_wechat_takeover succeeds, mint_hand_invite is rejected with lan_only
      const takeoverRes = await panel.handleRequest(new Request(`http://127.0.0.1/set/api/apply?t=${encodeURIComponent(token)}&_via=tunnel`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ op: 'confirm_wechat_takeover' }),
      }))
      expect(await takeoverRes.json()).toMatchObject({ ok: true, steps: ['wechat'] })
      expect(wechatConfirmed).toBe(true)

      const tunnelMintRes = await panel.handleRequest(new Request(`http://127.0.0.1/set/api/apply?t=${encodeURIComponent(token)}&_via=tunnel`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ op: 'mint_hand_invite', id: 'mac-mini', name: '家里编译机' }),
      }))
      expect(await tunnelMintRes.json()).toEqual({ ok: false, error: 'lan_only' })

      // On LAN: mint_hand_invite succeeds and returns a wcc-hand://v1# URI
      const lanMintRes = await panel.handleRequest(new Request(`http://127.0.0.1/set/api/apply?t=${encodeURIComponent(token)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ op: 'mint_hand_invite', id: 'mac-mini', name: '家里编译机' }),
      }))
      const lanMintJson = await lanMintRes.json() as { ok: boolean; uri?: string; handId?: string }
      expect(lanMintJson.ok).toBe(true)
      expect(lanMintJson.handId).toBe('mac-mini')
      expect(lanMintJson.uri?.startsWith('wcc-hand://v1#')).toBe(true)

      // buildConnections includes extraComputers (paired relay hands)
      const conn = buildConnections({
        plugins: () => null,
        wechatSyncedAt: () => null,
        knowledge: () => ({ enabled: false, built: false, latestAt: null, syncedAt: null }),
        computer: () => ({ label: '主脑', since: 1_000, version: '1.0.0' }),
        extraComputers: () => [{ id: 'hand:mac-mini', label: '家里编译机', online: true, since: null, version: null }],
      })
      expect(conn.computers).toEqual([
        { id: 'home', online: true, label: '主脑', since: 1_000, version: '1.0.0' },
        { id: 'hand:mac-mini', online: true, label: '家里编译机', since: null, version: null },
      ])

      // macOS quiet mode primitives (injected runner, zero host side effects)
      let dialogType = ''
      const calls: string[][] = []
      const fakeDeps = {
        platform: 'darwin' as NodeJS.Platform,
        run: (cmd: string[]) => {
          calls.push(cmd)
          if (cmd[0] === 'defaults' && cmd[1] === 'read') {
            return dialogType ? { exitCode: 0, stdout: `${dialogType}\n`, stderr: '' } : { exitCode: 1, stdout: '', stderr: 'not found' }
          }
          if (cmd[0] === 'defaults' && cmd[1] === 'write') {
            dialogType = cmd[4] ?? ''
            return { exitCode: 0, stdout: '', stderr: '' }
          }
          return { exitCode: 0, stdout: '', stderr: '' }
        },
      }
      expect(inspectMacosQuietState(fakeDeps).crashDialogSuppressed).toBe(false)
      const applied = applyMacosQuietDefaults(fakeDeps)
      expect(applied.ok).toBe(true)
      expect(applied.state.crashDialogSuppressed).toBe(true)
      expect(setDarwinBackgroundQos(12345, true, fakeDeps).ok).toBe(true)
      expect(calls).toContainEqual(['/usr/sbin/taskpolicy', '-b', '-p', '12345'])
      expect(QUIET_SUBPROCESS_ENV.CI).toBe('1')
      expect(QUIET_SUBPROCESS_ENV.GIT_TERMINAL_PROMPT).toBe('0')

      await panel.stop()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }, 20_000)
  it('Wave 5: R2 setup-primary (secret redacted) + doctor --probe + sync-now/pull-latest, live hand task/progress into YiHub, and lan-only /set skills vault sync', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wcc-pai-w5-'))
    const hubA = join(root, 'hub-a')
    const hubB = join(root, 'hub-b')
    const handDir = join(root, 'remote-hand')
    // Stands in for the R2 bucket: hub A's S3 target is redirected here; hub B points at it as a plain dir target.
    const bucketDir = join(root, 'r2-bucket')
    const rawSkill = join(root, 'raw-skills', 'release-notes')
    const homeB = join(root, 'home-b')
    for (const d of [hubA, hubB, handDir, bucketDir, rawSkill, homeB]) mkdirSync(d, { recursive: true })

    const R2_SECRET = `r2-secret-${randomBytes(12).toString('hex')}`
    const r2Env = { CONTINUITY_S3_ACCESS_KEY_ID: 'r2-access-key-id', CONTINUITY_S3_SECRET_ACCESS_KEY: R2_SECRET } as NodeJS.ProcessEnv
    const capture = () => {
      const lines: string[] = []
      const io: ClusterCliIo = { log: l => lines.push(l), error: l => lines.push(l) }
      return { io, lines, json: () => JSON.parse(lines.at(-1)!) as Record<string, unknown> }
    }
    const notRunning = () => false
    const toBucket = () => createDirSyncTarget(bucketDir)

    try {
      // ── 1. Hub A: setup-primary on Cloudflare R2 with creds from env only ──────────────────────────────
      const setupA = capture()
      expect(await runClusterSetupPrimary({
        stateDir: hubA, json: true, daemonRunning: notRunning, env: r2Env, platform: 'linux',
        cluster: 'w5-cluster', relay: 'wss://relay.example',
        s3Endpoint: 'https://acct123.r2.cloudflarestorage.com', s3Bucket: 'cc-continuity', s3Prefix: 'hubs',
      }, setupA.io)).toBe(0)
      expect(setupA.lines.join('\n')).not.toContain(R2_SECRET)
      expect(setupA.json()).toMatchObject({
        ok: true, role: 'primary', clusterId: 'w5-cluster', epoch: 1,
        continuitySync: { target: { kind: 's3', endpoint: 'https://acct123.r2.cloudflarestorage.com', bucket: 'cc-continuity', region: 'auto', prefix: 'hubs', secretAccessKey: '***' } },
      })
      const cfgA = loadAgentConfig(hubA)
      expect(cfgA.hub_ha).toMatchObject({ role: 'primary', initialEpoch: 1 })
      expect(cfgA.continuity_sync?.target).toMatchObject({ kind: 's3', accessKeyId: 'r2-access-key-id', secretAccessKey: R2_SECRET })
      expect(existsSync(join(hubA, 'continuity.key'))).toBe(true)

      // Owner's sovereign skill + a memory note on hub A — both travel in the sealed bundle.
      writeFileSync(join(rawSkill, 'SKILL.md'), '---\nname: Release Notes\ndescription: Draft release notes\n---\n# Release Notes\n', 'utf8')
      writeFileSync(join(rawSkill, 'template.md'), '## Changes\n', 'utf8')
      createFsSkillsVault(hubA).importSkill({ sourceDir: rawSkill })
      mkdirSync(join(hubA, 'memory'), { recursive: true })
      writeFileSync(join(hubA, 'memory', 'owner.md'), 'prefers concise release notes\n', 'utf8')

      // doctor --probe before any push: config / key / relay / skills fine, bucket reachable but empty (warn, still passes).
      const doctorA = capture()
      expect(await runClusterDoctor({ stateDir: hubA, json: true, probe: true, env: {}, platform: 'linux', makeSyncTarget: toBucket }, doctorA.io)).toBe(0)
      const checksA = (doctorA.json() as { checks: Array<{ name: string; level: string; detail: string }> }).checks
      expect(Object.fromEntries(checksA.map(c => [c.name, c.level]))).toMatchObject({
        'agent-config': 'ok', 'continuity-sync': 'ok', 'continuity-key': 'ok', relay: 'ok', skills: 'ok', 'sync-target': 'warn',
      })
      expect(checksA.find(c => c.name === 'skills')?.detail).toContain('1')
      expect(doctorA.lines.join('\n')).not.toContain(R2_SECRET)

      // sync-now: seal + push to the (mock) R2 bucket.
      const syncA = capture()
      expect(await runClusterSyncNow({ stateDir: hubA, json: true, makeSyncTarget: toBucket }, syncA.io)).toBe(0)
      const pushed = syncA.json() as { ok: boolean; target: { secretAccessKey: string }; pointer: { epoch: number; sha256: string } }
      expect(pushed.ok).toBe(true)
      expect(pushed.pointer.epoch).toBe(1)
      expect(pushed.target.secretAccessKey).toBe('***')
      expect(syncA.lines.join('\n')).not.toContain(R2_SECRET)

      // ── 2. Hub B: standby on the same bucket as a plain dir target; doctor --probe hits the real dir target ──
      const setupB = capture()
      expect(await runClusterSetupStandby({
        stateDir: hubB, json: true, daemonRunning: notRunning, platform: 'linux',
        cluster: 'w5-cluster', relay: 'wss://relay.example', syncDir: bucketDir, keyFile: join(hubA, 'continuity.key'),
      }, setupB.io)).toBe(0)
      expect(setupB.json()).toMatchObject({ ok: true, role: 'standby', key: { status: 'imported' } })

      const doctorB = capture()
      expect(await runClusterDoctor({ stateDir: hubB, json: true, probe: true, env: {}, platform: 'linux' }, doctorB.io)).toBe(0)
      const probeB = (doctorB.json() as { checks: Array<{ name: string; level: string; detail: string }> }).checks.find(c => c.name === 'sync-target')
      expect(probeB?.level).toBe('ok')
      expect(probeB?.detail).toContain('epoch 1')
      expect(probeB?.detail).toContain(pushed.pointer.sha256.slice(0, 12))

      // A standby never pushes (it would overwrite the cluster's latest with stale state).
      const syncB = capture()
      expect(await runClusterSyncNow({ stateDir: hubB, json: true }, syncB.io)).toBe(1)
      expect(syncB.json()).toMatchObject({ ok: false, error: 'not_primary' })

      // pull-latest: refused while the daemon runs, then restores memory + skills vault, keeping B's own hub_ha.
      const busyB = capture()
      expect(await runClusterPullLatest({ stateDir: hubB, json: true, daemonRunning: () => true }, busyB.io)).toBe(1)
      expect(busyB.json()).toMatchObject({ ok: false, error: 'daemon_running' })
      const pullB = capture()
      expect(await runClusterPullLatest({ stateDir: hubB, json: true, daemonRunning: notRunning }, pullB.io)).toBe(0)
      expect(pullB.json()).toMatchObject({ ok: true, clusterId: 'w5-cluster', epoch: 1 })
      expect(readFileSync(join(hubB, 'memory', 'owner.md'), 'utf8')).toBe('prefers concise release notes\n')
      expect(createFsSkillsVault(hubB).listSkills().map(x => x.slug)).toEqual(['release-notes'])
      expect(loadAgentConfig(hubB).hub_ha?.role).toBe('standby')
      expect(loadAgentConfig(hubB).continuity_sync?.target).toEqual({ kind: 'dir', dirPath: bucketDir })

      // ── 3. Live task/progress: relay Hand → hub B's YiHub ring buffer ─────────────────────────────────
      const invite = mintRelayHandInvite(hubB, { id: 'la-builder', name: '洛杉矶编译机', relayUrl: 'wss://relay.local' })
      const joined = acceptRelayHandInvite(handDir, { uri: invite.uri, capabilities: ['linux'], seats: [{ seatId: 'seat-claude', provider: 'claude' }] })
      const handCfg = loadAgentConfig(handDir).yi_brain!
      const relay = createInMemoryEpochRelay(invite.hubId)
      const hubIdentity = loadOrCreateRelayIdentity(hubB)
      const yiHub = createYiHub({ reconnectGraceMs: 60_000, seatCooldownMs: 60_000 })
      const live: string[] = []
      const unsubscribe = yiHub.onProgress((handId, ev) => live.push(`${handId}:${ev.seq}:${ev.summary}`))
      const hubTunnel = makeTunnelClient({
        daemonId: hubIdentity.id,
        relayUrl: 'wss://relay.local/v2/daemon',
        connect: () => relay.connectDaemon(),
        handleRequest: async () => new Response('ok'),
        knownDeviceTokens: () => [],
        login: hubIdentity,
        loginOpts: () => ({ epoch: 1, hubRole: 'primary' }),
        knownHands: () => configuredYiHandRecords(loadAgentConfig(hubB)).map(h => ({ handId: h.id, token: h.token })),
        onYiHandStream: (handId, stream) => { attachYiHandStream(yiHub, handId, stream) },
      })
      hubTunnel.start()
      await new Promise(r => setTimeout(r, 40))

      // The Hand's onExec mirrors wire-yi: a delegated turn's AgentEvents → makeDelegateProgressTap → emitProgress.
      const turn: AgentEvent[] = [
        { kind: 'init', sessionId: 's1' },
        { kind: 'tool_call', tool: 'Bash', activity: { id: 'a1', type: 'command', status: 'running', label: 'npm test -- --secret-flag' } },
        { kind: 'tool_call', tool: 'Edit', activity: { id: 'a2', type: 'edit', status: 'completed', label: '/home/owner/private/CHANGELOG.md' } },
        { kind: 'text', text: 'Drafted the release notes.' },
        { kind: 'result', sessionId: 's1', numTurns: 1, durationMs: 5 },
      ]
      async function* stream(): AsyncIterable<AgentEvent> { for (const ev of turn) yield ev }
      const hand = createYiHand({
        handId: joined.handId,
        authToken: handCfg.authToken,
        capabilities: handCfg.capabilities ?? [],
        seats: handCfg.seats,
        platform: 'linux',
        onExec: async (task, execCtx) => {
          const tap = makeDelegateProgressTap(ev => execCtx?.emitProgress({ kind: ev.kind, summary: ev.summary }), { minIntervalMs: 0 })
          const summary = await collectTurn(stream(), { onEvent: tap })
          return { ok: true, response: `${task.prompt}: ${summary.assistantText.join(' ')}` }
        },
      })
      const conn = await connectYiHandTransport({
        hand,
        openRelay: () => openYiRelayStream({
          relayUrl: handCfg.relay!.relayUrl, hubDaemonId: handCfg.relay!.hubDaemonId, authToken: handCfg.authToken,
          connect: () => relay.connectPhoneOrHand(), keepaliveMs: 0,
        }),
      })
      expect(conn.via).toBe('relay')
      await new Promise(r => setTimeout(r, 50))
      expect(yiHub.isConnected('la-builder')).toBe(true)

      const res = await yiHub.dispatchTask('la-builder', { prompt: 'write release notes' }, 5_000)
      expect(res).toEqual({ ok: true, response: 'write release notes: Drafted the release notes.' })
      await new Promise(r => setTimeout(r, 20))
      expect(live).toEqual([
        'la-builder:1:tool: Bash',
        'la-builder:2:edit: Edit',
        'la-builder:3:Drafted the release notes.',
      ])
      const recent = yiHub.recentProgress()
      expect(recent.map(e => [e.seq, e.kind, e.summary])).toEqual([
        [3, 'step', 'Drafted the release notes.'],
        [2, 'artifact', 'edit: Edit'],
        [1, 'step', 'tool: Bash'],
      ])
      expect(new Set(recent.map(e => e.taskId)).size).toBe(1)
      // Only tool NAMES leave the Hand — never the command line or file path from the activity label.
      expect(JSON.stringify(recent)).not.toContain('secret-flag')
      expect(JSON.stringify(recent)).not.toContain('/home/owner')
      expect(yiHub.recentProgress('someone-else')).toEqual([])

      // ── 4. /set on hub B: state shows the restored skills + live progress; vault sync is lan-only ────
      const ownClaudeSkill = join(homeB, '.claude', 'skills', 'release-notes')
      mkdirSync(ownClaudeSkill, { recursive: true })
      writeFileSync(join(ownClaudeSkill, 'SKILL.md'), '# mine — hands off\n', 'utf8')
      const paiSkills = makePaiSkillsProgress({ stateDir: hubB, home: () => homeB, yiHub })
      const panel = makeSettingsPanel({
        stateDir: hubB,
        ownerChatId: () => 'owner-1',
        chatPrefs: { get: () => ({}), set: () => ({}) },
        getUserName: () => 'Owner',
        setUserName: async () => {},
        log: () => {},
        pai: {
          readState: () => ({
            hubHa: null,
            continuity: null,
            hands: [],
            ...(paiSkills.skills() ? { skills: paiSkills.skills() } : {}),
            ...(paiSkills.recentProgress() ? { recentProgress: paiSkills.recentProgress() } : {}),
          }),
          syncSkillsVault: () => paiSkills.syncSkillsVault(),
        },
      })
      const token = panel.issueToken()
      const st = await (await panel.handleRequest(new Request(`http://127.0.0.1/set/api/state?t=${encodeURIComponent(token)}`))).json() as {
        pai?: { skills?: unknown[]; recentProgress?: Array<{ handId: string; kind: string; summary: string }> }
      }
      expect(st.pai?.skills).toEqual([{ slug: 'release-notes', name: 'Release Notes', filesCount: 2 }])
      expect(st.pai?.recentProgress?.map(p => `${p.handId}/${p.kind}/${p.summary}`)).toEqual([
        'la-builder/step/Drafted the release notes.',
        'la-builder/artifact/edit: Edit',
        'la-builder/step/tool: Bash',
      ])

      const apply = (via: string) => panel.handleRequest(new Request(`http://127.0.0.1/set/api/apply?t=${encodeURIComponent(token)}${via}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ op: 'sync_skills_vault' }),
      }))
      const [agentsSkills, claudeSkills] = paiSkillsVaultTargets(homeB)
      expect(await (await apply('&_via=tunnel')).json()).toEqual({ ok: false, error: 'lan_only' })
      expect(existsSync(agentsSkills!)).toBe(false)

      expect(await (await apply('')).json()).toEqual({ ok: true, synced: ['release-notes'], skippedUnmanaged: ['release-notes'] })
      expect(existsSync(join(agentsSkills!, 'release-notes', MANAGED_MARKER_FILE))).toBe(true)
      expect(readFileSync(join(agentsSkills!, 'release-notes', 'template.md'), 'utf8')).toBe('## Changes\n')
      // The owner's own same-name skill under ~/.claude/skills is never overwritten.
      expect(readFileSync(join(claudeSkills!, 'release-notes', 'SKILL.md'), 'utf8')).toBe('# mine — hands off\n')
      expect(existsSync(join(claudeSkills!, 'release-notes', MANAGED_MARKER_FILE))).toBe(false)

      await panel.stop()
      unsubscribe()
      conn.close()
      yiHub.dispose()
      hubTunnel.stop()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }, 20_000)
})
