import { TASK_CACHE_GLOBS } from '../../scripts/task-cache-paths'
import { configDefaults, defineConfig } from 'vitest/config'
export default defineConfig({ test: {
    // 每次运行一个专用临时根目录,跑完整个删掉(scripts/test-tmp-root.ts)。
    globalSetup: ['../../scripts/test-tmp-root.ts'],
    exclude: [...configDefaults.exclude, ...TASK_CACHE_GLOBS], include: ['src/**/*.test.ts', 'plugins/**/*.test.ts', 'scripts/**/*.test.ts'], environment: 'node' } })
