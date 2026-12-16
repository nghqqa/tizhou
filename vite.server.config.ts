import { resolve } from 'node:path'
import { defineConfig } from 'vite'

/**
 * Node 服务端的构建配置：与 electron-vite 打包主进程是同一种方式（Vite SSR 构建），
 * 第三方依赖保持外置（与本仓库 dependencies 的安装方式一致），只有产物目录与入口不同。
 * 开发模式（scripts/dev-server.mjs 监听重建）与生产模式共用这一份配置。
 */
export default defineConfig({
  build: {
    outDir: resolve('dist-server'),
    emptyOutDir: true,
    target: 'node22',
    // 服务端代码保持可读并带 source map：线上排障靠的是能对回源码的调用栈
    minify: false,
    sourcemap: true,
    ssr: true,
    rollupOptions: {
      // index：HTTP 服务端；build-bank：题库发布脚本（npm run server:build-bank）
      input: {
        index: resolve('src/server/index.ts'),
        'build-bank': resolve('src/server/build-bank.ts'),
        'pack-public-bank': resolve('src/server/pack-public-bank.ts')
      },
      output: {
        format: 'es',
        entryFileNames: '[name].js',
        chunkFileNames: '[name]-[hash].js'
      }
    }
  }
})
