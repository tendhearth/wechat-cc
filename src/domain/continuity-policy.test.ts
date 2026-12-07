import { describe, expect, it } from 'vitest'
import {
  CLUSTER_IDENTITY_FILES,
  NEVER_EXPORT_FILES,
  PORTABLE_ACCOUNT_FILES,
  canRestoreEpoch,
  isAllowedClusterIdentityEntry,
  isPortableAccountBotId,
  decideGradedFailover,
  isNeverExportFile,
  parseContinuityManifest,
  type ContinuityManifestV1,
} from './continuity-policy'

const valid: ContinuityManifestV1 = {
  version: 1,
  clusterId: 'cluster-a',
  sourceComputerId: 'mac-mini',
  epoch: 3,
  createdAt: '2026-12-05T03:00:00.000Z',
  includesClusterIdentity: true,
  archiveSha256: 'a'.repeat(64),
  archiveBytes: 1234,
  entries: ['wechat-cc.db', 'memory', 'agent-config.json'],
}

describe('constants', () => {
  it('identity and never-export sets are disjoint', () => {
    expect([...CLUSTER_IDENTITY_FILES]).toEqual(['relay-identity.json', 'settings-devices.json'])
    expect([...NEVER_EXPORT_FILES]).toEqual(['daemon.env', 'internal-api-info.json', 'daemon.lock'])
    for (const f of CLUSTER_IDENTITY_FILES) expect(isNeverExportFile(f)).toBe(false)
  })
})

describe('parseContinuityManifest', () => {
  it('accepts a valid manifest and returns a copy', () => {
    const r = parseContinuityManifest(valid)
    expect(r).toEqual({ ok: true, manifest: valid })
    if (r.ok) expect(r.manifest.entries).not.toBe(valid.entries)
  })

  it.each([
    ['not an object', null],
    ['array', []],
    ['wrong version', { ...valid, version: 2 }],
    ['empty clusterId', { ...valid, clusterId: ' ' }],
    ['missing sourceComputerId', { ...valid, sourceComputerId: undefined }],
    ['epoch 0', { ...valid, epoch: 0 }],
    ['fractional epoch', { ...valid, epoch: 1.5 }],
    ['unsafe epoch', { ...valid, epoch: Number.MAX_SAFE_INTEGER + 1 }],
    ['bad createdAt', { ...valid, createdAt: 'yesterday' }],
    ['non-boolean identity flag', { ...valid, includesClusterIdentity: 'yes' }],
    ['uppercase sha', { ...valid, archiveSha256: 'A'.repeat(64) }],
    ['short sha', { ...valid, archiveSha256: 'a'.repeat(63) }],
    ['negative bytes', { ...valid, archiveBytes: -1 }],
    ['non-string entry', { ...valid, entries: ['ok', 3] }],
    ['traversal entry', { ...valid, entries: ['../etc/passwd'] }],
    ['absolute entry', { ...valid, entries: ['/etc/passwd'] }],
    ['windows absolute entry', { ...valid, entries: ['C:\\x'] }],
    ['never-export entry', { ...valid, entries: ['daemon.env'] }],
    ['nested never-export entry', { ...valid, entries: ['sub/internal-api-info.json'] }],
  ])('rejects %s', (_label, raw) => {
    expect(parseContinuityManifest(raw).ok).toBe(false)
  })
})

describe('isNeverExportFile', () => {
  it.each([
    'daemon.env', 'internal-api-info.json', 'daemon.lock',
    './daemon.env', '././daemon.lock', '.\\internal-api-info.json',
    'nested/daemon.env', 'a\\b\\internal-api-info.json', 'DAEMON.ENV', 'dir/daemon.lock/',
  ])('blocks %s', p => expect(isNeverExportFile(p)).toBe(true))

  it.each([
    'relay-identity.json', 'settings-devices.json', 'agent-config.json', 'memory/chat1/profile.md',
    'daemon.env.example', 'my-daemon.env', 'internal-api-info.json.bak', 'daemon.envx/file',
  ])('allows %s', p => expect(isNeverExportFile(p)).toBe(false))
})

describe('canRestoreEpoch', () => {
  it('allows forward and equal epochs', () => {
    expect(canRestoreEpoch({ currentEpoch: 0, incomingEpoch: 1 })).toEqual({ ok: true })
    expect(canRestoreEpoch({ currentEpoch: 4, incomingEpoch: 5 })).toEqual({ ok: true })
    expect(canRestoreEpoch({ currentEpoch: 5, incomingEpoch: 5 })).toEqual({ ok: true })
  })
  it('rejects regression with both epochs reported', () => {
    expect(canRestoreEpoch({ currentEpoch: 5, incomingEpoch: 4 })).toEqual({ ok: false, reason: 'epoch_regression', currentEpoch: 5, incomingEpoch: 4 })
    expect(canRestoreEpoch({ currentEpoch: 5, incomingEpoch: 4, force: false }).ok).toBe(false)
  })
  it('force overrides regression', () => {
    expect(canRestoreEpoch({ currentEpoch: 5, incomingEpoch: 1, force: true })).toEqual({ ok: true })
  })
  it.each([
    [-1, 1], [1, -1], [1.5, 2], [1, 2.5], [Number.NaN, 1], [1, Number.POSITIVE_INFINITY],
  ])('rejects invalid epochs (%s → %s), even with force', (currentEpoch, incomingEpoch) => {
    const r = canRestoreEpoch({ currentEpoch, incomingEpoch, force: true })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.reason).toBe('invalid_epoch')
  })
})

describe('decideGradedFailover', () => {
  const S = 1000, M = 60 * S
  it('app: 89s hold, 90s takeover', () => {
    expect(decideGradedFailover({ primaryOfflineMs: 89 * S, surface: 'app' })).toBe('hold')
    expect(decideGradedFailover({ primaryOfflineMs: 90 * S - 1, surface: 'app' })).toBe('hold')
    expect(decideGradedFailover({ primaryOfflineMs: 90 * S, surface: 'app' })).toBe('takeover')
  })
  it('wechat: 19m59s hold, 20m takeover', () => {
    expect(decideGradedFailover({ primaryOfflineMs: 19 * M + 59 * S, surface: 'wechat' })).toBe('hold')
    expect(decideGradedFailover({ primaryOfflineMs: 20 * M, surface: 'wechat' })).toBe('takeover')
    // the app threshold must not leak into wechat
    expect(decideGradedFailover({ primaryOfflineMs: 90 * S, surface: 'wechat' })).toBe('hold')
  })
  it('manualConfirm takes over immediately on either surface', () => {
    expect(decideGradedFailover({ primaryOfflineMs: 0, surface: 'wechat', manualConfirm: true })).toBe('takeover')
    expect(decideGradedFailover({ primaryOfflineMs: 0, surface: 'app', manualConfirm: true })).toBe('takeover')
    expect(decideGradedFailover({ primaryOfflineMs: 0, surface: 'wechat', manualConfirm: false })).toBe('hold')
  })
  it('custom thresholds override defaults', () => {
    expect(decideGradedFailover({ primaryOfflineMs: 10 * S, surface: 'app', appTakeoverMs: 10 * S })).toBe('takeover')
    expect(decideGradedFailover({ primaryOfflineMs: 5 * M, surface: 'wechat', wechatTakeoverMs: 6 * M })).toBe('hold')
  })
  it('bad offline durations hold', () => {
    expect(decideGradedFailover({ primaryOfflineMs: Number.NaN, surface: 'app' })).toBe('hold')
    expect(decideGradedFailover({ primaryOfflineMs: -1, surface: 'app' })).toBe('hold')
    expect(decideGradedFailover({ primaryOfflineMs: Number.POSITIVE_INFINITY, surface: 'wechat' })).toBe('hold')
  })
})

describe('isAllowedClusterIdentityEntry', () => {
  it('exports the portable per-account file list', () => {
    expect([...PORTABLE_ACCOUNT_FILES]).toEqual(['account.json', 'token', 'sync_buf'])
  })

  it('allows exactly the cluster identity files at the root', () => {
    for (const f of CLUSTER_IDENTITY_FILES) expect(isAllowedClusterIdentityEntry(f), f).toBe(true)
    expect(isAllowedClusterIdentityEntry('agent-config.json')).toBe(false)
    expect(isAllowedClusterIdentityEntry('sub/relay-identity.json')).toBe(false)
    expect(isAllowedClusterIdentityEntry('./relay-identity.json')).toBe(false)
    expect(isAllowedClusterIdentityEntry('')).toBe(false)
  })

  it('allows accounts/<botId>/{account.json,token,sync_buf} for safe bot ids', () => {
    for (const botId of ['abc123', 'b0t@im.bot', 'x_y-z.1', 'a'.repeat(128)]) {
      for (const f of PORTABLE_ACCOUNT_FILES) expect(isAllowedClusterIdentityEntry(`accounts/${botId}/${f}`), `${botId}/${f}`).toBe(true)
    }
  })

  it('refuses anything else under accounts/', () => {
    for (const p of [
      'accounts/bot/context_tokens.json', 'accounts/bot/.multidevice', 'accounts/bot/token.bak', 'accounts/bot',
      'accounts/token', 'accounts/a/b/token', 'accounts//token', 'accounts/bot/', 'accounts/' + 'a'.repeat(129) + '/token',
      'accounts/bad id/token', 'accounts/bot\\x/token', 'accounts\\bot\\token', '/accounts/bot/token', 'x/accounts/bot/token',
    ]) expect(isAllowedClusterIdentityEntry(p), p).toBe(false)
  })

  it('refuses traversal, the "." segment and superseded account dirs', () => {
    for (const p of [
      'accounts/../token', 'accounts/..x/token', 'accounts/a..b/account.json', 'accounts/./token', 'accounts/../../daemon.env',
      'accounts/bot.superseded.2026-01-01T00-00-00Z/token', 'accounts/bot.superseded.x/account.json',
    ]) expect(isAllowedClusterIdentityEntry(p), p).toBe(false)
  })

  it('never allows a never-export file, even if it would otherwise match', () => {
    for (const f of NEVER_EXPORT_FILES) {
      expect(isAllowedClusterIdentityEntry(f)).toBe(false)
      expect(isAllowedClusterIdentityEntry(`accounts/bot/${f}`)).toBe(false)
    }
  })

  it('isPortableAccountBotId', () => {
    expect(isPortableAccountBotId('bot-1@im.bot')).toBe(true)
    for (const bad of ['', '.', '..', 'a..b', 'a/b', 'a b', 'x.superseded.y', 'a'.repeat(129)]) expect(isPortableAccountBotId(bad), bad).toBe(false)
  })
})
