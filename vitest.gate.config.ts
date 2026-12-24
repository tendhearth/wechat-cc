import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'
import base from './vitest.config'
import { GUARD_TESTS, HIGH_RISK_TESTS, markedGuards } from './scripts/gate-tests'

// 合并门的那一份单测(为什么只有这些见 scripts/gate-tests.ts)。别的设置跟全量那份一样。
export default defineConfig({
  ...base,
  test: {
    ...base.test,
    // 展开 base 已经带上了;再写一遍是给 scripts/test-tmp-root.test.ts 看的(它按文件文本查)。
    globalSetup: ['./scripts/test-tmp-root.ts'],
    include: [...GUARD_TESTS, ...HIGH_RISK_TESTS, ...markedGuards(dirname(fileURLToPath(import.meta.url)))],
  },
})
