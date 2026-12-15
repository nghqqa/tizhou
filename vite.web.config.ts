import { resolve } from 'node:path'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'
import { DEFAULT_SERVER_PORT } from './src/server/config'
import { rendererAliases, rendererDefine, stripRedundantKatexFonts } from './vite.shared'
import webPwa from './vite.pwa'

/**
 * 网页端（浏览器 / PWA / Capacitor）的独立构建配置：复用 src/renderer 的全部源码与
 * @renderer / @shared 别名，输出到 dist-web/。开发时 /api 代理到本地 Node 服务端，
 * 生产时由服务端单端口托管 dist-web/，两种模式都是同源访问。
 */
export default defineConfig({
  // 与 electron.vite.config.ts 的 renderer 段同源：同一份渲染代码、同一个入口 index.html
  root: resolve('src/renderer'),
  // 相对路径引用资源：产物可以挂在任意路径或子目录下，也能被 Capacitor 直接封装
  base: './',
  // publicDir 指向 pwa/（manifest 与图标）：只在网页端构建拷进产物，不进 Electron 包
  publicDir: resolve('src/renderer/pwa'),
  define: rendererDefine,
  plugins: [react(), stripRedundantKatexFonts(), webPwa()],
  resolve: {
    alias: rendererAliases
  },
  build: {
    outDir: resolve('dist-web'),
    emptyOutDir: true
  },
  server: {
    port: 5173,
    proxy: {
      // changeOrigin 保持 false：服务端按「Origin 与 Host 一致」判定同源，改写 Host 会被判成跨域
      '/api': {
        target: process.env.TIZHOU_SERVER_URL ?? `http://127.0.0.1:${DEFAULT_SERVER_PORT}`,
        changeOrigin: false
      }
    }
  }
})
