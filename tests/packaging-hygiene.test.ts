import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = resolve(import.meta.dirname, '..')

describe('桌面端打包卫生与 NSIS 升级前置清理约束', () => {
  it('Capacitor 移动端插件不应放在桌面运行时 dependencies 中', () => {
    const pkg = JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>
      devDependencies?: Record<string, string>
      build?: { files?: string[] }
    }
    const prodDeps = Object.keys(pkg.dependencies ?? {})
    const devDeps = Object.keys(pkg.devDependencies ?? {})

    // 这些插件只由 Vite 编入前端渲染产物，Electron 主进程不使用；放在 dependencies 会将 Android 编译缓存塞进 app.asar.unpacked
    expect(prodDeps.filter((name) => name.startsWith('@capacitor/'))).toEqual([])
    expect(devDeps).toContain('@capacitor/core')
    expect(devDeps).toContain('@capacitor/app')
    expect(pkg.build?.files ?? []).toContain('!node_modules/@capacitor/**')
  })

  it('package-lock.json 与 package.json 的 dependencies 划分保持一致', () => {
    const pkg = JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>
    }
    const lock = JSON.parse(readFileSync(resolve(ROOT, 'package-lock.json'), 'utf8')) as {
      packages?: Record<string, { dependencies?: Record<string, string> }>
    }
    const lockRootDeps = Object.keys(lock.packages?.['']?.dependencies ?? {})
    expect(lockRootDeps.filter((name) => name.startsWith('@capacitor/'))).toEqual([])
    expect(lockRootDeps.sort()).toEqual(Object.keys(pkg.dependencies ?? {}).sort())
  })

  it('桌面端运行时 dependencies 仅保留主进程必需依赖且 build.files 不再冗余包含 electron-updater', () => {
    const pkg = JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>
      devDependencies?: Record<string, string>
      build?: { files?: string[] }
    }
    const prodDeps = Object.keys(pkg.dependencies ?? {}).sort()
    const devDeps = Object.keys(pkg.devDependencies ?? {})
    // remark-math 仅由渲染层动态 import，Vite 会内联打包；electron-updater 由 electron-builder 自动收集完整依赖树
    expect(prodDeps).toEqual(['electron-updater', 'gray-matter'])
    expect(devDeps).toContain('remark-math')
    expect(pkg.build?.files ?? []).not.toContain('node_modules/electron-updater/**/*')
  })

  it('build/installer.nsh 在保留进程检查的同时预先清理历史 @capacitor 缓存', () => {
    const nshPath = resolve(ROOT, 'build', 'installer.nsh')
    expect(existsSync(nshPath)).toBe(true)
    const content = readFileSync(nshPath, 'utf8')
    expect(content).toContain('!include "getProcessInfo.nsh"')
    expect(content).toContain('!macro customCheckAppRunning')
    expect(content).toContain('!insertmacro IS_POWERSHELL_AVAILABLE')
    expect(content).toContain('!insertmacro _CHECK_APP_RUNNING')
    expect(content).toContain('!ifndef BUILD_UNINSTALLER')
    expect(content).toContain('resources\\app.asar.unpacked\\node_modules\\@capacitor')
    expect(content).toContain('\\\\?\\$R1')
  })
})
