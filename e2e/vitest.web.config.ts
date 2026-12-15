import { defineConfig } from 'vitest/config'

// Web 端 E2E 专用配置：无头 Chromium 直连进程内起的真实服务端，覆盖多视口布局、移动端全流程与 PWA 离线。
// 与桌面 E2E（e2e/vitest.config.ts，只扫 e2e/*.test.ts）互不包含：Web 测试依赖 dist-web 产物，
// 放进桌面套件会在没跑过 build:web 的环境里失败或测到旧产物。
// 运行：npm run test:e2e:web（先 build:web 再跑；测试自身还会校验产物与源码是否一致）
export default defineConfig({
  test: {
    environment: 'node',
    include: ['e2e/web/**/*.e2e.test.ts'],
    testTimeout: 180_000,
    hookTimeout: 180_000,
    // 服务端、浏览器与临时目录都是有状态的：文件内串行，多文件也不并行
    fileParallelism: false
  }
})
