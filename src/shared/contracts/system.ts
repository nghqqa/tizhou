import type { AiConfigView } from './ai'
import type { DashboardData } from './study'
import type { VaultInfo } from './vault'

export interface IntegrationConfig {
  obsidianVaultPath: string
  obsidianExecutable: string
}

export interface ObsidianBackupInfo {
  id: string
  createdAt: string
  vaultPath: string
  size: number
  reason: 'manual' | 'pre-restore' | 'safe-mode'
}

export interface RuntimeStatus {
  appVersion: string
  platform: string
  databasePath: string
  dataDirectory: string
  vault: VaultInfo
  obsidian: { detected: boolean; executable?: string; vaultReady: boolean }
  ai: AiConfigView
}

export interface AppSettings {
  theme: 'dark' | 'light' | 'system'
  uiScale: number
  dailyTarget: number
  defaultPracticeCount: number
  defaultExamMinutes: number
  reduceMotion: boolean
  /** 答题点击选项与交卷时触发触觉轻震动（App / 移动端生效，默认开启） */
  hapticsEnabled: boolean
  autoBackup: boolean
  backupRetention: number
  autoCheckUpdates: boolean
  skippedUpdateVersion?: string
  examGoalName?: string
  examGoalDate?: string
  defaultRegion?: string
}

/** 服务端运行时标记：只出现在网页端 / App 端的 bootstrap 结果里，桌面端不发送 */
export interface ServerRuntimeInfo {
  /** 服务端版本号（package.json 的 version） */
  version: string
  /** 服务端本次启动时间（UTC ISO） */
  startedAt: string
  /** 只读题库的发布信息：id 与构建时写入 catalog 的发布 ID 一致 */
  bank: { id: string; fingerprint: string; builtAt: string }
  /** 当前身份的 AI 使用情况（用谁的 Key、每日限额与今日已用次数） */
  ai?: import('../server-protocol').AiPolicyView
}

export interface BootstrapData {
  dashboard: DashboardData
  settings: AppSettings
  vault: VaultInfo
  ai: AiConfigView
  /** 仅服务端返回：标记当前数据来自题舟服务端的只读题库 */
  runtime?: ServerRuntimeInfo
}

export interface BackupInfo {
  id: string
  path: string
  createdAt: string
  size: number
  reason: 'manual' | 'automatic' | 'pre-restore'
}

export interface DiagnosticCheck {
  id: string
  label: string
  status: 'ok' | 'warning' | 'error'
  detail: string
  action?: string
}

export interface AppDiagnostic {
  generatedAt: string
  checks: DiagnosticCheck[]
}

export interface AppUpdateStatus {
  checking: boolean
  available: boolean
  downloading: boolean
  downloaded: boolean
  progress?: number
  version?: string
  releaseNotes?: string
  error?: string
  source?: 'cnb' | 'github'
  currentVersion: string
}

/** 可下载的题库产物：相对清单所在目录的文件名 + 精确体积 + SHA-256 */
export interface PublicBankArtifact {
  file: string
  bytes: number
  sha256: string
  uncompressedBytes?: number
}

/** 图片分包（未压缩 tar）：题库主体导入完成后由桌面端在后台按顺序补齐 */
export interface PublicBankAssetPack extends PublicBankArtifact {
  id: string
  assetCount: number
}

export interface PublicBankManifest {
  version: 1
  bankId: string
  name: string
  fingerprint: string
  builtAt: string
  questionCount: number
  documentCount: number
  assetCount: number
  /** 整包（题库 + 全部图片）：1.0.62 及更早桌面端使用；新客户端仅在主体包缺失时回退到它 */
  bundleFile: string
  sha256: string
  bytes: number
  uncompressedBytes?: number
  /** 题库主体包（catalog.sqlite + 附件清单，不含图片）：1.0.63+ 优先下载，下完即可刷题 */
  core?: PublicBankArtifact
  /** 图片分包，按后台补齐顺序排列 */
  assetPacks?: PublicBankAssetPack[]
  /** 单张图片按需直取的目录前缀（相对清单所在目录），其后拼附件清单条目的 file 相对路径 */
  assetBase?: string
}

export interface PublicBankInstalledInfo {
  bankId: string
  vaultId: string
  name: string
  fingerprint: string
  builtAt: string
  questionCount: number
  documentCount: number
  importedAt: string
}

/** 公共题库配图的后台补齐状态：主体导入完成后题库立即可用，图片随后在后台到位 */
export interface PublicBankAssetSyncProgress {
  state: 'idle' | 'running' | 'done' | 'error'
  completedPacks: number
  totalPacks: number
  /** 已完成分包的累计体积（按分包为单位推进） */
  downloadedBytes: number
  totalBytes: number
  message?: string
  error?: string
}

export type PublicBankImportPhase =
  | 'idle'
  | 'checking'
  | 'downloading'
  | 'verifying'
  | 'extracting'
  | 'importing'
  | 'completed'
  | 'cancelled'
  | 'error'

export interface PublicBankImportStatus {
  phase: PublicBankImportPhase
  running: boolean
  installed: boolean
  installedBank?: PublicBankInstalledInfo
  remoteManifest?: PublicBankManifest
  updateAvailable: boolean
  progress?: number
  downloadedBytes?: number
  totalBytes?: number
  message?: string
  error?: string
  /** 配图后台补齐进度；导入完成后 running 已为 false，图片仍在后台到位 */
  assetSync?: PublicBankAssetSyncProgress
}
