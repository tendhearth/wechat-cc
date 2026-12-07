import { loadAutoshipConfig, patchAutoshipConfig } from './autoship-config'
import { describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { PROVIDER_IDS } from './provider-ids'
import { EXECUTOR_FACTS } from './executor-facts'
import { loadAgentConfig, saveAgentConfig, parseAgentConfig, A2AAgentRecord, makeMtimeCachedConfigReader, activeModel, withActiveModel, modelForProvider, withModelForProvider, resolveForwardBudget, KNOWN_AGENT_CONFIG_KEYS, MACHINE_LOCAL_AGENT_CONFIG_KEYS, mergeRestoredAgentConfig, type AgentConfig } from './agent-config'

describe('agent-config', () => {
  it('defaults to claude with unattended=true when no config exists', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-config-'))
    try {
      expect(loadAgentConfig(dir)).toEqual({ provider: 'claude', dangerouslySkipPermissions: true, autoStart: true, closeStopsDaemon: false })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('loads the optional opinion gates and discards an invalid group', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-config-opinion-'))
    try {
      const path = join(dir, 'agent-config.json')
      const gates = { min_interval_ms: 0, daily_limit: 2, backoff_base_ms: 100, backoff_max_ms: 1_000 }
      writeFileSync(path, JSON.stringify({ ask_opinion: gates }))
      expect(loadAgentConfig(dir).ask_opinion).toEqual(gates)
      expect(parseAgentConfig({ ask_opinion: gates }).ask_opinion).toEqual(gates)
      writeFileSync(path, JSON.stringify({ ask_opinion: { daily_limit: -1 } }))
      expect(loadAgentConfig(dir).ask_opinion).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('keeps only well-formed acp_agents entries on load, so a hand-edit typo cannot crash boot (2026-10-10)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-config-acp-'))
    try {
      const good = { id: 'gem', name: 'Gemini', command: '/usr/local/bin/gemini', args: ['--acp'] }
      writeFileSync(join(dir, 'agent-config.json'), JSON.stringify({ acp_agents: [null, 'x', { id: 1 }, good, { ...good, id: 'g2', auth_method: 7 }] }))
      expect(loadAgentConfig(dir).acp_agents).toEqual([good])
      writeFileSync(join(dir, 'agent-config.json'), JSON.stringify({ acp_agents: { length: 1 } }))
      expect(loadAgentConfig(dir).acp_agents).toBeUndefined()
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
  it('defaults autoStart to true when no config file exists (v0.6)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-config-'))
    try {
      const cfg = loadAgentConfig(dir)
      expect(cfg.autoStart).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('defaults closeStopsDaemon to false', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-config-'))
    try {
      const cfg = loadAgentConfig(dir)
      expect(cfg.closeStopsDaemon).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('preserves explicit autoStart=false from saved config (upgrade safety)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-config-'))
    try {
      saveAgentConfig(dir, { provider: 'claude', dangerouslySkipPermissions: true, autoStart: false, closeStopsDaemon: false })
      const cfg = loadAgentConfig(dir)
      expect(cfg.autoStart).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('preserves explicit closeStopsDaemon=true from saved config', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-config-'))
    try {
      saveAgentConfig(dir, { provider: 'claude', dangerouslySkipPermissions: true, autoStart: true, closeStopsDaemon: true })
      const cfg = loadAgentConfig(dir)
      expect(cfg.closeStopsDaemon).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('persists codex provider and model', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-config-'))
    try {
      saveAgentConfig(dir, { provider: 'codex', model: 'gpt-5.3-codex', dangerouslySkipPermissions: true, autoStart: false, closeStopsDaemon: false })
      expect(loadAgentConfig(dir)).toEqual({ provider: 'codex', model: 'gpt-5.3-codex', dangerouslySkipPermissions: true, autoStart: false, closeStopsDaemon: false })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  // Regression for 2026-05-08: daemon was inheriting `~/.claude/.claude.json`
  // model alias (e.g. `opus[1m]` for fast mode) into spawned Claude Code
  // subprocesses. The 2.1.133 CLI mis-resolved that alias under SDK mode and
  // sent literal `"opus"` to Anthropic's API → 404. The framework fix is to
  // let `agent-config.json` pin a Claude model independently of `.claude.json`,
  // mirroring what Codex already does (loadAgentConfig + bootstrap).
  it('persists claude provider with explicit model', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-config-'))
    try {
      saveAgentConfig(dir, { provider: 'claude', model: 'claude-opus-4-7', dangerouslySkipPermissions: true, autoStart: false, closeStopsDaemon: false })
      expect(loadAgentConfig(dir)).toEqual({ provider: 'claude', model: 'claude-opus-4-7', dangerouslySkipPermissions: true, autoStart: false, closeStopsDaemon: false })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('persists dangerouslySkipPermissions=false when explicitly opted out', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-config-'))
    try {
      saveAgentConfig(dir, { provider: 'claude', dangerouslySkipPermissions: false, autoStart: false, closeStopsDaemon: false })
      expect(loadAgentConfig(dir)).toEqual({ provider: 'claude', dangerouslySkipPermissions: false, autoStart: false, closeStopsDaemon: false })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('migrates legacy config (no dangerouslySkipPermissions field) to unattended=true', () => {
    // Simulates an agent-config.json written by an older wizard that
    // didn't know about the dangerouslySkipPermissions field.
    const dir = mkdtempSync(join(tmpdir(), 'agent-config-'))
    try {
      const fs = require('node:fs') as typeof import('node:fs')
      fs.writeFileSync(join(dir, 'agent-config.json'), JSON.stringify({ provider: 'codex', model: 'foo' }))
      expect(loadAgentConfig(dir)).toEqual({ provider: 'codex', model: 'foo', dangerouslySkipPermissions: true, autoStart: true, closeStopsDaemon: false })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('persists autoStart=true when set', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-config-'))
    try {
      saveAgentConfig(dir, { provider: 'claude', dangerouslySkipPermissions: true, autoStart: true, closeStopsDaemon: false })
      expect(loadAgentConfig(dir).autoStart).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('reads pre-2026-04-29 configs that still have a keepAlive field on disk by silently dropping it', () => {
    // KeepAlive used to be a user-facing toggle. Now crash-respawn is
    // unconditional, so configs persisted by the old wizard still parse
    // — the field is just ignored on read and not re-written on save.
    const dir = mkdtempSync(join(tmpdir(), 'agent-config-'))
    try {
      const fs = require('node:fs') as typeof import('node:fs')
      fs.writeFileSync(join(dir, 'agent-config.json'), JSON.stringify({
        provider: 'claude', dangerouslySkipPermissions: true, autoStart: true, keepAlive: false,
      }))
      const loaded = loadAgentConfig(dir)
      expect(loaded).toEqual({ provider: 'claude', dangerouslySkipPermissions: true, autoStart: true, closeStopsDaemon: false })
      expect((loaded as { keepAlive?: boolean }).keepAlive).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('round-trips bot_name string through save → load', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-cfg-botname-'))
    try {
      const cfg = {
        provider: 'claude' as const,
        dangerouslySkipPermissions: true,
        autoStart: true,
        closeStopsDaemon: false,
        bot_name: '小希',
      }
      saveAgentConfig(dir, cfg)
      const loaded = loadAgentConfig(dir)
      expect(loaded.bot_name).toBe('小希')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('round-trips bot_name=null through save → load', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-cfg-botname-null-'))
    try {
      const cfg = {
        provider: 'claude' as const,
        dangerouslySkipPermissions: true,
        autoStart: true,
        closeStopsDaemon: false,
        bot_name: null,
      }
      saveAgentConfig(dir, cfg)
      const loaded = loadAgentConfig(dir)
      expect(loaded.bot_name).toBeNull()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('absent bot_name field loads as undefined (back-compat)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-cfg-botname-abs-'))
    try {
      writeFileSync(join(dir, 'agent-config.json'), JSON.stringify({
        provider: 'claude',
        dangerouslySkipPermissions: true,
        autoStart: true,
        closeStopsDaemon: false,
      }))
      const loaded = loadAgentConfig(dir)
      expect(loaded.bot_name).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('agent-config — A2A fields', () => {
  it('accepts a config with a2a_listen and a2a_agents', () => {
    const cfg = parseAgentConfig({
      provider: 'claude',
      a2a_listen: { host: '127.0.0.1', port: 8717 },
      a2a_agents: [
        { id: 'deploy-bot', name: 'Deploy Bot', url: 'https://deploy.example.com/a2a',
          inbound_api_key: 'wc_abc1234567890123', outbound_api_key: 'dpb_xyz',
          capabilities: ['notify'], paused: false },
      ],
    })
    expect(cfg.a2a_listen?.port).toBe(8717)
    expect(cfg.a2a_agents).toHaveLength(1)
    expect(cfg.a2a_agents?.[0]?.id).toBe('deploy-bot')
  })

  it('accepts config without A2A fields (backward compat)', () => {
    const cfg = parseAgentConfig({ provider: 'claude' })
    expect(cfg.a2a_listen).toBeUndefined()
    expect(cfg.a2a_agents).toBeUndefined()
  })

  it('rejects duplicate agent ids', () => {
    expect(() => parseAgentConfig({
      provider: 'claude',
      a2a_agents: [
        { id: 'x', name: 'X', url: 'https://a/a2a', inbound_api_key: 'wc_1234567890123456', outbound_api_key: 'k2', capabilities: ['notify'], paused: false },
        { id: 'x', name: 'X2', url: 'https://b/a2a', inbound_api_key: 'wc_2234567890123456', outbound_api_key: 'k4', capabilities: ['notify'], paused: false },
      ],
    })).toThrow(/duplicate a2a agent id/)
  })

  it('rejects invalid agent id (must be slug: lowercase alphanumeric + dash)', () => {
    expect(() => parseAgentConfig({
      provider: 'claude',
      a2a_agents: [{ id: 'Bad ID!', name: 'X', url: 'https://a/a2a',
        inbound_api_key: 'wc_1234567890123456', outbound_api_key: 'k', capabilities: ['notify'], paused: false }],
    })).toThrow(/agent id must match/)
  })

  it('round-trips an a2a agent record with proto_version', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-config-a2a-proto-'))
    try {
      saveAgentConfig(dir, {
        provider: 'claude',
        dangerouslySkipPermissions: true,
        autoStart: true,
        closeStopsDaemon: false,
        a2a_agents: [
          {
            id: 'deploy-bot',
            name: 'Deploy Bot',
            url: 'https://deploy.example.com/a2a',
            inbound_api_key: 'wc_abc1234567890123',
            outbound_api_key: 'dpb_xyz',
            capabilities: ['notify'],
            paused: false,
            transport: 'push', may_exec: false,
            proto_version: 1,
          },
        ],
      })
      const loaded = loadAgentConfig(dir)
      expect(loaded.a2a_agents).toHaveLength(1)
      expect(loaded.a2a_agents?.[0]?.proto_version).toBe(1)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('loads a2a agent record with absent proto_version as undefined', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-config-a2a-no-proto-'))
    try {
      writeFileSync(join(dir, 'agent-config.json'), JSON.stringify({
        provider: 'claude',
        dangerouslySkipPermissions: true,
        autoStart: true,
        closeStopsDaemon: false,
        a2a_agents: [
          {
            id: 'deploy-bot',
            name: 'Deploy Bot',
            url: 'https://deploy.example.com/a2a',
            inbound_api_key: 'wc_abc1234567890123',
            outbound_api_key: 'dpb_xyz',
            capabilities: ['notify'],
            paused: false,
            transport: 'push', may_exec: false,
          },
        ],
      }))
      const loaded = loadAgentConfig(dir)
      expect(loaded.a2a_agents).toHaveLength(1)
      expect(loaded.a2a_agents?.[0]?.proto_version).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('loadAgentConfig — gemini provider', () => {
  it('resolves provider=gemini + geminiModel', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentcfg-'))
    writeFileSync(join(dir, 'agent-config.json'), JSON.stringify({ provider: 'gemini', geminiModel: 'gemini-flash-latest' }))
    const cfg = loadAgentConfig(dir)
    expect(cfg.provider).toBe('gemini')
    expect(cfg.geminiModel).toBe('gemini-flash-latest')
  })

  // Regression for Fix 1: provider set gemini --model X must write geminiModel,
  // not the generic model field, so bootstrap can register the gemini provider.
  it('round-trips gemini + geminiModel via saveAgentConfig → loadAgentConfig (mirrors provider set routing)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentcfg-gemini-set-'))
    try {
      saveAgentConfig(dir, {
        provider: 'gemini',
        geminiModel: 'gemini-flash-latest',
        dangerouslySkipPermissions: false,
        autoStart: false,
        closeStopsDaemon: false,
      })
      const cfg = loadAgentConfig(dir)
      expect(cfg.provider).toBe('gemini')
      expect(cfg.geminiModel).toBe('gemini-flash-latest')
      // Must NOT bleed into the generic model field
      expect(cfg.model).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('loadAgentConfig — agy provider', () => {
  it('resolves agyModel + agyBin', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentcfg-agy-'))
    try {
      writeFileSync(join(dir, 'agent-config.json'), JSON.stringify({
        provider: 'claude',
        agyModel: 'gemini-3.7-pro',
        agyBin: '/usr/local/bin/agy',
      }))
      const cfg = loadAgentConfig(dir)
      expect(cfg.agyModel).toBe('gemini-3.7-pro')
      expect(cfg.agyBin).toBe('/usr/local/bin/agy')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  // Mirrors the gemini regression test (Fix 1): round-trip via
  // saveAgentConfig → loadAgentConfig, and confirm it doesn't bleed into
  // the generic `model` field.
  it('round-trips agyModel via saveAgentConfig → loadAgentConfig', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentcfg-agy-set-'))
    try {
      saveAgentConfig(dir, {
        provider: 'claude',
        agyModel: 'gemini-3.7-pro',
        dangerouslySkipPermissions: false,
        autoStart: false,
        closeStopsDaemon: false,
      })
      const cfg = loadAgentConfig(dir)
      expect(cfg.agyModel).toBe('gemini-3.7-pro')
      expect(cfg.model).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('agyModel/agyBin optional — default to undefined', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentcfg-agy-absent-'))
    try {
      writeFileSync(join(dir, 'agent-config.json'), JSON.stringify({ provider: 'claude' }))
      const cfg = loadAgentConfig(dir)
      expect(cfg.agyModel).toBeUndefined()
      expect(cfg.agyBin).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('loadAgentConfig — cursor provider', () => {
  it('accepts provider="cursor" with cursorModel', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-cfg-'))
    const fs = require('node:fs') as typeof import('node:fs')
    fs.writeFileSync(join(dir, 'agent-config.json'), JSON.stringify({
      provider: 'cursor',
      cursorModel: 'composer-2',
      dangerouslySkipPermissions: false,
      autoStart: false,
      closeStopsDaemon: false,
    }))
    try {
      const cfg = loadAgentConfig(dir)
      expect(cfg.provider).toBe('cursor')
      expect(cfg.cursorModel).toBe('composer-2')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('cursorModel optional — defaults to undefined', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-cfg-'))
    const fs = require('node:fs') as typeof import('node:fs')
    fs.writeFileSync(join(dir, 'agent-config.json'), JSON.stringify({
      provider: 'cursor',
      dangerouslySkipPermissions: false,
      autoStart: false,
      closeStopsDaemon: false,
    }))
    try {
      const cfg = loadAgentConfig(dir)
      expect(cfg.provider).toBe('cursor')
      expect(cfg.cursorModel).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('agent-config openai', () => {
  it('accepts provider "openai" with base_url + model', () => {
    const cfg = parseAgentConfig({
      provider: 'openai',
      openaiBaseUrl: 'https://api.deepseek.com/v1',
      openaiModel: 'deepseek-chat',
    })
    expect(cfg.provider).toBe('openai')
    expect(cfg.openaiBaseUrl).toBe('https://api.deepseek.com/v1')
    expect(cfg.openaiModel).toBe('deepseek-chat')
  })
})

describe('loadAgentConfig — openai provider', () => {
  it('accepts provider="openai" with openaiBaseUrl and openaiModel', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-cfg-'))
    const fs = require('node:fs') as typeof import('node:fs')
    fs.writeFileSync(join(dir, 'agent-config.json'), JSON.stringify({
      provider: 'openai',
      openaiBaseUrl: 'https://api.deepseek.com/v1',
      openaiModel: 'deepseek-chat',
      dangerouslySkipPermissions: false,
      autoStart: false,
      closeStopsDaemon: false,
    }))
    try {
      const cfg = loadAgentConfig(dir)
      expect(cfg.provider).toBe('openai')
      expect(cfg.openaiBaseUrl).toBe('https://api.deepseek.com/v1')
      expect(cfg.openaiModel).toBe('deepseek-chat')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('openaiBaseUrl/openaiModel optional — default to undefined', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-cfg-'))
    const fs = require('node:fs') as typeof import('node:fs')
    fs.writeFileSync(join(dir, 'agent-config.json'), JSON.stringify({
      provider: 'openai',
      dangerouslySkipPermissions: false,
      autoStart: false,
      closeStopsDaemon: false,
    }))
    try {
      const cfg = loadAgentConfig(dir)
      expect(cfg.provider).toBe('openai')
      expect(cfg.openaiBaseUrl).toBeUndefined()
      expect(cfg.openaiModel).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('agent-config social (M1 intent brokering)', () => {
  it('parseAgentConfig accepts social_enabled + social_disclosure_policy', () => {
    const cfg = parseAgentConfig({
      provider: 'claude',
      social_enabled: true,
      social_disclosure_policy: '兴趣可说;住址不可',
    })
    expect(cfg.social_enabled).toBe(true)
    expect(cfg.social_disclosure_policy).toBe('兴趣可说;住址不可')
  })

  it('round-trips social_enabled + social_disclosure_policy through save → load', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-cfg-social-'))
    try {
      saveAgentConfig(dir, {
        provider: 'claude',
        dangerouslySkipPermissions: true,
        autoStart: true,
        closeStopsDaemon: false,
        social_enabled: true,
        social_disclosure_policy: '兴趣可说;住址不可',
      })
      const loaded = loadAgentConfig(dir)
      expect(loaded.social_enabled).toBe(true)
      expect(loaded.social_disclosure_policy).toBe('兴趣可说;住址不可')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('absent social fields load as undefined (back-compat)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-cfg-social-'))
    try {
      saveAgentConfig(dir, { provider: 'claude', dangerouslySkipPermissions: true, autoStart: true, closeStopsDaemon: false })
      const loaded = loadAgentConfig(dir)
      expect(loaded.social_enabled).toBeUndefined()
      expect(loaded.social_disclosure_policy).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('agent-config knowledge (Knowledge Kernel Phase 01, T5)', () => {
  it('parseAgentConfig accepts knowledge_enabled + knowledge_source_dir', () => {
    const cfg = parseAgentConfig({
      provider: 'claude',
      knowledge_enabled: true,
      knowledge_source_dir: '/custom/decrypted',
    })
    expect(cfg.knowledge_enabled).toBe(true)
    expect(cfg.knowledge_source_dir).toBe('/custom/decrypted')
  })

  it('round-trips knowledge_enabled + knowledge_source_dir through save → load', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-cfg-knowledge-'))
    try {
      saveAgentConfig(dir, {
        provider: 'claude',
        dangerouslySkipPermissions: true,
        autoStart: true,
        closeStopsDaemon: false,
        knowledge_enabled: true,
        knowledge_source_dir: '/custom/decrypted',
      })
      const loaded = loadAgentConfig(dir)
      expect(loaded.knowledge_enabled).toBe(true)
      expect(loaded.knowledge_source_dir).toBe('/custom/decrypted')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('absent knowledge fields load as undefined (back-compat, opt-in default off)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-cfg-knowledge-'))
    try {
      saveAgentConfig(dir, { provider: 'claude', dangerouslySkipPermissions: true, autoStart: true, closeStopsDaemon: false })
      const loaded = loadAgentConfig(dir)
      expect(loaded.knowledge_enabled).toBeUndefined()
      expect(loaded.knowledge_source_dir).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('loadAgentConfig preserves yi v2 fields', () => {
  it('round-trips yi_hub_listen and yi_brain through save+load', () => {
    const dir = mkdtempSync(join(tmpdir(), 'yi-cfg-'))
    try {
      saveAgentConfig(dir, {
        provider: 'claude', dangerouslySkipPermissions: true, autoStart: true, closeStopsDaemon: false,
        yi_hub_listen: { host: '100.1.2.3', port: 8718 },
        yi_brain: { url: 'ws://brain/yi', handId: 'home', authToken: 'k'.repeat(16) },
      })
      const loaded = loadAgentConfig(dir)
      expect(loaded.yi_hub_listen).toEqual({ host: '100.1.2.3', port: 8718 })
      expect(loaded.yi_brain).toEqual({ url: 'ws://brain/yi', handId: 'home', authToken: 'k'.repeat(16) })
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
  it('Wave 2:relay-only yi_brain(含 capabilities / seats)、yi_hub_relay、yi_hands、yi_reconnect_grace_ms、hub_ha 存了读得回来', () => {
    const dir = mkdtempSync(join(tmpdir(), 'yi-cfg-'))
    try {
      const brain = { relay: { relayUrl: 'wss://relay.example', hubDaemonId: 'hub-1' }, handId: 'home', authToken: 'k'.repeat(16), capabilities: ['exec', 'gpu'], seats: [{ seatId: 's1', provider: 'claude', egressTag: 'home-ip' }] }
      saveAgentConfig(dir, {
        provider: 'claude', dangerouslySkipPermissions: true, autoStart: true, closeStopsDaemon: false,
        yi_brain: brain, yi_hub_relay: true, yi_hands: [{ handId: 'office', authToken: 't'.repeat(16) }], yi_reconnect_grace_ms: 0,
        hub_ha: { role: 'standby', initialEpoch: 2, appTakeoverMs: 90_000 },
      })
      const loaded = loadAgentConfig(dir)
      expect(loaded.yi_brain).toEqual(brain)
      expect(loaded.yi_hub_relay).toBe(true)
      expect(loaded.yi_hands).toEqual([{ handId: 'office', authToken: 't'.repeat(16) }])
      expect(loaded.yi_reconnect_grace_ms).toBe(0)
      expect(loaded.hub_ha).toEqual({ role: 'standby', initialEpoch: 2, appTakeoverMs: 90_000 })
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
  it('Wave 4A-1:yi_brain.quiet 存了读得回来;没写就没有这个键;写坏了只丢 quiet、凭据留着', () => {
    const dir = mkdtempSync(join(tmpdir(), 'yi-cfg-'))
    try {
      const brain = { relay: { relayUrl: 'wss://relay.example', hubDaemonId: 'hub-1' }, handId: 'home', authToken: 'k'.repeat(16), quiet: true }
      saveAgentConfig(dir, { provider: 'claude', dangerouslySkipPermissions: true, autoStart: true, closeStopsDaemon: false, yi_brain: brain })
      expect(loadAgentConfig(dir).yi_brain).toEqual(brain)
      expect(JSON.parse(readFileSync(join(dir, 'agent-config.json'), 'utf8')).yi_brain.quiet).toBe(true)
      saveAgentConfig(dir, loadAgentConfig(dir))
      expect(loadAgentConfig(dir).yi_brain).toEqual(brain)

      saveAgentConfig(dir, { provider: 'claude', dangerouslySkipPermissions: true, autoStart: true, closeStopsDaemon: false, yi_brain: { ...brain, quiet: false } })
      expect(loadAgentConfig(dir).yi_brain?.quiet).toBe(false)

      const { quiet: _q, ...plain } = brain
      saveAgentConfig(dir, { provider: 'claude', dangerouslySkipPermissions: true, autoStart: true, closeStopsDaemon: false, yi_brain: plain })
      expect('quiet' in loadAgentConfig(dir).yi_brain!).toBe(false)

      writeFileSync(join(dir, 'agent-config.json'), JSON.stringify({ provider: 'claude', yi_brain: { ...plain, quiet: 'yes' } }))
      const loaded = loadAgentConfig(dir).yi_brain!
      expect(loaded).toEqual(plain)
      expect('quiet' in loaded).toBe(false)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
  it('yi_hands 的 name 存了读得回来(trim);写坏的 name 只丢 name、凭据留着', () => {
    const dir = mkdtempSync(join(tmpdir(), 'yi-cfg-'))
    try {
      saveAgentConfig(dir, {
        provider: 'claude', dangerouslySkipPermissions: true, autoStart: true, closeStopsDaemon: false,
        yi_hub_relay: true,
        yi_hands: [{ handId: 'home', name: '家里', authToken: 'h'.repeat(16) }, { handId: 'office', authToken: 'o'.repeat(16) }],
      })
      expect(loadAgentConfig(dir).yi_hands).toEqual([
        { handId: 'home', name: '家里', authToken: 'h'.repeat(16) },
        { handId: 'office', authToken: 'o'.repeat(16) },
      ])
      writeFileSync(join(dir, 'agent-config.json'), JSON.stringify({
        provider: 'claude',
        yi_hands: [
          { handId: 'a', name: '  书房  ', authToken: 'a'.repeat(16) },
          { handId: 'b', name: '   ', authToken: 'b'.repeat(16) },
          { handId: 'c', name: 'x'.repeat(65), authToken: 'c'.repeat(16) },
        ],
      }))
      const hands = loadAgentConfig(dir).yi_hands!
      expect(hands).toEqual([
        { handId: 'a', name: '书房', authToken: 'a'.repeat(16) },
        { handId: 'b', authToken: 'b'.repeat(16) },
        { handId: 'c', authToken: 'c'.repeat(16) },
      ])
      expect(hands.every(h => h.name !== undefined || !('name' in h))).toBe(true)
      saveAgentConfig(dir, loadAgentConfig(dir))
      expect(loadAgentConfig(dir).yi_hands).toEqual(hands)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
  it('Wave 2:yi_brain 既没 url 也没 relay ⇒ 丢掉;坏的 yi_hands 条目 / 坏的 hub_ha ⇒ 丢掉', () => {
    const dir = mkdtempSync(join(tmpdir(), 'yi-cfg-'))
    try {
      writeFileSync(join(dir, 'agent-config.json'), JSON.stringify({
        provider: 'claude',
        yi_brain: { handId: 'home', authToken: 'k'.repeat(16) },
        yi_hands: [{ handId: 'ok', authToken: 'x'.repeat(16) }, { handId: 'short', authToken: 'x' }, null],
        hub_ha: { role: 'boss', initialEpoch: 0 },
      }))
      const loaded = loadAgentConfig(dir)
      expect(loaded.yi_brain).toBeUndefined()
      expect(loaded.yi_hands).toEqual([{ handId: 'ok', authToken: 'x'.repeat(16) }])
      expect(loaded.hub_ha).toBeUndefined()
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
})

describe('loadAgentConfig preserves continuity_sync', () => {
  it('round-trips a dir / s3 block through save+load; a malformed block is dropped whole', () => {
    const dir = mkdtempSync(join(tmpdir(), 'continuity-cfg-'))
    try {
      const s3 = { clusterId: 'home', intervalMinutes: 30, includeClusterIdentity: true, keyFile: 'k.key', target: { kind: 's3' as const, endpoint: 'https://acc.r2.cloudflarestorage.com', bucket: 'b', accessKeyId: 'a', secretAccessKey: 's', prefix: 'p' } }
      saveAgentConfig(dir, { provider: 'claude', dangerouslySkipPermissions: true, autoStart: true, closeStopsDaemon: false, continuity_sync: s3 })
      expect(loadAgentConfig(dir).continuity_sync).toEqual(s3)
      const cfg = loadAgentConfig(dir)
      saveAgentConfig(dir, { ...cfg, continuity_sync: { clusterId: 'home', target: { kind: 'dir', dirPath: '/mnt/nas' } } })
      expect(loadAgentConfig(dir).continuity_sync).toEqual({ clusterId: 'home', target: { kind: 'dir', dirPath: '/mnt/nas' } })
      writeFileSync(join(dir, 'agent-config.json'), JSON.stringify({ provider: 'claude', continuity_sync: { clusterId: 'a/b', target: { kind: 'dir', dirPath: 'x' } } }))
      expect(loadAgentConfig(dir).continuity_sync).toBeUndefined()
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
})

describe('makeMtimeCachedConfigReader', () => {
  const claudeCfg = (model: string): AgentConfig => ({
    provider: 'claude', model, dangerouslySkipPermissions: true, autoStart: true, closeStopsDaemon: false,
  })

  it('reads the live config from disk on first call', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cfg-cache-'))
    try {
      saveAgentConfig(dir, claudeCfg('claude-sonnet-4-6'))
      const read = makeMtimeCachedConfigReader(dir)
      expect(read().model).toBe('claude-sonnet-4-6')
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('re-reads after the file signature changes (picks up a /model switch without restart)', () => {
    let sig = '1:100'
    const configs = [claudeCfg('claude-opus-4-8'), claudeCfg('claude-sonnet-4-6')]
    let i = 0
    const load = (): AgentConfig => configs[Math.min(i++, configs.length - 1)]!
    const read = makeMtimeCachedConfigReader('/state', { statSig: () => sig, load })
    expect(read().model).toBe('claude-opus-4-8')
    sig = '2:110' // operator ran /model -> agent-config.json rewritten
    expect(read().model).toBe('claude-sonnet-4-6')
  })

  it('re-reads when only the SIZE changes at the same mtime (same-ms collision)', () => {
    let sig = '5:100'
    const configs = [claudeCfg('claude-opus-4-8'), claudeCfg('claude-sonnet-4-6')]
    let i = 0
    const load = (): AgentConfig => configs[Math.min(i++, configs.length - 1)]!
    const read = makeMtimeCachedConfigReader('/state', { statSig: () => sig, load })
    expect(read().model).toBe('claude-opus-4-8')
    sig = '5:118' // same mtime (5), different size → signature changes
    expect(read().model).toBe('claude-sonnet-4-6')
  })

  it('serves the cached config without re-loading while the signature is unchanged', () => {
    let loads = 0
    const load = (): AgentConfig => { loads++; return claudeCfg('claude-opus-4-8') }
    const read = makeMtimeCachedConfigReader('/state', { statSig: () => '7:100', load })
    read(); read(); read()
    expect(loads).toBe(1)
  })

  it('treats a missing file (stat throws -> "absent") as a stable cache key', () => {
    let loads = 0
    const load = (): AgentConfig => { loads++; return claudeCfg('claude-opus-4-8') }
    const read = makeMtimeCachedConfigReader('/state', { statSig: () => 'absent', load })
    expect(read().model).toBe('claude-opus-4-8')
    read()
    expect(loads).toBe(1) // 'absent' == 'absent', no churn while the file stays absent
  })
})

describe('activeModel / withActiveModel — provider-specific model field', () => {
  it('agy reads and writes agyModel (10-21: it fell through to `model`, so /v1/model on an agy owner wrote a field agy never reads and read it back as success)', () => {
    const agy = { ...base('agy'), agyModel: 'gemini-3-pro', model: 'ignored' } as AgentConfig
    expect(activeModel(agy)).toBe('gemini-3-pro')
    const next = withActiveModel(agy, 'gemini-3-flash')
    expect(next.agyModel).toBe('gemini-3-flash')
    expect(next.model).toBe('ignored')
  })
  it('agrees with modelForProvider / withModelForProvider for the global provider, for every provider id', () => {
    for (const id of PROVIDER_IDS) {
      const c = { ...base(id), model: 'm', cursorModel: 'cm', openaiModel: 'om', geminiModel: 'gm', agyModel: 'am' } as AgentConfig
      expect(activeModel(c)).toBe(modelForProvider(c, id))
      expect(withActiveModel(c, 'x')).toEqual(withModelForProvider(c, id, 'x'))
    }
  })
  const base = (provider: AgentConfig['provider']): AgentConfig => ({
    provider, dangerouslySkipPermissions: false, autoStart: false, closeStopsDaemon: false,
  })

  it('reads `model` for claude/codex and `cursorModel` for cursor', () => {
    expect(activeModel({ ...base('claude'), model: 'claude-opus-4-8' })).toBe('claude-opus-4-8')
    expect(activeModel({ ...base('codex'), model: 'gpt-5.3-codex' })).toBe('gpt-5.3-codex')
    expect(activeModel({ ...base('cursor'), cursorModel: 'composer-2', model: 'ignored' })).toBe('composer-2')
  })

  it('reads `openaiModel` for openai', () => {
    expect(activeModel({ ...base('openai'), openaiModel: 'deepseek-chat', model: 'ignored' })).toBe('deepseek-chat')
  })

  it('returns undefined when the provider\'s field is unset', () => {
    expect(activeModel(base('claude'))).toBeUndefined()
    // cursor reads cursorModel, so a stray `model` does not count as set
    expect(activeModel({ ...base('cursor'), model: 'claude-opus-4-8' })).toBeUndefined()
  })

  it('writes the provider\'s field and round-trips through activeModel', () => {
    const claude = withActiveModel(base('claude'), 'claude-opus-4-8')
    expect(claude.claudeModel).toBe('claude-opus-4-8')
    expect(claude.model).toBeUndefined()
    expect(claude.cursorModel).toBeUndefined()
    expect(activeModel(claude)).toBe('claude-opus-4-8')

    const cursor = withActiveModel(base('cursor'), 'composer-2')
    expect(cursor.cursorModel).toBe('composer-2')
    expect(cursor.model).toBeUndefined()
    expect(activeModel(cursor)).toBe('composer-2')

    const openai = withActiveModel(base('openai'), 'deepseek-chat')
    expect(openai.openaiModel).toBe('deepseek-chat')
    expect(openai.model).toBeUndefined()
    expect(activeModel(openai)).toBe('deepseek-chat')
  })

  it('does not mutate the input config', () => {
    const cfg = base('claude')
    withActiveModel(cfg, 'claude-opus-4-8')
    expect(cfg.model).toBeUndefined()
  })
})

describe('modelForProvider / withModelForProvider — per-provider (non-default) resolution', () => {
  const base = (provider: AgentConfig['provider']): AgentConfig => ({
    provider, dangerouslySkipPermissions: false, autoStart: false, closeStopsDaemon: false,
  })

  it('openai/cursor resolve their OWN field even when the global default is a different provider', () => {
    // Global default is claude, but openai/cursor are used per-chat (e.g. via /api).
    const cfg = { ...base('claude'), model: 'claude-opus-4-8', openaiModel: 'deepseek-chat', cursorModel: 'composer-2' }
    expect(modelForProvider(cfg, 'openai')).toBe('deepseek-chat') // NOT gated on config.provider
    expect(modelForProvider(cfg, 'cursor')).toBe('composer-2')
    expect(modelForProvider(cfg, 'claude')).toBe('claude-opus-4-8') // matches global → applies
  })

  it('legacy model belongs to the Claude or Codex provider recorded in that file', () => {
    const cfg = { ...base('claude'), model: 'claude-opus-4-8' }
    expect(modelForProvider(cfg, 'claude')).toBe('claude-opus-4-8')
    // codex would otherwise wrongly inherit claude's model — guarded to undefined.
    expect(modelForProvider(cfg, 'codex')).toBeUndefined()
  })

  it('withModelForProvider writes the TARGET provider field regardless of the global default', () => {
    // /api deepseek-chat while global default is claude → must land in openaiModel, not model.
    const next = withModelForProvider(base('claude'), 'openai', 'deepseek-chat')
    expect(next.openaiModel).toBe('deepseek-chat')
    expect(next.model).toBeUndefined()
    expect(modelForProvider(next, 'openai')).toBe('deepseek-chat')
    // claude's own field untouched, so a claude spawn still uses its own model.
    expect(modelForProvider({ ...next, model: 'claude-opus-4-8' }, 'claude')).toBe('claude-opus-4-8')
  })

  // agy is an own-field provider (like openai/cursor): resolves
  // unconditionally by providerId, regardless of the global default.
  it('agy resolves its OWN field even when the global default is a different provider', () => {
    const cfg = { ...base('claude'), model: 'claude-opus-4-8', agyModel: 'gemini-3.7-pro' }
    expect(modelForProvider(cfg, 'agy')).toBe('gemini-3.7-pro')
  })

  it('withModelForProvider writes agyModel, not the generic model field', () => {
    const next = withModelForProvider(base('claude'), 'agy', 'gemini-3.7-pro')
    expect(next.agyModel).toBe('gemini-3.7-pro')
    expect(next.model).toBeUndefined()
    expect(modelForProvider(next, 'agy')).toBe('gemini-3.7-pro')
  })
})

describe('A2AAgentRecord.transport', () => {
  it('defaults transport to "push" when absent', () => {
    const rec = A2AAgentRecord.parse({
      id: 'home', name: 'home', url: 'http://h/a2a',
      inbound_api_key: 'k'.repeat(16), outbound_api_key: 'o', capabilities: ['exec'],
    })
    expect(rec.transport).toBe('push')
  })
  it('accepts transport "ws"', () => {
    const rec = A2AAgentRecord.parse({
      id: 'home', name: 'home', url: 'http://h/a2a',
      inbound_api_key: 'k'.repeat(16), outbound_api_key: 'o', capabilities: ['exec'], transport: 'ws', may_exec: false,
    })
    expect(rec.transport).toBe('ws')
  })
})

describe('agent-config — forward budget (sub-project C)', () => {
  it('parseAgentConfig accepts an explicit forward_budget', () => {
    const cfg = parseAgentConfig({ provider: 'claude', forward_budget: { per_sender: 10, window_ms: 60_000 } })
    expect(cfg.forward_budget).toEqual({ per_sender: 10, window_ms: 60_000 })
  })

  it('accepts config without forward_budget (backward compat) — field loads as undefined', () => {
    const cfg = parseAgentConfig({ provider: 'claude' })
    expect(cfg.forward_budget).toBeUndefined()
  })

  it('round-trips forward_budget through save → load', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-cfg-budget-'))
    try {
      saveAgentConfig(dir, {
        provider: 'claude', dangerouslySkipPermissions: true, autoStart: true, closeStopsDaemon: false,
        forward_budget: { per_sender: 5, window_ms: 120_000 },
      })
      const loaded = loadAgentConfig(dir)
      expect(loaded.forward_budget).toEqual({ per_sender: 5, window_ms: 120_000 })
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('an old config on disk with no forward_budget field still parses, field undefined', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-cfg-budget-old-'))
    try {
      writeFileSync(join(dir, 'agent-config.json'), JSON.stringify({
        provider: 'claude', dangerouslySkipPermissions: true, autoStart: true, closeStopsDaemon: false,
      }))
      const loaded = loadAgentConfig(dir)
      expect(loaded.forward_budget).toBeUndefined()
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('a malformed forward_budget on disk safe-drops (field loads as undefined, matching the a2a_listen? safeParse-drop convention) — resolveForwardBudget then falls back to the default', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-cfg-budget-malformed-'))
    try {
      writeFileSync(join(dir, 'agent-config.json'), JSON.stringify({
        provider: 'claude', dangerouslySkipPermissions: true, autoStart: true, closeStopsDaemon: false,
        forward_budget: { per_sender: 0, window_ms: 'not-a-number' },   // per_sender must be positive; window_ms must be a number
      }))
      const loaded = loadAgentConfig(dir)
      expect(loaded.forward_budget).toBeUndefined()   // safeParse.data is undefined on failure -> dropped, not thrown, no crash
      expect(resolveForwardBudget(loaded)).toEqual({ per_sender: 30, window_ms: 3_600_000 })
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('round-trips self_agent_id through loadAgentConfig', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cfg-selfid-'))
    try {
      writeFileSync(join(dir, 'agent-config.json'),
        JSON.stringify({ provider: 'claude', self_agent_id: 'cc-a3f92b1c' }))
      expect(loadAgentConfig(dir).self_agent_id).toBe('cc-a3f92b1c')
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('parseAgentConfig accepts an optional self_agent_id', () => {
    expect(parseAgentConfig({ self_agent_id: 'cc-deadbeef' }).self_agent_id).toBe('cc-deadbeef')
    expect(parseAgentConfig({}).self_agent_id).toBeUndefined()
  })

  it('round-trips workbench_unattended_ack_at through save → load', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cfg-unattended-ack-'))
    try {
      writeFileSync(join(dir, 'agent-config.json'),
        JSON.stringify({ provider: 'claude', workbench_unattended_ack_at: 1700000000000 }))
      expect(loadAgentConfig(dir).workbench_unattended_ack_at).toBe(1700000000000)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
})

describe('A2AAgentRecord url-optional-for-mailbox', () => {
  const key = 'k'.repeat(16)
  const mailboxRec = { id: 'cc-a3f92b1c', name: 'peer', inbound_api_key: key, outbound_api_key: 'ob',
    capabilities: [], transport: 'mailbox' as const, mailbox_addr: 'A', mailbox_enc_pub: 'E', relays: ['https://r.example/mailbox'] }

  it('accepts a mailbox record with NO url', () => {
    expect(A2AAgentRecord.safeParse(mailboxRec).success).toBe(true)
  })
  it('rejects a push record with NO url', () => {
    const { transport, ...rest } = mailboxRec
    expect(A2AAgentRecord.safeParse({ ...rest, transport: 'push' }).success).toBe(false)
  })
  it('rejects a ws record with NO url', () => {
    const { transport, ...rest } = mailboxRec
    expect(A2AAgentRecord.safeParse({ ...rest, transport: 'ws' }).success).toBe(false)
  })
  it('still accepts a push record WITH a valid url (back-compat)', () => {
    expect(A2AAgentRecord.safeParse({ ...mailboxRec, transport: 'push', may_exec: false, url: 'https://peer.example' }).success).toBe(true)
  })
  it('an old mailbox config with url set still parses', () => {
    expect(A2AAgentRecord.safeParse({ ...mailboxRec, url: 'https://peer.example' }).success).toBe(true)
  })
})

describe('resolveForwardBudget', () => {
  it('returns the explicit config when set', () => {
    expect(resolveForwardBudget({
      provider: 'claude', dangerouslySkipPermissions: true, autoStart: true, closeStopsDaemon: false,
      forward_budget: { per_sender: 7, window_ms: 1000 },
    })).toEqual({ per_sender: 7, window_ms: 1000 })
  })
  it('falls back to the 30/hour default when absent', () => {
    expect(resolveForwardBudget({ provider: 'claude', dangerouslySkipPermissions: true, autoStart: true, closeStopsDaemon: false }))
      .toEqual({ per_sender: 30, window_ms: 3_600_000 })
  })

  it('carries knowledge_embed_runtime through — a field declared only in the type is silently dropped', () => {
    // loadAgentConfig is an allow-list: a zod schema plus a per-field
    // pass-through. Adding the property to the AgentConfig interface alone
    // typechecks and does nothing at runtime, which is exactly what happened
    // — the daemon kept spawning the Python embed subprocess with
    // `knowledge_embed_runtime: "js"` sitting in agent-config.json, and the
    // only symptom was a process that should not have been there.
    const dir = mkdtempSync(join(tmpdir(), 'agent-config-runtime-'))
    writeFileSync(join(dir, 'agent-config.json'), JSON.stringify({
      provider: 'claude', knowledge_enabled: true, knowledge_embed_runtime: 'js',
    }))
    expect(loadAgentConfig(dir).knowledge_embed_runtime).toBe('js')
  })

  it('rejects a knowledge_embed_runtime that is not one of the two runtimes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-config-runtime-bad-'))
    writeFileSync(join(dir, 'agent-config.json'), JSON.stringify({
      provider: 'claude', knowledge_embed_runtime: 'rust',
    }))
    expect(loadAgentConfig(dir).knowledge_embed_runtime).toBeUndefined()
  })
})

describe('self_change', () => {
  it('保留旧版 self_change 的停机与配置，模型写回和独立自动部署开关互不覆盖', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cc-config-autoship-'))
    try {
      const legacy = { halted_at: 1700000000000, halt_reason: '人工停机', fail_streak: 2, implement_budget_usd: 20, repo_url: 'git@example.test:cc' }
      const path = join(dir, 'agent-config.json')
      writeFileSync(path, JSON.stringify({ provider: 'claude', self_change: legacy }))
      patchAutoshipConfig(dir, { auto_ship: true, auto_ship_interval_min: 9, repo_url: legacy.repo_url })
      expect(loadAgentConfig(dir).self_change).toEqual(legacy)
      saveAgentConfig(dir, { ...loadAgentConfig(dir), model: 'claude-sonnet-4.6' })
      expect(loadAgentConfig(dir).self_change).toEqual(legacy)
      expect(loadAutoshipConfig(dir)).toEqual({ auto_ship: true, auto_ship_interval_min: 9, repo_url: legacy.repo_url })
      patchAutoshipConfig(dir, { auto_ship: false })
      expect(loadAgentConfig(dir).self_change).toEqual(legacy)
      expect(loadAutoshipConfig(dir)).toMatchObject({ auto_ship: false, auto_ship_interval_min: 9 })
      if (process.platform !== 'win32') expect(statSync(join(dir, 'self-change', 'autoship-config.json')).mode & 0o777).toBe(0o600)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('合法的整块原样透传', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-config-self-change-'))
    try {
      writeFileSync(join(dir, 'agent-config.json'), JSON.stringify({
        provider: 'claude',
        self_change: {
          repo_url: 'git@github.com:x/y.git', branch: 'dev', workdir: '/w',
          implement_budget_usd: 12.5, review_budget_usd: 2.5, max_turns: 300, max_per_day: 5,
          approval_timeout_h: 24, selftest_executor: 'claude', selftest_provider: 'claude',
          halted_at: 1700000000000, halt_reason: '连红两次', fail_streak: 0,
        },
      }))
      expect(loadAgentConfig(dir).self_change).toEqual({
        repo_url: 'git@github.com:x/y.git', branch: 'dev', workdir: '/w',
        implement_budget_usd: 12.5, review_budget_usd: 2.5, max_turns: 300, max_per_day: 5,
        approval_timeout_h: 24, selftest_executor: 'claude', selftest_provider: 'claude',
        halted_at: 1700000000000, halt_reason: '连红两次', fail_streak: 0,
      })
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('一个字段错(max_turns: "x")就丢掉整块,其他字段照常', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-config-self-change-bad-'))
    try {
      writeFileSync(join(dir, 'agent-config.json'), JSON.stringify({
        provider: 'codex', model: 'gpt-5',
        self_change: { repo_url: 'git@github.com:x/y.git', max_turns: 'x' },
      }))
      const cfg = loadAgentConfig(dir)
      expect(cfg.self_change).toBeUndefined()
      expect(cfg.provider).toBe('codex')
      expect(cfg.model).toBe('gpt-5')
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('不认识的键也丢整块(.strict —— 打错的配置要被看见,不是被忽略)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-config-self-change-strict-'))
    try {
      writeFileSync(join(dir, 'agent-config.json'), JSON.stringify({
        provider: 'claude', self_change: { branch: 'dev', implement_budget: 20 },
      }))
      expect(loadAgentConfig(dir).self_change).toBeUndefined()
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('self_change 不是对象(字符串 / null)⇒ 当没配', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-config-self-change-type-'))
    try {
      for (const bad of ['x', null, 3]) {
        writeFileSync(join(dir, 'agent-config.json'), JSON.stringify({ provider: 'claude', self_change: bad }))
        expect(loadAgentConfig(dir).self_change).toBeUndefined()
      }
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('fail_streak 归零要存得住(0 不是「没配」)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-config-self-change-zero-'))
    try {
      saveAgentConfig(dir, {
        provider: 'claude', dangerouslySkipPermissions: true, autoStart: true, closeStopsDaemon: false,
        self_change: { fail_streak: 0 },
      })
      expect(loadAgentConfig(dir).self_change).toEqual({ fail_streak: 0 })
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('负数 / 非整数的轮次一样丢整块', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-config-self-change-neg-'))
    try {
      writeFileSync(join(dir, 'agent-config.json'), JSON.stringify({
        provider: 'claude', self_change: { max_per_day: 0 },
      }))
      expect(loadAgentConfig(dir).self_change).toBeUndefined()
      writeFileSync(join(dir, 'agent-config.json'), JSON.stringify({
        provider: 'claude', self_change: { implement_budget_usd: -1 },
      }))
      expect(loadAgentConfig(dir).self_change).toBeUndefined()
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('parseAgentConfig 对坏的 self_change 直接抛(严格入口)', () => {
    expect(() => parseAgentConfig({ provider: 'claude', self_change: { max_turns: 'x' } })).toThrow()
    expect(parseAgentConfig({ provider: 'claude', self_change: { branch: 'dev' } }).self_change).toEqual({ branch: 'dev' })
  })
})

describe('provider enum follows lib/provider-ids', () => {
  it('accepts provider:"agy" (was silently mapped to claude — 主人机器上跑了半个月)', async () => {
    const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const { loadAgentConfig, parseAgentConfig } = await import('./agent-config')
    const dir = mkdtempSync(join(tmpdir(), 'agent-config-agy-'))
    try {
      writeFileSync(join(dir, 'agent-config.json'), JSON.stringify({ provider: 'agy' }))
      expect(loadAgentConfig(dir).provider).toBe('agy')
      expect(parseAgentConfig({ provider: 'agy' }).provider).toBe('agy')
      writeFileSync(join(dir, 'agent-config.json'), JSON.stringify({ provider: 'bogus' }))
      expect(loadAgentConfig(dir).provider).toBe('claude')
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
})

describe('agent-config reply_delivery(回复交付的回滚开关,D3 起退休)', () => {
  it('旧盘上还写着 ⇒ 照常读出其余配置,这个键被丢掉;save 之后也不再写回去', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-config-'))
    try {
      writeFileSync(join(dir, 'agent-config.json'), JSON.stringify({ provider: 'codex', reply_delivery: { openai: 'legacy', claude: 'shadow' } }))
      const cfg = loadAgentConfig(dir)
      expect(cfg.provider).toBe('codex')
      expect('reply_delivery' in cfg).toBe(false)
      saveAgentConfig(dir, cfg)
      expect(readFileSync(join(dir, 'agent-config.json'), 'utf8')).not.toContain('reply_delivery')
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
})

describe('agent-config cli_auto_upgrade(外部 CLI 自动升级,2026-10-04)', () => {
  it('合法整块原样保留;save → load 不丢', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-config-'))
    try {
      const v = { enabled: true, check_hour: 3, per_cli: { agy: { enabled: false } } }
      writeFileSync(join(dir, 'agent-config.json'), JSON.stringify({ cli_auto_upgrade: v }))
      expect(loadAgentConfig(dir).cli_auto_upgrade).toEqual(v)
      saveAgentConfig(dir, loadAgentConfig(dir))
      expect(loadAgentConfig(dir).cli_auto_upgrade).toEqual(v)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('有坏项 ⇒ 至少保住 enabled(关掉的开关不能因为一处笔误又被打开)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-config-'))
    try {
      writeFileSync(join(dir, 'agent-config.json'), JSON.stringify({ cli_auto_upgrade: { enabled: false, check_hour: 99 } }))
      expect(loadAgentConfig(dir).cli_auto_upgrade).toEqual({ enabled: false })
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('没写 ⇒ 没有这个字段(缺省 = 开,由 core/cli-upgrade/config 补)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-config-'))
    try {
      expect(loadAgentConfig(dir).cli_auto_upgrade).toBeUndefined()
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
})

// 3e(2026-10-22):load 在文件坏了时给缺省值,save 再写回 —— 整份配置被换成缺省。现在 save 拒写;load 容忍 BOM。
describe('agent-config — unreadable / BOM files', () => {
  it('saveAgentConfig refuses to replace an unreadable file (load handed back defaults for it)', async () => {
    const { readFileSync } = await import('node:fs')
    const dir = mkdtempSync(join(tmpdir(), 'agent-config-torn-'))
    try {
      const p = join(dir, 'agent-config.json'), torn = '{"provider":"codex","model":"gpt-5'
      writeFileSync(p, torn)
      const cfg = loadAgentConfig(dir)
      expect(cfg.provider).toBe('claude')
      expect(() => saveAgentConfig(dir, { ...cfg, bot_name: 'x' })).toThrow(expect.objectContaining({ code: 'config_unreadable' }))
      expect(readFileSync(p, 'utf8')).toBe(torn)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
  it('loadAgentConfig reads a file that starts with a UTF-8 BOM (Windows PowerShell writes one)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-config-bom-'))
    try {
      writeFileSync(join(dir, 'agent-config.json'), '﻿{"provider":"codex","dangerouslySkipPermissions":false,"autoStart":true,"closeStopsDaemon":false}')
      expect(loadAgentConfig(dir).provider).toBe('codex')
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
})

it('retains validated per-endpoint model windows through strict parsing and load/save',()=>{
  const dir=mkdtempSync(join(tmpdir(),'config-window-'))
  const entry={provider:'custom-acp',address:'https://gateway.example/v1',model:'custom-model',windowTokens:65536}
  try{
    const config=parseAgentConfig({modelContextWindows:[entry]})
    expect(config.modelContextWindows).toEqual([entry])
    saveAgentConfig(dir,config)
    expect(loadAgentConfig(dir).modelContextWindows).toEqual([entry])
    for(const windowTokens of [0,8192.5,Infinity,-1])expect(()=>parseAgentConfig({modelContextWindows:[{...entry,windowTokens}]})).toThrow()
  }finally{rmSync(dir,{recursive:true,force:true})}
})

it('round-trips per-version checkup hard limits and rejects invalid limits',()=>{
  const dir=mkdtempSync(join(tmpdir(),'checkup-config-'))
  const settings={short:{maxOutputTokens:250000,maxRequests:90},full:{maxOutputTokens:800000,maxRequests:300}}
  try{
    const config=parseAgentConfig({provider:'claude',dangerouslySkipPermissions:true,autoStart:true,closeStopsDaemon:false,checkup:settings})
    saveAgentConfig(dir,config)
    expect(loadAgentConfig(dir).checkup).toEqual(settings)
    for(const value of [0,-1,1.5,Infinity])expect(()=>parseAgentConfig({...config,checkup:{short:{maxOutputTokens:value}}})).toThrow()
  }finally{rmSync(dir,{recursive:true,force:true})}
})

describe('saveAgentConfig — preserves unknown top-level keys (2026-12-06)', () => {
  const base: AgentConfig = { provider: 'claude', dangerouslySkipPermissions: true, autoStart: true, closeStopsDaemon: false }

  it('keeps keys this build does not model across load → save', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-config-unknown-'))
    try {
      const p = join(dir, 'agent-config.json')
      writeFileSync(p, JSON.stringify({ provider: 'codex', future_feature: { on: true, n: 3 }, plugin_x_token_hint: 'abc' }))
      const cfg = loadAgentConfig(dir)
      expect('future_feature' in cfg).toBe(false)
      saveAgentConfig(dir, { ...cfg, bot_name: '小希' })
      const raw = JSON.parse(readFileSync(p, 'utf8')) as Record<string, unknown>
      expect(raw.future_feature).toEqual({ on: true, n: 3 })
      expect(raw.plugin_x_token_hint).toBe('abc')
      expect(raw.provider).toBe('codex')
      expect(raw.bot_name).toBe('小希')
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('config is authoritative for known keys: absent ⇒ removed (model, *Model pins, hub_ha, continuity_sync …)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-config-known-'))
    try {
      const p = join(dir, 'agent-config.json')
      writeFileSync(p, JSON.stringify({
        provider: 'claude', model: 'claude-opus-4-7', codexModel: 'gpt-5', agyModel: 'g', openaiEvalModel: 'e',
        hub_ha: { role: 'standby', initialEpoch: 2 },
        continuity_sync: { clusterId: 'c1', target: { kind: 'dir', dirPath: '/x' } },
        yi_hands: [{ handId: 'h', authToken: 'x'.repeat(16) }], self_agent_id: 'me', keep_me: 1,
      }))
      saveAgentConfig(dir, base)
      const raw = JSON.parse(readFileSync(p, 'utf8')) as Record<string, unknown>
      for (const k of ['model', 'codexModel', 'agyModel', 'openaiEvalModel', 'hub_ha', 'continuity_sync', 'yi_hands', 'self_agent_id']) {
        expect(k in raw, k).toBe(false)
      }
      expect(raw.keep_me).toBe(1)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('a known key explicitly set to undefined (withModelForProvider clearing a pin) is removed, not preserved', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-config-undef-'))
    try {
      const p = join(dir, 'agent-config.json')
      writeFileSync(p, JSON.stringify({ ...base, claudeModel: 'opus' }))
      saveAgentConfig(dir, withModelForProvider(loadAgentConfig(dir), 'claude', undefined))
      expect('claudeModel' in (JSON.parse(readFileSync(p, 'utf8')) as Record<string, unknown>)).toBe(false)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('KNOWN_AGENT_CONFIG_KEYS covers every executor model field and the cluster keys', () => {
    for (const id of PROVIDER_IDS) {
      const field = EXECUTOR_FACTS[id].modelField
      expect(KNOWN_AGENT_CONFIG_KEYS.has(field), `${id} → ${field}`).toBe(true)
    }
    for (const k of [
      'provider', 'model', 'claudeModel', 'codexModel', 'cursorModel', 'grokModel', 'openaiModel', 'geminiModel', 'agyModel',
      'dangerouslySkipPermissions', 'autoStart', 'closeStopsDaemon', 'self_agent_id', 'knowledge_enabled', 'social_enabled',
      'mailbox_relays', 'a2a_agents', 'a2a_server', 'a2a_listen', 'yi_hub_listen', 'yi_hub_relay', 'yi_hands',
      'yi_brain', 'yi_reconnect_grace_ms', 'remote_tunnel', 'remote_relay_url', 'relay_v2_url', 'self_change', 'forward_budget',
      'continuity_sync', 'hub_ha',
    ]) expect(KNOWN_AGENT_CONFIG_KEYS.has(k), k).toBe(true)
    // Every key the zod schema knows is one save owns.
    for (const k of Object.keys(parseAgentConfig({}))) expect(KNOWN_AGENT_CONFIG_KEYS.has(k), k).toBe(true)
    expect(KNOWN_AGENT_CONFIG_KEYS.has('some_plugin_key')).toBe(false)
  })

  it('no existing file ⇒ writes config as-is', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-config-fresh-'))
    try {
      saveAgentConfig(dir, base)
      expect(JSON.parse(readFileSync(join(dir, 'agent-config.json'), 'utf8'))).toEqual(base)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
})

describe('mergeRestoredAgentConfig — machine-local keys survive a continuity restore', () => {
  const primary = {
    provider: 'codex',
    hub_ha: { role: 'primary', initialEpoch: 5 },
    continuity_sync: { clusterId: 'c1', target: { kind: 's3', endpoint: 'https://r2', bucket: 'b', accessKeyId: 'a', secretAccessKey: 's' } },
    yi_hub_listen: { host: '0.0.0.0', port: 9000 },
    yi_brain: { relay: { relayUrl: 'wss://r', hubDaemonId: 'p' }, handId: 'h1', authToken: 'x'.repeat(16) },
    self_agent_id: 'primary-bot',
    yi_hands: [{ handId: 'h2', authToken: 'y'.repeat(16) }],
    yi_hub_relay: true,
    relay_v2_url: 'wss://relay.example',
    remote_tunnel: true,
  }

  it('exports the machine-local key list', () => {
    expect([...MACHINE_LOCAL_AGENT_CONFIG_KEYS]).toEqual(['hub_ha', 'continuity_sync', 'yi_hub_listen', 'yi_brain', 'self_agent_id'])
  })

  it('null local ⇒ incoming copied as-is (fresh machine adopting the cluster)', () => {
    const out = mergeRestoredAgentConfig(null, primary)
    expect(out).toEqual(primary)
    expect(out).not.toBe(primary)
  })

  it("standby keeps its own hub_ha / continuity_sync / yi_hub_listen / yi_brain / self_agent_id; cluster-shared keys carry over", () => {
    const standby = {
      provider: 'claude',
      hub_ha: { role: 'standby', initialEpoch: 5 },
      continuity_sync: { clusterId: 'c1', target: { kind: 'dir', dirPath: '/mnt/sync' } },
      yi_hub_listen: { host: '127.0.0.1', port: 9100 },
      yi_brain: { url: 'ws://primary', handId: 'h9', authToken: 'z'.repeat(16) },
      self_agent_id: 'standby-bot',
    }
    const out = mergeRestoredAgentConfig(standby, primary)
    expect(out.hub_ha).toEqual(standby.hub_ha)
    expect(out.continuity_sync).toEqual(standby.continuity_sync)
    expect(out.yi_hub_listen).toEqual(standby.yi_hub_listen)
    expect(out.yi_brain).toEqual(standby.yi_brain)
    expect(out.self_agent_id).toBe('standby-bot')
    expect(out.provider).toBe('codex')
    expect(out.yi_hands).toEqual(primary.yi_hands)
    expect(out.yi_hub_relay).toBe(true)
    expect(out.relay_v2_url).toBe('wss://relay.example')
    expect(out.remote_tunnel).toBe(true)
  })

  it('machine-local keys absent locally are dropped from the restored config, never adopted from the primary', () => {
    const out = mergeRestoredAgentConfig({ provider: 'claude' }, primary)
    for (const k of MACHINE_LOCAL_AGENT_CONFIG_KEYS) expect(k in out, k).toBe(false)
    expect(out.yi_hands).toEqual(primary.yi_hands)
  })

  it('does not mutate its inputs', () => {
    const local = { hub_ha: { role: 'standby', initialEpoch: 1 } }
    const incoming = { ...primary }
    mergeRestoredAgentConfig(local, incoming)
    expect(incoming).toEqual(primary)
    expect(local).toEqual({ hub_ha: { role: 'standby', initialEpoch: 1 } })
  })
})
