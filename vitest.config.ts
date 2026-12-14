import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  // 与 electron.vite.config.ts / tsconfig.web.json 的路径别名一致：
  // 渲染层模块（如 transport）在单测中可直接导入
  resolve: {
    alias: {
      '@shared': resolve('src/shared'),
      '@renderer': resolve('src/renderer/src')
    }
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    coverage: { reporter: ['text', 'html'] },
    // 仓库级默认 5s/10s 钩子超时在 GitHub 慢速 runner 上会让重初始化钩子
    // （如 VaultService.ensureBuiltinVault 建内建库）偶发超时误报，全局放宽
    hookTimeout: 60_000,
    testTimeout: 60_000
  }
})
