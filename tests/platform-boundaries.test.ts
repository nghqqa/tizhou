// 跨端边界守卫：渲染层只允许 transport 访问桌面桥接，主进程里 Electron 依赖收敛在一份
// 明确的桌面宿主清单内。清单之外任何文件新引入 electron 或 window.workbench 都会让这里变红，
// 迫使改动者先确认该能力是否应该暴露到服务端或网页端。
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function listSourceFiles(relativeDir: string): string[] {
  return readdirSync(join(repoRoot, relativeDir), { recursive: true })
    .map((entry) => join(relativeDir, String(entry)).split(sep).join('/'))
    .filter((path) => /\.tsx?$/.test(path) && !path.endsWith('.d.ts'))
}

function readSource(path: string): string {
  return readFileSync(join(repoRoot, path), 'utf8')
}

function importingElectron(path: string): boolean {
  return /(?:from\s+|import\s*\(\s*|require\s*\(\s*)['"]electron['"]/.test(readSource(path))
}

/** 唯一允许出现 window.workbench 的渲染层文件 */
const RENDERER_BRIDGE_FILES = [
  'src/renderer/src/transport/electron-transport.ts',
  'src/renderer/src/transport/index.ts'
]

/** 主进程中允许依赖 Electron 的文件：入口装配、IPC 宿主、系统对话框与桌面专属服务 */
const MAIN_ELECTRON_FILES = [
  'src/main/desktop/electron-safe-storage-cipher.ts',
  'src/main/index.ts',
  'src/main/ipc/desktop-handlers.ts',
  'src/main/ipc/index.ts',
  'src/main/ipc/system-handlers.ts',
  'src/main/ipc/types.ts',
  'src/main/services/integrations.ts',
  'src/main/services/pdf-export.ts'
]

describe('渲染层与桌面桥接的边界', () => {
  const rendererFiles = listSourceFiles('src/renderer/src')

  it('window.workbench 只出现在 transport 内', () => {
    const offenders = rendererFiles.filter((path) => readSource(path).includes('window.workbench'))
    expect(offenders.sort()).toEqual(RENDERER_BRIDGE_FILES)
  })

  it('渲染层不直接引用 electron', () => {
    const offenders = rendererFiles.filter(importingElectron)
    expect(offenders).toEqual([])
  })
})

describe('主进程与 Electron 的边界', () => {
  it('业务服务中只剩 Obsidian 联动与 PDF 导出依赖 Electron', () => {
    const offenders = listSourceFiles('src/main/services')
      .filter(importingElectron)
      .map((path) => relative('src/main/services', path).split(sep).join('/'))
      .sort()
    expect(offenders).toEqual(['integrations.ts', 'pdf-export.ts'])
  })

  it('AI 服务不再依赖 Electron', () => {
    expect(importingElectron('src/main/services/ai.ts')).toBe(false)
    expect(readSource('src/main/services/ai.ts').includes('safeStorage')).toBe(false)
  })

  it('主进程所有 Electron 依赖都在桌面宿主清单内', () => {
    const offenders = listSourceFiles('src/main').filter(importingElectron).sort()
    expect(offenders).toEqual(MAIN_ELECTRON_FILES)
  })
})

describe('共享层', () => {
  it('shared 目录不依赖任何运行环境', () => {
    const offenders = listSourceFiles('src/shared').filter(
      (path) => importingElectron(path) || /from\s+['"]node:/.test(readSource(path))
    )
    expect(offenders).toEqual([])
  })

  it('渲染层只经 @shared 别名使用共享代码，不直接引用主进程或服务端源码', () => {
    const offenders = listSourceFiles('src/renderer/src').filter((path) =>
      /from\s+['"][^'"]*(\/main\/|src\/main|\/server\/|src\/server)/.test(readSource(path))
    )
    expect(offenders).toEqual([])
  })
})

describe('Node 服务端的边界', () => {
  const serverFiles = listSourceFiles('src/server')

  it('服务端目录存在且不依赖 electron', () => {
    expect(serverFiles.length).toBeGreaterThan(5)
    expect(serverFiles.filter(importingElectron)).toEqual([])
  })

  it('服务端只从主进程复用纯业务模块，不加载任何桌面宿主专属服务', () => {
    // 允许清单之外一律拒绝：对话框与窗口（desktop/system/builder handlers、ipc/index）、
    // 本机文件操作（integrations、migration、pdf-export）、Python/OCR（knowledge-builder、pip-mirror、
    // python-runtime）、更新器等只要出现在服务端导入里，这里立刻变红
    const allowedMainImports = [
      'ipc/exam-handlers',
      'ipc/insights-ai-handlers',
      'ipc/settings-handlers',
      'ipc/study-handlers',
      'ipc/types',
      'ipc/vault-handlers',
      'services/ai',
      'services/agent-runtime',
      'services/bank/assets',
      'services/bank/catalog',
      'services/database',
      'services/db/mappers',
      'services/db/migrations',
      'services/db/system-repo',
      'services/secret-cipher',
      'services/study',
      'services/vault',
      'utils/common',
      'utils/tar-gzip'
    ]
    const offenders = serverFiles.filter((path) => {
      const imported = [...readSource(path).matchAll(/from\s+['"]([^'"]*main\/[^'"]*)['"]/g)].map(
        (match) => match[1]!
      )
      return imported.some(
        (specifier) => !allowedMainImports.some((allowed) => specifier.endsWith(`/${allowed}`))
      )
    })
    expect(offenders).toEqual([])
  })

  it('主进程任何源码文件不得导入服务端源码', () => {
    const serverRoot = join(repoRoot, 'src/server')
    const importPattern = /(?:(?:from|import)\s+|import\s*\(\s*|require\s*\(\s*)['"]([^'"]+)['"]/g
    const offenders = listSourceFiles('src/main').filter((path) => {
      const source = readSource(path)
      const fileDir = dirname(join(repoRoot, path))
      return [...source.matchAll(importPattern)].some((match) => {
        const specifier = match[1]!
        if (specifier.startsWith('.')) {
          const target = resolve(fileDir, specifier)
          return target === serverRoot || target.startsWith(`${serverRoot}${sep}`)
        }
        return /(?:^|\/)src\/server(?:\/|$)/.test(specifier)
      })
    })
    expect(offenders).toEqual([])
  })
})

/** 把 tsconfig include 里的极简 glob（只用到 ** 与 *）转成正则 */
function globToRegExp(pattern: string): RegExp {
  const segments = pattern.split('/')
  const source = segments
    .map((segment, index) => {
      const isLast = index === segments.length - 1
      if (segment === '**') {
        // `**/` 可匹配零层或多层目录：由它自己负责斜杠，不再与段间分隔符重复
        return isLast ? '.*' : '(?:.+/)?'
      }
      // 先转义字面量再替换通配符，否则会把刚插入的 [^/]* 当成需要转义的字符
      const literal = segment.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*')
      return isLast ? literal : `${literal}/`
    })
    .join('')
  return new RegExp(`^${source}$`)
}

describe('类型检查覆盖', () => {
  it('src 下每个源文件都落在某个 tsconfig 的 include 里，新增目录不会被静默漏检', () => {
    const includes = ['tsconfig.node.json', 'tsconfig.web.json'].flatMap((config) => {
      const parsed = JSON.parse(readSource(config).replace(/^\uFEFF/, '')) as { include?: string[] }
      return parsed.include ?? []
    })
    const patterns = includes.map(globToRegExp)
    const uncovered = listSourceFiles('src').filter(
      (path) => !patterns.some((pattern) => pattern.test(path))
    )
    expect(uncovered).toEqual([])
  })

  it('根目录的全部 vite 配置都纳入 Node 工程类型检查', () => {
    const nodeConfig = JSON.parse(readSource('tsconfig.node.json').replace(/^\uFEFF/, '')) as {
      include?: string[]
    }
    const viteConfigs = readdirSync(repoRoot)
      .filter((name) => /^(electron\.)?vite(\.[a-z]+)?\.config\.ts$|^vite\.shared\.ts$/.test(name))
      .sort()
    expect(viteConfigs.length).toBeGreaterThanOrEqual(4)
    for (const config of viteConfigs) expect(nodeConfig.include, config).toContain(config)
  })
})
