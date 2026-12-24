import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'
import base from './vitest.config'
import { GUARD_TESTS, HIGH_RISK_TESTS, markedGuards } from './scripts/gate-tests'

// 合并门的那一份单测(为什么只有这些见 scripts/gate-tests.ts)。别的设置跟全量那份一样。
export default defineConfig({
  ...base,
  test: { ...base.test, include: [...GUARD_TESTS, ...HIGH_RISK_TESTS, ...markedGuards(dirname(fileURLToPath(import.meta.url)))] },
})
