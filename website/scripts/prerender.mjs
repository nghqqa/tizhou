// 构建后静态预渲染：把首页完整语义 HTML 注入 dist/index.html，让搜索引擎与未启用 JS 的抓取器都能直接读到标题、功能与下载入口
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'
import { createElement } from 'react'
import { renderToString } from 'react-dom/server'

const here = dirname(fileURLToPath(import.meta.url))
const root = dirname(here)
const distHtmlPath = join(root, 'dist', 'index.html')

const server = await createServer({
  root,
  logLevel: 'error',
  server: { middlewareMode: true },
  appType: 'custom'
})

try {
  const mod = await server.ssrLoadModule('/src/App.tsx')
  const html = renderToString(createElement(mod.App))
  const template = readFileSync(distHtmlPath, 'utf8')
  if (!template.includes('<!--PRERENDER-->')) {
    throw new Error('[prerender] dist/index.html 缺少 <!--PRERENDER--> 占位符')
  }
  const finalHtml = template.replace('<!--PRERENDER-->', html)
  writeFileSync(distHtmlPath, finalHtml, 'utf8')
  console.log(`[prerender] 已注入首页语义 HTML（${Buffer.byteLength(html, 'utf8')} 字节）`)
} finally {
  await server.close()
}
