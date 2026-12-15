import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { Plugin } from 'vite'

/** 桌面端（electron.vite.config.ts）与网页端（vite.web.config.ts）共用的渲染层构建片段：
 *  两端必须保持同一组路径别名、版本号常量与字体裁剪规则，避免同一份渲染代码在两处打出不同的产物 */

const packageVersion = (
  JSON.parse(readFileSync(resolve('package.json'), 'utf8')) as { version?: string }
).version

/** 构建期注入渲染层的只读常量：桌面端、Web 端与 Capacitor App 共用 */
export const rendererDefine: Record<string, string> = {
  __TIZHOU_APP_VERSION__: JSON.stringify(packageVersion ?? '0.0.0')
}

/** 与 tsconfig.web.json / vitest.config.ts 的 paths 一致 */
export const rendererAliases: Record<string, string> = {
  '@renderer': resolve('src/renderer/src'),
  '@shared': resolve('src/shared')
}

// Electron 内置 Chromium 与现代浏览器都原生支持 woff2，剔除仅用于旧浏览器的 KaTeX woff/ttf 冗余字体以缩小体积
export function stripRedundantKatexFonts(): Plugin {
  return {
    name: 'strip-redundant-katex-fonts',
    generateBundle(_options, bundle) {
      for (const fileName of Object.keys(bundle)) {
        if (/KaTeX_.*\.(woff|ttf)$/i.test(fileName)) {
          delete bundle[fileName]
        }
      }
    }
  }
}
