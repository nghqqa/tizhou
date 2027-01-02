// 跨端边界守卫：渲染层只允许 transport 访问桌面桥接，主进程里 Electron 依赖收敛在一份
// 明确的桌面宿主清单内。清单之外任何文件新引入 electron 或 window.workbench 都会让这里变红，
// 迫使改动者先确认该能力是否应该暴露到服务端或网页端。
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { APP_ROUTES, isRegisteredAppRoute } from '../src/shared/routes'
import { LOCAL_STORAGE_REGISTRY } from '../src/renderer/src/services/storage-keys'
import { groups as navGroups } from '../src/renderer/src/nav-items'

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

  it('localStorage 键全部收口在 storage-keys.ts 注册表中，禁止业务代码裸写 tizhou:/tizhou. 键字面量', () => {
    // 非 localStorage 用途的例外白名单：
    // - storage-keys.ts：唯一注册表
    // - pwa.ts：sessionStorage 重载防循环键
    // - ReadingTypographyControl.tsx：同标签页 CustomEvent 事件名
    // - offline-store.ts：URL 解析用哑基址 http://tizhou.invalid
    const allowedLiteralFiles = new Set([
      'src/renderer/src/services/storage-keys.ts',
      'src/renderer/src/services/pwa.ts',
      'src/renderer/src/components/ReadingTypographyControl.tsx',
      'src/renderer/src/services/offline-store.ts'
    ])
    const literalPattern = /['"]tizhou[:.][^'"]+['"]/
    const offenders = rendererFiles.filter(
      (path) => !allowedLiteralFiles.has(path) && literalPattern.test(readSource(path))
    )
    expect(offenders).toEqual([])

    const specs = Object.values(LOCAL_STORAGE_REGISTRY)
    const keys = specs.map((spec) => spec.key)
    expect(new Set(keys).size).toBe(keys.length)
    for (const spec of specs) {
      expect(['account', 'device']).toContain(spec.scope)
      expect(['exact', 'prefix']).toContain(spec.match)
      if (spec.match === 'prefix') {
        expect(spec.key.endsWith(':')).toBe(true)
      }
    }
  })

  it('前端路由统一登记在 APP_ROUTES，App.tsx 挂载与所有 navigate/to 跳转目标不得出现未注册死路由', () => {
    const appSource = readSource('src/renderer/src/App.tsx')
    const mountedRouteKeys = [...appSource.matchAll(/<Route[\s\S]*?path=\{APP_ROUTES\.(\w+)\}/g)]
      .map((match) => match[1]!)
      .sort()
    expect(mountedRouteKeys).toEqual(Object.keys(APP_ROUTES).sort())

    // App.tsx 不允许再新增未登记到 APP_ROUTES 的字符串路由（通配 * 除外）
    const literalRoutePaths = [...appSource.matchAll(/<Route[\s\S]*?path="([^"]+)"/g)]
      .map((match) => match[1]!)
      .filter((path) => path !== '*')
    expect(literalRoutePaths).toEqual([])

    // 导航分组每项路由都必须在注册表中
    for (const group of navGroups) {
      for (const item of group.items) {
        expect(isRegisteredAppRoute(item.path), item.path).toBe(true)
      }
    }

    // 扫描全部渲染层静态/模板跳转目标（navigate('...'), to="...", to={`...`}），阻断拼写漂移与死路由
    const navPattern = /(?:navigate\(\s*|to=\s*(?:\{\s*)?)(?:'(\/[^']*)'|"(\/[^"]*)"|`(\/[^`]*)`)/g
    const invalidTargets: string[] = []
    for (const filePath of rendererFiles) {
      const source = readSource(filePath)
      for (const match of source.matchAll(navPattern)) {
        const raw = match[1] ?? match[2] ?? match[3] ?? ''
        // 模板字面量中的动态段归一化为占位符再做注册表校验
        const normalized = raw.replace(/\$\{[^}]+\}/g, 'param')
        if (!isRegisteredAppRoute(normalized)) {
          invalidTargets.push(`${filePath}: ${raw}`)
        }
      }
    }
    expect(invalidTargets).toEqual([])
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

/**
 * 文件体量棘轮守卫（File-Size Ratchet Guard）：
 * - 新增源文件一律不得超过 DEFAULT_MAX_SOURCE_LINES（600 行），避免长期迭代再次养出巨石文件；
 * - 存量历史大文件登记在 LEGACY_FILE_LINE_CEILINGS 中，只准下降、禁止上涨；
 * - 存量文件一旦重构瘦身到 <= 600 行，必须从豁免表中移除，永久锁入 600 行红线内。
 */
const DEFAULT_MAX_SOURCE_LINES = 600

const LEGACY_FILE_LINE_CEILINGS: Readonly<Record<string, number>> = {
  'src/renderer/src/pages/practice/Trainer.tsx': 1285,
  'src/main/services/knowledge-builder/job-stages.ts': 1268,
  'src/main/services/vault.ts': 1163,
  'src/renderer/src/components/ScratchpadDrawer.tsx': 1128,
  'src/renderer/src/App.tsx': 1108,
  'src/shared/shenlun.ts': 1103,
  'src/server/http-server.ts': 1096,
  'src/main/services/knowledge-builder.ts': 1031,
  'src/renderer/src/pages/ai/AiAssistantPage.tsx': 1027,
  'src/main/services/public-bank-import.ts': 1005,
  'src/main/services/agent-tools.ts': 1001,
  'src/renderer/src/transport/http-transport.ts': 971,
  'src/main/services/ai.ts': 953,
  'src/renderer/src/pages/ExamResultPage.tsx': 951,
  'src/main/services/db/study-repo.ts': 945,
  'src/server/build-bank.ts': 922,
  'src/main/services/study.ts': 916,
  'src/renderer/src/pages/exam/ExamRunPage.tsx': 916,
  'src/renderer/src/pages/shenlun/ShenlunSolutionPage.tsx': 909,
  'src/main/services/shenlun-eval-parser.ts': 893,
  'src/renderer/src/pages/knowledge-builder/KnowledgeBuilderPage.tsx': 884,
  'src/main/utils/tar-gzip.ts': 883,
  'src/main/services/knowledge-builder/engine-manager.ts': 865,
  'src/renderer/src/pages/settings/SettingsPage.tsx': 856,
  'src/main/services/database.ts': 852,
  'src/renderer/src/pages/DashboardPage.tsx': 842,
  'src/renderer/src/services/offline-store.ts': 842,
  'src/shared/shenlun-rubric.ts': 840,
  'src/main/services/graphic-import.ts': 822,
  'src/main/services/question-import/objective.ts': 761,
  'src/shared/study-methods.ts': 741,
  'src/renderer/src/platform/capacitor-bridge.ts': 730,
  'src/main/services/shenlun-paper-import.ts': 727,
  'src/main/services/db/question-query-repo.ts': 720,
  'src/shared/library-export.ts': 660,
  'src/main/services/db/vault-repo.ts': 642,
  'src/renderer/src/components/HighlightableMaterial.tsx': 641,
  'src/main/services/knowledge-builder/markdown-helpers.ts': 634,
  'src/renderer/src/pages/practice/QuestionLibraryView.tsx': 622,
  'src/renderer/src/pages/KnowledgePages.tsx': 621,
  'src/main/services/migration.ts': 604
}

function countSourceLines(path: string): number {
  const text = readSource(path)
  if (!text) return 0
  return text.replace(/\r?\n$/, '').split(/\r?\n/).length
}

describe('文件体量棘轮守卫', () => {
  const allSrcFiles = listSourceFiles('src')
  const fileSet = new Set(allSrcFiles)

  it('新增文件不超过 600 行，存量豁免文件只准下降、禁止膨胀', () => {
    const violations: string[] = []
    for (const filePath of allSrcFiles) {
      const lines = countSourceLines(filePath)
      const ceiling = LEGACY_FILE_LINE_CEILINGS[filePath] ?? DEFAULT_MAX_SOURCE_LINES
      if (lines > ceiling) {
        violations.push(`${filePath}: ${lines} 行（上限 ${ceiling} 行）`)
      }
    }
    expect(violations).toEqual([])
  })

  it('存量豁免清单不含已删除文件或已降到 600 行以内的僵尸条目', () => {
    const stale: string[] = []
    for (const [filePath, ceiling] of Object.entries(LEGACY_FILE_LINE_CEILINGS)) {
      if (!fileSet.has(filePath)) {
        stale.push(`${filePath}: 文件已不存在，请从豁免清单移除`)
        continue
      }
      const lines = countSourceLines(filePath)
      if (lines <= DEFAULT_MAX_SOURCE_LINES) {
        stale.push(
          `${filePath}: 当前 ${lines} 行（<= ${DEFAULT_MAX_SOURCE_LINES}，原上限 ${ceiling}），请移出豁免清单`
        )
      }
    }
    expect(stale).toEqual([])
  })

  it('部署脚本不硬编码公网 IP 或私有密钥，统一经未提交的 .env.deploy 注入', () => {
    const deployScripts = ['scripts/deploy-server.sh', 'website/deploy/deploy.sh']
    const publicIpv4Pattern =
      /\b(?!127\.0\.0\.1\b|0\.0\.0\.0\b|10\.\d+\.\d+\.\d+\b|192\.168\.\d+\.\d+\b)(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}\b/
    for (const scriptPath of deployScripts) {
      const source = readSource(scriptPath)
      expect(publicIpv4Pattern.test(source), scriptPath).toBe(false)
      expect(source, scriptPath).toContain('.env.deploy')
    }
  })
})
