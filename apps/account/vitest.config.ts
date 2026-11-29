import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin'
import { defineConfig } from 'vitest/config'
import { TASK_CACHE_GLOBS } from '../../scripts/task-cache-paths'

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: './wrangler.toml' },
      miniflare: {
        bindings: {
          ACCOUNT_ORIGIN: 'https://account.test',
          MIGRATIONS: await readD1Migrations('./migrations'),
        },
        ratelimits: { IP_LIMIT: { namespace_id: '9901', simple: { limit: 3, period: 10 } } },
      },
    }),
  ],
  test: { testTimeout: 20_000, include: ['test/**/*.test.ts'], exclude: TASK_CACHE_GLOBS },
})
