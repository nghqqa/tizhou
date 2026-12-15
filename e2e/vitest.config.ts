import { defineConfig } from 'vitest/config'

// 桌面 UI E2E 专用配置：与单元测试（tests/**/*.test.ts）完全隔离，不进入 npm test。
// 只扫 e2e/ 顶层的测试文件：网页端 E2E 在 e2e/web/ 下，有自己的配置（e2e/vitest.web.config.ts），
// 因为它依赖 dist-web 产物，不能被这里的递归 glob 顺带扫进来。
// 运行：npm run test:e2e
export default defineConfig({
  test: {
    environment: 'node',
    include: ['e2e/*.e2e.test.ts', 'e2e/*.unit.test.ts'],
    testTimeout: 180_000,
    hookTimeout: 180_000,
    // Electron 实例有状态，文件内串行、多文件也不并行
    fileParallelism: false
  }
})
