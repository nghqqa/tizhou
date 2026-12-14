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
})
