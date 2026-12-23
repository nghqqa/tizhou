import {
  accessSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { randomUUID } from 'node:crypto'
import { basename, extname, isAbsolute, join, resolve } from 'node:path'
import { spawn } from 'node:child_process'
import { shell } from 'electron'
import type { IntegrationConfig, ObsidianBackupInfo, ReportData } from '../../shared/contracts'
import { DEFAULT_INTEGRATIONS } from '../../shared/defaults'
import { copyDirectorySafe } from '../utils/common'
import { DatabaseService } from './database'
import { detectedObsidian } from './obsidian-detect'
import { isTizhouGeneratedReport, renderReportMarkdown, reportFileName } from './report-markdown'

interface StoredIntegrations {
  obsidianVaultPath: string
  obsidianExecutable: string
}

function parseStored(value: unknown): StoredIntegrations {
  if (typeof value !== 'string') return { ...DEFAULT_INTEGRATIONS }
  try {
    const parsed = JSON.parse(value) as Partial<StoredIntegrations>
    return {
      obsidianVaultPath: parsed.obsidianVaultPath ?? '',
      obsidianExecutable: parsed.obsidianExecutable ?? ''
    }
  } catch {
    return { ...DEFAULT_INTEGRATIONS }
  }
}

function directorySize(path: string): number {
  if (!existsSync(path)) return 0
  return readdirSync(path, { withFileTypes: true }).reduce((size, entry) => {
    const item = join(path, entry.name)
    if (entry.isSymbolicLink()) return size
    return size + (entry.isDirectory() ? directorySize(item) : statSync(item).size)
  }, 0)
}

function copyDirectory(source: string, target: string): void {
  copyDirectorySafe(source, target, { errorOnExist: true, skipSymlinks: true })
}

const FORBIDDEN_EXECUTABLE_EXTENSIONS = new Set([
  '.bat',
  '.cmd',
  '.ps1',
  '.psm1',
  '.vbs',
  '.vbe',
  '.js',
  '.jse',
  '.wsf',
  '.wsh',
  '.sh',
  '.bash',
  '.zsh',
  '.fish',
  '.com',
  '.msi',
  '.scr',
  '.hta',
  '.lnk',
  '.py',
  '.rb',
  '.pl'
])

const FORBIDDEN_INTERPRETER_NAMES = new Set([
  'cmd',
  'cmd.exe',
  'powershell',
  'powershell.exe',
  'pwsh',
  'pwsh.exe',
  'wscript',
  'wscript.exe',
  'cscript',
  'cscript.exe',
  'mshta',
  'mshta.exe',
  'rundll32',
  'rundll32.exe',
  'regsvr32',
  'regsvr32.exe',
  'bash',
  'sh',
  'zsh',
  'fish',
  'dash',
  'python',
  'python3',
  'python.exe',
  'node',
  'node.exe'
])

const ALLOWED_OBSIDIAN_APPIMAGE_RE = /^obsidian(?:[-._a-z0-9]+)?\.appimage$/i

function isAllowedObsidianFileName(fileName: string): boolean {
  const lower = fileName.toLowerCase()
  const ext = extname(lower)
  if (FORBIDDEN_EXECUTABLE_EXTENSIONS.has(ext) || FORBIDDEN_INTERPRETER_NAMES.has(lower)) {
    return false
  }
  return (
    lower === 'obsidian.exe' || lower === 'obsidian' || ALLOWED_OBSIDIAN_APPIMAGE_RE.test(lower)
  )
}

/** 校验 Obsidian 可执行文件路径：解析 realpath 防危险符号链接，禁止脚本/解释器，并要求命中合法文件名白名单 */
export function validateObsidianExecutable(rawPath: string): string {
  if (typeof rawPath !== 'string') throw new Error('Obsidian 可执行文件路径格式无效')
  const trimmed = rawPath.trim()
  if (!trimmed) return ''
  if (trimmed.includes('\0')) throw new Error('Obsidian 可执行文件路径包含非法字符')
  if (!isAbsolute(trimmed)) throw new Error('Obsidian 可执行文件必须是绝对路径')

  const rawName = basename(trimmed)
  if (!isAllowedObsidianFileName(rawName)) {
    throw new Error('仅允许配置合法的 Obsidian 可执行文件（禁止脚本或命令解释器）')
  }
  if (!existsSync(trimmed)) throw new Error('Obsidian 可执行文件不存在')

  let realPath: string
  try {
    realPath = realpathSync(trimmed)
  } catch {
    throw new Error('无法解析 Obsidian 可执行文件的真实路径')
  }

  const realName = basename(realPath)
  if (!isAllowedObsidianFileName(realName)) {
    throw new Error('Obsidian 可执行文件指向了非法的目标程序，已拒绝使用')
  }

  const stat = statSync(realPath)
  if (!stat.isFile()) throw new Error('Obsidian 可执行文件路径不是有效文件')

  if (process.platform !== 'win32') {
    try {
      accessSync(realPath, fsConstants.X_OK)
    } catch {
      throw new Error('Obsidian 可执行文件缺少执行权限')
    }
  }
  return realPath
}

export class IntegrationService {
  constructor(private readonly database: DatabaseService) {}

  getConfig(): IntegrationConfig {
    const stored = this.getStored()
    return {
      obsidianVaultPath: stored.obsidianVaultPath,
      obsidianExecutable: stored.obsidianExecutable || detectedObsidian()
    }
  }

  saveConfig(patch: Partial<IntegrationConfig>): IntegrationConfig {
    const stored = this.getStored()
    if (patch.obsidianVaultPath !== undefined)
      stored.obsidianVaultPath = patch.obsidianVaultPath.trim()
    if (patch.obsidianExecutable !== undefined)
      stored.obsidianExecutable = validateObsidianExecutable(patch.obsidianExecutable)
    this.database.saveIntegrationRecord(JSON.stringify(stored))
    return this.getConfig()
  }

  status(): {
    obsidian: { detected: boolean; executable?: string; vaultReady: boolean }
  } {
    const config = this.getConfig()
    const obsidianPath = config.obsidianExecutable || detectedObsidian()
    return {
      obsidian: {
        detected: Boolean(obsidianPath && existsSync(obsidianPath)),
        executable: obsidianPath || undefined,
        vaultReady: Boolean(config.obsidianVaultPath && existsSync(config.obsidianVaultPath))
      }
    }
  }

  async openObsidian(): Promise<void> {
    const stored = this.getStored()
    const vaultPath = (stored.obsidianVaultPath || '').trim()
    if (!vaultPath || !existsSync(vaultPath))
      throw new Error('请先配置有效的 Obsidian Vault 路径')
    const vaultName = basename(resolve(vaultPath))
    if (stored.obsidianExecutable) {
      const safeExecutable = validateObsidianExecutable(stored.obsidianExecutable)
      spawn(safeExecutable, [vaultPath], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true
      }).unref()
      return
    }
    const detected = detectedObsidian()
    if (detected) {
      try {
        const safeDetected = validateObsidianExecutable(detected)
        spawn(safeDetected, [vaultPath], {
          detached: true,
          stdio: 'ignore',
          windowsHide: true
        }).unref()
        return
      } catch {
        /* Microsoft Store 执行别名等无法 realpath 时回退 obsidian:// 协议 */
      }
    }
    await shell.openExternal(`obsidian://open?vault=${encodeURIComponent(vaultName)}`)
  }

  exportReportToVault(report: ReportData): string {
    const { vaultPath } = this.obsidianPaths()
    const targetDirectory = join(vaultPath, '学习报告')
    mkdirSync(targetDirectory, { recursive: true })
    const target = join(targetDirectory, reportFileName(report.range))
    if (existsSync(target)) {
      const existing = readFileSync(target, 'utf8')
      if (!isTizhouGeneratedReport(existing))
        throw new Error('目标文件已存在且不是题舟导出的报告，已拒绝覆盖')
    }
    writeFileSync(target, renderReportMarkdown(report), 'utf8')
    return target
  }

  listObsidianBackups(): ObsidianBackupInfo[] {
    const root = this.obsidianBackupRoot()
    if (!existsSync(root)) return []
    return readdirSync(root, { withFileTypes: true })
      .flatMap((entry) => {
        if (!entry.isDirectory()) return []
        try {
          const manifest = JSON.parse(
            readFileSync(join(root, entry.name, 'manifest.json'), 'utf8')
          ) as Partial<ObsidianBackupInfo>
          if (
            manifest.id !== entry.name ||
            typeof manifest.createdAt !== 'string' ||
            typeof manifest.vaultPath !== 'string' ||
            !['manual', 'pre-restore', 'safe-mode'].includes(String(manifest.reason))
          )
            return []
          return [
            {
              id: manifest.id,
              createdAt: manifest.createdAt,
              vaultPath: manifest.vaultPath,
              size: directorySize(join(root, entry.name, 'config')),
              reason: manifest.reason as ObsidianBackupInfo['reason']
            }
          ]
        } catch {
          return []
        }
      })
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  }

  createObsidianBackup(reason: ObsidianBackupInfo['reason'] = 'manual'): ObsidianBackupInfo {
    const { vaultPath, configPath } = this.obsidianPaths()
    if (!existsSync(configPath) || !statSync(configPath).isDirectory())
      throw new Error('当前 Vault 尚未生成 .obsidian 配置目录')
    const id = randomUUID()
    const backupPath = join(this.obsidianBackupRoot(), id)
    mkdirSync(backupPath, { recursive: true })
    try {
      copyDirectory(configPath, join(backupPath, 'config'))
      const backup: ObsidianBackupInfo = {
        id,
        createdAt: new Date().toISOString(),
        vaultPath,
        size: directorySize(join(backupPath, 'config')),
        reason
      }
      writeFileSync(join(backupPath, 'manifest.json'), JSON.stringify(backup, null, 2), 'utf8')
      return backup
    } catch (error) {
      rmSync(backupPath, { recursive: true, force: true })
      throw error
    }
  }

  restoreObsidianBackup(id: string): ObsidianBackupInfo {
    const backup = this.listObsidianBackups().find((item) => item.id === id)
    if (!backup) throw new Error('找不到可恢复的 Obsidian 配置备份')
    const { vaultPath, configPath } = this.obsidianPaths()
    if (resolve(backup.vaultPath) !== vaultPath)
      throw new Error('该备份属于另一个 Vault，已拒绝跨目录恢复')
    this.createObsidianBackup('pre-restore')
    const source = join(this.obsidianBackupRoot(), backup.id, 'config')
    const pending = join(vaultPath, `.obsidian-restore-${randomUUID()}`)
    const displaced = join(vaultPath, `.obsidian-previous-${randomUUID()}`)
    copyDirectory(source, pending)
    try {
      renameSync(configPath, displaced)
      try {
        renameSync(pending, configPath)
      } catch (error) {
        renameSync(displaced, configPath)
        throw error
      }
      rmSync(displaced, { recursive: true, force: true })
      return backup
    } finally {
      if (existsSync(pending)) rmSync(pending, { recursive: true, force: true })
    }
  }

  enableObsidianSafeMode(): ObsidianBackupInfo {
    const { configPath } = this.obsidianPaths()
    const backup = this.createObsidianBackup('safe-mode')
    writeFileSync(join(configPath, 'community-plugins.json'), '[]\n', 'utf8')
    return backup
  }

  private getStored(): StoredIntegrations {
    const record = this.database.getIntegrationRecord()
    return record ? parseStored(record.payload_json) : { ...DEFAULT_INTEGRATIONS }
  }

  private obsidianBackupRoot(): string {
    const root = join(this.database.dataDirectory, 'obsidian-backups')
    mkdirSync(root, { recursive: true })
    return root
  }

  private obsidianPaths(): { vaultPath: string; configPath: string } {
    const config = this.getConfig()
    if (!config.obsidianVaultPath) throw new Error('请先配置 Obsidian Vault 路径')
    const vaultPath = resolve(config.obsidianVaultPath)
    if (!existsSync(vaultPath) || !statSync(vaultPath).isDirectory())
      throw new Error('Obsidian Vault 路径不存在或不是目录')
    return { vaultPath, configPath: join(vaultPath, '.obsidian') }
  }
}
