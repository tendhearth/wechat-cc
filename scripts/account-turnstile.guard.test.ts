import { readFileSync } from 'node:fs'
import { parse } from 'smol-toml'
import { expect, it } from 'vitest'

it('账号服务的 Turnstile 开关只能出现在顶层本地 vars', () => {
  const config = parse(readFileSync(new URL('../apps/account/wrangler.toml', import.meta.url), 'utf8'))
  const { vars, ...rest } = config
  expect(JSON.stringify(rest)).not.toContain('"TURNSTILE_DISABLED"')
  expect(vars).toMatchObject({ ACCOUNT_ORIGIN: 'http://localhost:8787' })
})
