import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { activeKid, GENERATED_SECRETS, missingSecrets } from './account-generate-secrets'

const toml = readFileSync(join(import.meta.dirname, '..', 'apps', 'account', 'wrangler.toml'), 'utf8')

describe('账号服务:补齐随机生成的 secrets', () => {
  it('已有的一把都不碰,只补缺的', async () => {
    const out = await missingSecrets(['JWT_SIGNING_KEYS', 'EMAIL_CODE_SECRET', 'TURNSTILE_SECRET'], 'k1')
    expect(Object.keys(out)).toEqual(['APPLE_TOKEN_ENCRYPTION_KEY'])
    expect(await missingSecrets([...GENERATED_SECRETS], 'k1')).toEqual({})
  })
  it('Apple 加密钥是 32 字节无填充 base64url;每次不同', async () => {
    const a = (await missingSecrets([], 'k1')).APPLE_TOKEN_ENCRYPTION_KEY!
    const b = (await missingSecrets([], 'k1')).APPLE_TOKEN_ENCRYPTION_KEY!
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(Buffer.from(a, 'base64url')).toHaveLength(32)
    expect(a).not.toBe(b)
  })
  it('签名钥是一把带私钥的 Ed25519 JWK,kid 等于这个环境的 JWT_ACTIVE_KID,能签能验', async () => {
    const kid = activeKid(toml, 'production')
    const keys = JSON.parse((await missingSecrets([], kid)).JWT_SIGNING_KEYS!) as JsonWebKey[] & { kid: string }[]
    expect(keys).toHaveLength(1)
    expect(keys[0]).toMatchObject({ kty: 'OKP', crv: 'Ed25519', kid })
    expect(keys[0]!.d).toBeTruthy()
    const priv = await crypto.subtle.importKey('jwk', keys[0]!, { name: 'Ed25519' }, false, ['sign'])
    const pub = await crypto.subtle.importKey('jwk', { kty: 'OKP', crv: 'Ed25519', x: keys[0]!.x }, { name: 'Ed25519' }, false, ['verify'])
    const data = new TextEncoder().encode('tendhearth')
    expect(await crypto.subtle.verify({ name: 'Ed25519' }, pub, await crypto.subtle.sign({ name: 'Ed25519' }, priv, data), data)).toBe(true)
  })
  it('staging / production 各读各的 JWT_ACTIVE_KID', () => {
    expect(activeKid(toml, 'staging')).toMatch(/^k-/)
    expect(activeKid(toml, 'production')).toMatch(/^k-/)
    expect(activeKid(toml, 'staging')).not.toBe(activeKid(toml, 'production'))
  })
})
