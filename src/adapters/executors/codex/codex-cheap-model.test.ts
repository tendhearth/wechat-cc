import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveCodexCheapModel } from './codex-cheap-model'

describe('resolveCodexCheapModel — PR F resolution chain', () => {
  let dir: string
  let cachePath: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'codex-cheap-model-test-'))
    cachePath = join(dir, 'models_cache.json')
  })
  afterEach(() => {
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* best effort */ }
  })

  it('1. env override wins over cache', () => {
    writeFileSync(cachePath, JSON.stringify({
      models: [{ slug: 'gpt-5.4-mini', visibility: 'list', supported_in_api: true, priority: 4 }],
    }))
    const got = resolveCodexCheapModel({
      cachePath,
      env: { WECHAT_CODEX_CHEAP_MODEL: 'gpt-explicit-override' },
    })
    expect(got).toBe('gpt-explicit-override')
  })

  it('2. picks -mini variant from cache when present', () => {
    writeFileSync(cachePath, JSON.stringify({
      models: [
        { slug: 'gpt-5.5',      visibility: 'list', supported_in_api: true, priority: 0 },
        { slug: 'gpt-5.4',      visibility: 'list', supported_in_api: true, priority: 2 },
        { slug: 'gpt-5.4-mini', visibility: 'list', supported_in_api: true, priority: 4 },
        { slug: 'gpt-5.2',      visibility: 'list', supported_in_api: true, priority: 10 },
      ],
    }))
    const got = resolveCodexCheapModel({ cachePath, env: {} })
    expect(got).toBe('gpt-5.4-mini')
  })

  it('3. falls back to highest-priority eligible model when no -mini', () => {
    writeFileSync(cachePath, JSON.stringify({
      models: [
        { slug: 'gpt-5.5', visibility: 'list', supported_in_api: true, priority: 0 },
        { slug: 'gpt-5.4', visibility: 'list', supported_in_api: true, priority: 2 },
        { slug: 'gpt-5.2', visibility: 'list', supported_in_api: true, priority: 10 },  // largest priority → cheapest
      ],
    }))
    const got = resolveCodexCheapModel({ cachePath, env: {} })
    expect(got).toBe('gpt-5.2')
  })

  it('skips visibility=hide entries (internal/tool-only models)', () => {
    writeFileSync(cachePath, JSON.stringify({
      models: [
        { slug: 'gpt-internal-mini', visibility: 'hide', supported_in_api: true, priority: 99 },
        { slug: 'gpt-5.5',           visibility: 'list', supported_in_api: true, priority: 0 },
      ],
    }))
    const got = resolveCodexCheapModel({ cachePath, env: {} })
    // hidden mini ignored; falls to highest-priority eligible (only gpt-5.5)
    expect(got).toBe('gpt-5.5')
  })

  it('skips supported_in_api=false entries', () => {
    writeFileSync(cachePath, JSON.stringify({
      models: [
        { slug: 'gpt-mini-api-disabled', visibility: 'list', supported_in_api: false, priority: 99 },
        { slug: 'gpt-5.5',               visibility: 'list', supported_in_api: true,  priority: 0 },
      ],
    }))
    const got = resolveCodexCheapModel({ cachePath, env: {} })
    expect(got).toBe('gpt-5.5')
  })

  it('4. returns hardcoded fallback when cache file missing', () => {
    const got = resolveCodexCheapModel({ cachePath: join(dir, 'does-not-exist.json'), env: {} })
    expect(got).toBe('gpt-5.4-mini')
  })

  it('4. returns hardcoded fallback when cache file is malformed JSON', () => {
    writeFileSync(cachePath, '{not json{')
    const got = resolveCodexCheapModel({ cachePath, env: {} })
    expect(got).toBe('gpt-5.4-mini')
  })

  it('4. returns hardcoded fallback when cache has zero eligible rows', () => {
    writeFileSync(cachePath, JSON.stringify({
      models: [
        { slug: 'internal', visibility: 'hide', supported_in_api: false, priority: 0 },
      ],
    }))
    const got = resolveCodexCheapModel({ cachePath, env: {} })
    expect(got).toBe('gpt-5.4-mini')
  })

  it('env empty string is treated as unset (falls through to cache)', () => {
    writeFileSync(cachePath, JSON.stringify({
      models: [{ slug: 'gpt-5.4-mini', visibility: 'list', supported_in_api: true, priority: 4 }],
    }))
    const got = resolveCodexCheapModel({ cachePath, env: { WECHAT_CODEX_CHEAP_MODEL: '' } })
    expect(got).toBe('gpt-5.4-mini')
  })

  describe('1b. codex 配到官方以外的端点', () => {
    const cache = () => writeFileSync(cachePath, JSON.stringify({ models: [{ slug: 'gpt-5.4-mini', visibility: 'list', supported_in_api: true, priority: 4 }] }))
    const cfg = (toml: string) => writeFileSync(join(dir, 'config.toml'), toml)
    const got = () => resolveCodexCheapModel({ cachePath, env: {}, systemDir: null })

    it('自建网关:用配置里的 model,不用官方清单里的 -mini(12-08 家里那台)', () => {
      cache(); cfg('model_provider = "llmgw"\nmodel = "DeepSeek"\n[model_providers.llmgw]\nbase_url = "https://gw.example/v1"\n')
      expect(got()).toBe('DeepSeek')
    })
    it('自建网关没写 model:不指定,交给 codex 自己的缺省', () => {
      cache(); cfg('model_provider = "llmgw"\n[model_providers.llmgw]\nbase_url = "https://gw.example/v1"\n')
      expect(got()).toBeUndefined()
    })
    it('内置 openai 但改了 openai_base_url:同样跟配置走', () => {
      cache(); cfg('model = "qwen-plus"\nopenai_base_url = "https://gw.example/v1"\n')
      expect(got()).toBe('qwen-plus')
    })
    it('官方端点(配置里写了 model 也一样):照旧挑 -mini', () => {
      cache(); cfg('model = "gpt-5.5"\n')
      expect(got()).toBe('gpt-5.4-mini')
    })
    it('配置读不准(坏 TOML):照旧挑 -mini', () => {
      cache(); cfg('model_provider = [\n')
      expect(got()).toBe('gpt-5.4-mini')
    })
    it('环境变量指定的仍然最优先', () => {
      cache(); cfg('model_provider = "llmgw"\nmodel = "DeepSeek"\n[model_providers.llmgw]\nbase_url = "https://gw.example/v1"\n')
      expect(resolveCodexCheapModel({ cachePath, env: { WECHAT_CODEX_CHEAP_MODEL: 'x' }, systemDir: null })).toBe('x')
    })
  })
})
