import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readConfigSurface, writeConfigKey, CONFIG_SURFACE } from './config-surface'
import { loadAgentConfig } from '../lib/agent-config'
import { loadCompanionConfig } from '../lib/companion-config'

describe('config surface', () => {
  it('project memory defaults on, switches off immediately and persists', async () => {
    const key = 'companion.project_memory_into_sessions'
    expect(readConfigSurface(stateDir).find(r => r.key === key)).toMatchObject({ value: true, effect: 'immediate', writable: true })
    expect((await writeConfigKey(stateDir, key, 'false')).ok).toBe(true)
    expect(loadCompanionConfig(stateDir).project_memory_into_sessions).toBe(false)
    expect(readConfigSurface(stateDir).find(r => r.key === key)?.value).toBe(false)
  })
  let stateDir: string
  beforeEach(() => { stateDir = mkdtempSync(join(tmpdir(), 'cfg-surface-')) })
  afterEach(() => { rmSync(stateDir, { recursive: true, force: true }) })

  it('the surface never exposes dangerous keys', () => {
    const keys = CONFIG_SURFACE.map(s => s.key)
    for (const banned of ['dangerouslySkipPermissions', 'agyBin', 'knowledge_embed_script',
                          'knowledge_source_dir', 'mailbox_relays', 'dialogue_lock_hash']) {
      expect(keys).not.toContain(banned)
    }
  })

  it('readConfigSurface returns every whitelisted key with value + metadata', () => {
    const rows = readConfigSurface(stateDir)
    expect(rows.length).toBe(CONFIG_SURFACE.length)
    const model = rows.find(r => r.key === 'model')!
    expect(model.writable).toBe(true)
    expect(model.effect).toBe('immediate')
    const provider = rows.find(r => r.key === 'provider')!
    expect(provider.writable).toBe(true)           // 2026-09-09: 默认大脑让用户选(面板 / /set provider / NL)
    expect(provider.effect).toBe('daemon-restart')
    expect(typeof provider.value).toBe('string')   // defaults resolve, never undefined-crash
  })

  it('writes a string key (model) and persists it', async () => {
    const r = await writeConfigKey(stateDir, 'model', 'claude-sonnet-5')
    expect(r).toMatchObject({ ok: true, effect: 'immediate' })
    expect(loadAgentConfig(stateDir).model).toBe('claude-sonnet-5')
  })

  it('coerces booleans from on/off/true/false/开/关', async () => {
    expect((await writeConfigKey(stateDir, 'knowledge_enabled', 'on')).ok).toBe(true)
    expect(loadAgentConfig(stateDir).knowledge_enabled).toBe(true)
    expect((await writeConfigKey(stateDir, 'knowledge_enabled', '关')).ok).toBe(true)
    expect(loadAgentConfig(stateDir).knowledge_enabled).toBe(false)
    const bad = await writeConfigKey(stateDir, 'knowledge_enabled', 'maybe')
    expect(bad).toMatchObject({ ok: false, error: 'invalid_value' })
  })

  it('enum key rejects out-of-set values', async () => {
    expect((await writeConfigKey(stateDir, 'knowledge_embed_runtime', 'js')).ok).toBe(true)
    expect(loadAgentConfig(stateDir).knowledge_embed_runtime).toBe('js')
    expect(await writeConfigKey(stateDir, 'knowledge_embed_runtime', 'rust')).toMatchObject({ ok: false, error: 'invalid_value' })
  })

  it('number key (day_tz_offset_minutes): sets int, clears to null on empty, rejects non-int/out-of-range', async () => {
    // 设一个有效偏移(UTC+8 = 480)
    expect((await writeConfigKey(stateDir, 'day_tz_offset_minutes', '480')).ok).toBe(true)
    expect(loadAgentConfig(stateDir).day_tz_offset_minutes).toBe(480)
    // 清空 → null(回到跟随系统)
    expect((await writeConfigKey(stateDir, 'day_tz_offset_minutes', '')).ok).toBe(true)
    expect(loadAgentConfig(stateDir).day_tz_offset_minutes ?? null).toBe(null)
    // 非整数 / 超范围 → 拒绝
    expect(await writeConfigKey(stateDir, 'day_tz_offset_minutes', '8.5')).toMatchObject({ ok: false, error: 'invalid_value' })
    expect(await writeConfigKey(stateDir, 'day_tz_offset_minutes', '9999')).toMatchObject({ ok: false, error: 'invalid_value' })
  })

  it('companion.* keys route to the companion config store', async () => {
    const r = await writeConfigKey(stateDir, 'companion.import_local_history', 'true')
    expect(r).toMatchObject({ ok: true })
    expect(loadCompanionConfig(stateDir).import_local_history).toBe(true)
  })

  it('回合内快判独立热配置，非法 provider 被拒', async () => {
    expect((await writeConfigKey(stateDir,'turn_judge_provider','openai')).ok).toBe(true)
    expect(loadAgentConfig(stateDir).turnJudgeProvider).toBe('openai')
    expect((await writeConfigKey(stateDir,'turn_judge_provider','index')).ok).toBe(true)
    expect(loadAgentConfig(stateDir).turnJudgeProvider).toBe('index')
    expect((await writeConfigKey(stateDir,'turn_judge_provider','auto')).ok).toBe(true)
    expect(loadAgentConfig(stateDir).turnJudgeProvider).toBe('auto')
    expect((await writeConfigKey(stateDir,'turn_judge_provider','missing')).ok).toBe(false)
  })

  it('bot_name enforces the nickname rule', async () => {
    expect((await writeConfigKey(stateDir, 'bot_name', '小助手')).ok).toBe(true)
    expect(await writeConfigKey(stateDir, 'bot_name', 'x'.repeat(30))).toMatchObject({ ok: false, error: 'invalid_value' })
    expect(await writeConfigKey(stateDir, 'bot_name', 'bad!name')).toMatchObject({ ok: false, error: 'invalid_value' })
  })

  it('openaiBaseUrl must be an http(s) URL', async () => {
    expect((await writeConfigKey(stateDir, 'openaiBaseUrl', 'https://api.deepseek.com/v1')).ok).toBe(true)
    expect(await writeConfigKey(stateDir, 'openaiBaseUrl', 'file:///etc/passwd')).toMatchObject({ ok: false, error: 'invalid_value' })
  })

  it('unknown and read-only keys are refused', async () => {
    expect(await writeConfigKey(stateDir, 'dangerouslySkipPermissions', 'true')).toMatchObject({ ok: false, error: 'unknown_key' })
    // read-only example moved to companion.default_chat_id (provider became writable 2026-09-09)
    expect(await writeConfigKey(stateDir, 'companion.default_chat_id', 'x@im.wechat')).toMatchObject({ ok: false, error: 'read_only_key' })
  })

  it('successful write reports the previous value', async () => {
    await writeConfigKey(stateDir, 'model', 'a-model')
    const r = await writeConfigKey(stateDir, 'model', 'b-model')
    expect(r).toMatchObject({ ok: true, previous: 'a-model' })
  })
})

describe('cheap_eval_provider', () => {
  it('stores a provider id, and `auto` removes the field (not a literal "auto")', async () => {
    const { mkdtempSync, rmSync, readFileSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const dir = mkdtempSync(join(tmpdir(), 'cfg-cheap-'))
    try {
      expect((await writeConfigKey(dir, 'cheap_eval_provider', 'agy')).ok).toBe(true)
      expect(JSON.parse(readFileSync(join(dir, 'agent-config.json'), 'utf8')).cheapEvalProvider).toBe('agy')
      expect((await writeConfigKey(dir, 'cheap_eval_provider', 'auto')).ok).toBe(true)
      expect(JSON.parse(readFileSync(join(dir, 'agent-config.json'), 'utf8'))).not.toHaveProperty('cheapEvalProvider')
      expect((await writeConfigKey(dir, 'cheap_eval_provider', 'bogus')).ok).toBe(false)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
})

describe('「谁来做」的三样', () => {
  it('存选的那家,auto 删掉;定时和问谁只收做得了的几家', async () => {
    const { mkdtempSync, rmSync, readFileSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const dir = mkdtempSync(join(tmpdir(), 'cfg-who-'))
    const saved = () => JSON.parse(readFileSync(join(dir, 'agent-config.json'), 'utf8'))
    try {
      for (const [key, field, no] of [['task_provider', 'taskProvider', 'bogus'], ['job_provider', 'jobProvider', 'openai'], ['delegate_peer', 'delegatePeer', 'agy']] as const) {
        expect((await writeConfigKey(dir, key, 'codex')).ok).toBe(true)
        expect(saved()[field]).toBe('codex')
        expect((await writeConfigKey(dir, key, no)).ok).toBe(false)
        expect((await writeConfigKey(dir, key, 'auto')).ok).toBe(true)
        expect(saved()).not.toHaveProperty(field)
      }
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
})

describe('trusted_providers (list-shaped string key)', () => {
  it('comma list → string[]; all/empty clears; none → []; unknown ids rejected; reads back as a comma string', async () => {
    const { mkdtempSync, rmSync, readFileSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const { readConfigSurface } = await import('./config-surface')
    const dir = mkdtempSync(join(tmpdir(), 'cfg-tp-'))
    const cfg = () => JSON.parse(readFileSync(join(dir, 'agent-config.json'), 'utf8'))
    try {
      expect((await writeConfigKey(dir, 'trusted_providers', 'claude, openai')).ok).toBe(true)
      expect(cfg().trusted_providers).toEqual(['claude', 'openai'])
      expect(readConfigSurface(dir).find(r => r.key === 'trusted_providers')?.value).toBe('claude,openai')
      expect((await writeConfigKey(dir, 'trusted_providers', 'none')).ok).toBe(true)
      expect(cfg().trusted_providers).toEqual([])
      expect((await writeConfigKey(dir, 'trusted_providers', 'all')).ok).toBe(true)
      expect(cfg()).not.toHaveProperty('trusted_providers')
      expect((await writeConfigKey(dir, 'trusted_providers', 'claude,bogus')).ok).toBe(false)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
})

describe('provider (default provider) is writable', () => {
  it('accepts any known provider id, rejects unknown, and reports daemon-restart effect', async () => {
    const { mkdtempSync, rmSync, readFileSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const dir = mkdtempSync(join(tmpdir(), 'cfg-provider-'))
    try {
      const r = await writeConfigKey(dir, 'provider', 'agy')
      expect(r).toMatchObject({ ok: true, effect: 'daemon-restart' })
      expect(JSON.parse(readFileSync(join(dir, 'agent-config.json'), 'utf8')).provider).toBe('agy')
      expect((await writeConfigKey(dir, 'provider', 'bogus')).ok).toBe(false)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
})

describe('disabled_providers (这台不用哪几家)', () => {
  it('写进去、读回来、清掉;默认 provider 停不了,停用的也当不了默认', async () => {
    const { mkdtempSync, rmSync, readFileSync, writeFileSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const dir = mkdtempSync(join(tmpdir(), 'cfg-off-'))
    const cfg = () => JSON.parse(readFileSync(join(dir, 'agent-config.json'), 'utf8'))
    try {
      writeFileSync(join(dir, 'agent-config.json'), JSON.stringify({ provider: 'codex' }))
      expect(await writeConfigKey(dir, 'disabled_providers', 'claude')).toMatchObject({ ok: true, effect: 'daemon-restart' })
      expect(cfg().disabled_providers).toEqual(['claude'])
      expect(await writeConfigKey(dir, 'provider', 'claude')).toMatchObject({ ok: false, error: 'invalid_value' })
      for (const bad of ['codex', 'claude,codex', 'all', 'bogus']) expect((await writeConfigKey(dir, 'disabled_providers', bad)).ok).toBe(false)
      expect(cfg()).toMatchObject({ provider: 'codex', disabled_providers: ['claude'] })
      expect((await writeConfigKey(dir, 'disabled_providers', '')).ok).toBe(true)
      expect(cfg()).not.toHaveProperty('disabled_providers')
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
})
