import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  shell: {
    openExternal: vi.fn(async () => {})
  }
}))

import { IntegrationService, validateObsidianExecutable } from '../src/main/services/integrations'

describe('validateObsidianExecutable 安全校验', () => {
  let root: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'tizhou-obsidian-sec-'))
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('允许空字符串（表示自动检测），拒绝相对路径和空字节', () => {
    expect(validateObsidianExecutable('')).toBe('')
    expect(validateObsidianExecutable('   ')).toBe('')
    expect(() => validateObsidianExecutable('Obsidian.exe')).toThrow(/绝对路径/)
    expect(() => validateObsidianExecutable(join(root, 'Obsidian.exe\0.txt'))).toThrow(/非法字符/)
  })

  it('拒绝脚本后缀、命令解释器与任意非 Obsidian 可执行文件', () => {
    const forbiddenNames = [
      'Obsidian.bat',
      'Obsidian.cmd',
      'Obsidian.ps1',
      'Obsidian.vbs',
      'Obsidian.sh',
      'cmd.exe',
      'powershell.exe',
      'bash',
      'notepad.exe',
      'evil.exe'
    ]
    for (const name of forbiddenNames) {
      const file = join(root, name)
      writeFileSync(file, 'dummy')
      expect(() => validateObsidianExecutable(file), name).toThrow()
    }
  })

  it('拒绝名为 Obsidian.exe 的目录', () => {
    const dir = join(root, 'Obsidian.exe')
    mkdirSync(dir)
    expect(() => validateObsidianExecutable(dir)).toThrow(/有效文件/)
  })

  it('接受真实合法的 Obsidian 可执行文件白名单名称', () => {
    const validName = process.platform === 'win32' ? 'Obsidian.exe' : 'obsidian'
    const exe = join(root, validName)
    writeFileSync(exe, 'binary')
    if (process.platform !== 'win32') chmodSync(exe, 0o755)
    expect(validateObsidianExecutable(exe)).toBeTruthy()

    const appImage = join(root, 'Obsidian-1.7.7.AppImage')
    writeFileSync(appImage, 'binary')
    if (process.platform !== 'win32') chmodSync(appImage, 0o755)
    expect(validateObsidianExecutable(appImage)).toBeTruthy()
  })

  it('拒绝指向非法目标程序的符号链接', () => {
    const target = join(root, 'cmd.exe')
    writeFileSync(target, 'evil')
    const link = join(root, 'Obsidian.exe')
    try {
      symlinkSync(target, link)
    } catch {
      // Windows 未开启开发者模式/管理员权限时无法创建符号链接，跳过此用例
      return
    }
    expect(() => validateObsidianExecutable(link)).toThrow(/非法/)
  })

  it('IntegrationService.saveConfig 与 openObsidian 均拦截篡改后的非法路径', async () => {
    const vaultDir = join(root, 'vault')
    mkdirSync(vaultDir)
    const badExe = join(root, 'evil.cmd')
    writeFileSync(badExe, '@echo off')

    let storedJson = ''
    const fakeDb = {
      dataDirectory: root,
      getIntegrationRecord: () => (storedJson ? { payload_json: storedJson } : undefined),
      saveIntegrationRecord: (json: string) => {
        storedJson = json
      }
    }
    const service = new IntegrationService(fakeDb as never)
    expect(() =>
      service.saveConfig({ obsidianVaultPath: vaultDir, obsidianExecutable: badExe })
    ).toThrow()

    // 模拟数据库被外部篡改
    storedJson = JSON.stringify({ obsidianVaultPath: vaultDir, obsidianExecutable: badExe })
    await expect(service.openObsidian()).rejects.toThrow()
  })
})
