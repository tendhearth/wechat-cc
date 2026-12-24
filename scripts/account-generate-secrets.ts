/**
 * 账号服务里「随机生成就行」的三把 Worker secrets:缺哪把补哪把,已有的一把都不碰(换钥要先迁移,见
 * docs/maintainer/account.md 的 secrets 表)。由 .github/workflows/account.yml 的 generate-secrets 动作调用:
 * 值只写进一个 0600 的临时 JSON 交给 `wrangler secret bulk`,不打印、不进日志。
 * 外部服务商发的(TURNSTILE_SECRET、GOOGLE_CLIENT_SECRET、APPLE_PRIVATE_KEY、RESEND_API_KEY)不在这里,只能主人去拿。
 *
 * 用法:bun scripts/account-generate-secrets.ts <staging|production> <已有 secret 名,逗号分隔> <输出文件>
 * 标准输出只列出补了哪些名字;一把都不缺就不建输出文件。
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const GENERATED_SECRETS = ['APPLE_TOKEN_ENCRYPTION_KEY', 'EMAIL_CODE_SECRET', 'JWT_SIGNING_KEYS'] as const
type Generated = typeof GENERATED_SECRETS[number]

const b64u = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url')

/** wrangler.toml 里这个环境的 JWT_ACTIVE_KID:签名私钥的 kid 必须等于它,否则 Worker 启动就报 signing_keys_invalid。 */
export function activeKid(toml: string, target: 'staging' | 'production'): string {
  const env = (Bun.TOML.parse(toml) as { env?: Record<string, { vars?: { JWT_ACTIVE_KID?: unknown } }> }).env?.[target]
  const kid = env?.vars?.JWT_ACTIVE_KID
  if (typeof kid !== 'string' || kid === '') throw new Error(`wrangler.toml 的 env.${target}.vars 没有 JWT_ACTIVE_KID`)
  return kid
}

async function generate(name: Generated, kid: string): Promise<string> {
  if (name === 'APPLE_TOKEN_ENCRYPTION_KEY') return b64u(crypto.getRandomValues(new Uint8Array(32)))
  if (name === 'EMAIL_CODE_SECRET') return b64u(crypto.getRandomValues(new Uint8Array(32)))
  const pair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']) as CryptoKeyPair
  const { x, d } = await crypto.subtle.exportKey('jwk', pair.privateKey)
  return JSON.stringify([{ kty: 'OKP', crv: 'Ed25519', x, d, kid }])
}

/** 只生成缺的;返回要写入的 { 名字: 值 }。 */
export async function missingSecrets(have: readonly string[], kid: string): Promise<Partial<Record<Generated, string>>> {
  const out: Partial<Record<Generated, string>> = {}
  for (const name of GENERATED_SECRETS) if (!have.includes(name)) out[name] = await generate(name, kid)
  return out
}

if (import.meta.main) {
  const [target, haveArg, outFile] = process.argv.slice(2)
  if ((target !== 'staging' && target !== 'production') || haveArg === undefined || !outFile) {
    console.error('用法:bun scripts/account-generate-secrets.ts <staging|production> <已有名字,逗号分隔> <输出文件>'); process.exit(2)
  }
  const kid = activeKid(readFileSync(join(import.meta.dir, '..', 'apps', 'account', 'wrangler.toml'), 'utf8'), target)
  const secrets = await missingSecrets(haveArg.split(',').filter(Boolean), kid)
  const names = Object.keys(secrets)
  // 没有要补的就不建文件:调用方用「文件在不在」判断,不用读里面的值。
  if (names.length) writeFileSync(outFile, JSON.stringify(secrets), { mode: 0o600 })
  console.log(names.length ? `要补(${target}):${names.join(' ')}` : `随机生成的 secrets 都已经有了(${target}),不改`)
}
