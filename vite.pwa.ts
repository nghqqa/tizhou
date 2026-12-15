import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import type { Plugin } from 'vite'

/** 网页端 PWA 构建插件：只在 vite.web.config.ts 使用。
 *  Electron 与网页端共用同一份 index.html，因此 PWA 的 <link>/<meta> 与 CSP 放宽
 *  只能在 web 构建期注入，不能写死进源文件（桌面端的 HTML 与 CSP 必须保持原样）。
 *  另产出 sw.js 与 build-info.json：sw.js 源码模板在 src/renderer/pwa-sw/（不在 publicDir 下，
 *  publicDir 的文件会被原样拷贝、占位符不会被替换）。 */

// index.html 里的 CSP 原文：离线题包图片走 blob: 地址、打印预览回退走 blob: iframe，
// 桌面端 CSP 会拦下这两者，web 构建时精确替换为放宽后的版本，替换不到直接抛错让构建失败
const CSP_ORIGINAL =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self' http://localhost:* http://127.0.0.1:* ws://localhost:* ws://127.0.0.1:*"

/** 从 VITE_API_BASE_URL 提取可加入 CSP 的 http(s) origin；相对路径或非法值返回 undefined */
export function resolveApiOrigin(apiBaseUrl?: string): string | undefined {
  const trimmed = apiBaseUrl?.trim()
  if (!trimmed) return undefined
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined
    return parsed.origin
  } catch {
    return undefined
  }
}

/** 构造网页端 / Capacitor App 的 CSP：
 *  1. 放宽 img-src（blob: 离线题图）与 frame-src（blob: 打印预览）；
 *  2. 若配置了外部 VITE_API_BASE_URL，自动把该后端 origin 加入 img-src 与 connect-src，
 *     避免 App 或分域名部署时 API / SSE / 题图被 CSP 拦截 */
export function buildWebCsp(apiBaseUrl?: string, options?: { allowLocalDev?: boolean }): string {
  const apiOrigin = resolveApiOrigin(apiBaseUrl)
  const imgSources = ["'self'", 'data:', 'blob:']
  const connectSources = options?.allowLocalDev
    ? ["'self'", 'http://localhost:*', 'http://127.0.0.1:*', 'ws://localhost:*', 'ws://127.0.0.1:*']
    : ["'self'"]
  if (apiOrigin) {
    if (!imgSources.includes(apiOrigin)) imgSources.push(apiOrigin)
    if (!connectSources.includes(apiOrigin)) connectSources.push(apiOrigin)
  }
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    `img-src ${imgSources.join(' ')}`,
    "font-src 'self' data:",
    "frame-src 'self' blob:",
    `connect-src ${connectSources.join(' ')}`
  ].join('; ')
}

/** 参与网页端源码哈希的目录与根目录文件：内容变化即换 SW 版本，按内容而非 mtime，
 *  git checkout / 重新克隆不会造成误报 */
const WEB_SOURCE_DIRS = ['src/renderer', 'src/shared']
const WEB_SOURCE_FILES = [
  'vite.web.config.ts',
  'vite.shared.ts',
  'vite.pwa.ts',
  'tsconfig.web.json',
  'package.json'
]

function collectSourceFiles(dir: string, out: string[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    // node_modules 只可能出现在异常嵌套里，防御性跳过
    if (entry.name === 'node_modules') continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) collectSourceFiles(full, out)
    else if (entry.isFile()) out.push(full)
  }
}

/** 网页端全部源码（渲染层 + 共享层 + 构建配置）的内容哈希：SW 版本与 build-info 都取自它。
 *  必须同步实现：服务端测试里也会调用它 */
export function computeWebSourceHash(): string {
  const files: string[] = []
  for (const dir of WEB_SOURCE_DIRS) collectSourceFiles(resolve(dir), files)
  for (const name of WEB_SOURCE_FILES) files.push(resolve(name))
  const entries = files.map((file) => {
    const key = relative(resolve('.'), file).split(sep).join('/')
    return `${key}\n${readFileSync(file, 'utf8')}`
  })
  entries.sort()
  return createHash('sha256').update(entries.join('\n'), 'utf8').digest('hex')
}

/** 注入 PWA 元数据并放宽 CSP：manifest / apple 触屏图标 / favicon / iOS 站点行为 /
 *  一深一浅两条 theme-color（运行时由 services/theme-color.ts 再按当前主题改写） */
function transformWebIndexHtml(html: string, apiBaseUrl?: string, allowLocalDev = false): string {
  if (!html.includes(CSP_ORIGINAL)) {
    throw new Error(
      'index.html 里的 CSP 与 vite.pwa.ts 期望的原文不一致：请同步更新 CSP_ORIGINAL/buildWebCsp，避免 CSP 放宽静默失效'
    )
  }
  return html.replace(CSP_ORIGINAL, buildWebCsp(apiBaseUrl, { allowLocalDev }))
}

export default function webPwa(): Plugin {
  let apiBaseUrl: string | undefined = process.env.VITE_API_BASE_URL
  let allowLocalDev = false
  return {
    name: 'tizhou-web-pwa',
    configResolved(config) {
      const fromViteEnv = (config.env as Record<string, string | undefined>).VITE_API_BASE_URL
      apiBaseUrl = fromViteEnv ?? process.env.VITE_API_BASE_URL
      allowLocalDev = config.command === 'serve'
    },
    transformIndexHtml(html) {
      const tags = [
        {
          tag: 'link',
          attrs: { rel: 'manifest', href: './manifest.webmanifest' },
          injectTo: 'head' as const
        },
        {
          tag: 'link',
          attrs: { rel: 'apple-touch-icon', href: './icons/apple-touch-icon.png' },
          injectTo: 'head' as const
        },
        {
          tag: 'link',
          attrs: { rel: 'icon', type: 'image/png', sizes: '32x32', href: './icons/favicon-32.png' },
          injectTo: 'head' as const
        },
        {
          tag: 'meta',
          attrs: { name: 'apple-mobile-web-app-capable', content: 'yes' },
          injectTo: 'head' as const
        },
        {
          tag: 'meta',
          attrs: { name: 'apple-mobile-web-app-status-bar-style', content: 'black-translucent' },
          injectTo: 'head' as const
        },
        {
          tag: 'meta',
          attrs: { name: 'apple-mobile-web-app-title', content: '题舟' },
          injectTo: 'head' as const
        },
        {
          tag: 'meta',
          attrs: { name: 'format-detection', content: 'telephone=no' },
          injectTo: 'head' as const
        },
        {
          tag: 'meta',
          attrs: {
            name: 'theme-color',
            media: '(prefers-color-scheme: dark)',
            content: '#151412'
          },
          injectTo: 'head' as const
        },
        {
          tag: 'meta',
          attrs: { name: 'theme-color', content: '#f5f1e8' },
          injectTo: 'head' as const
        }
      ]
      return { html: transformWebIndexHtml(html, apiBaseUrl, allowLocalDev), tags }
    },
    generateBundle(_options, bundle) {
      // 预缓存清单：入口页、manifest、本次产物的全部 js/css 与图标（publicDir 的文件不进 bundle，从磁盘列）
      const precache = new Set<string>(['./index.html', './manifest.webmanifest'])
      for (const fileName of Object.keys(bundle)) {
        if (fileName.endsWith('.js') || fileName.endsWith('.css')) precache.add(`./${fileName}`)
      }
      const iconsDir = resolve('src/renderer/pwa/icons')
      for (const name of readdirSync(iconsDir)) precache.add(`./icons/${name}`)
      const list = [...precache].sort()

      const sourceHash = computeWebSourceHash()
      const template = readFileSync(resolve('src/renderer/pwa-sw/sw.js'), 'utf8')
      for (const placeholder of ['__TZ_PRECACHE__', '__TZ_SW_VERSION__']) {
        if (!template.includes(placeholder)) {
          throw new Error(`sw.js 模板缺少占位符 ${placeholder}，请核对 src/renderer/pwa-sw/sw.js`)
        }
      }
      // replaceAll 而非 replace：占位符若在模板注释等处多次出现，必须全部替换干净
      const swSource = template
        .replaceAll('__TZ_PRECACHE__', JSON.stringify(list))
        .replaceAll('__TZ_SW_VERSION__', sourceHash.slice(0, 12))
      this.emitFile({ type: 'asset', fileName: 'sw.js', source: swSource })

      const version = (
        JSON.parse(readFileSync(resolve('package.json'), 'utf8')) as {
          version: string
        }
      ).version
      const buildInfo = `${JSON.stringify(
        { sourceHash, builtAt: new Date().toISOString(), version },
        null,
        2
      )}\n`
      this.emitFile({ type: 'asset', fileName: 'build-info.json', source: buildInfo })
    }
  }
}
