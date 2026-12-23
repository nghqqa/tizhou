import { createHash, randomUUID } from 'node:crypto'
import {
  createReadStream,
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  type WriteStream,
  writeFileSync
} from 'node:fs'
import { basename, dirname, extname, join, resolve } from 'node:path'
import {
  ASSET_MANIFEST_FILE,
  ASSETS_DIR_NAME,
  isAssetManifest,
  isSafeManifestFile,
  type AssetManifestEntry
} from './bank/assets'
import { openCatalog } from './bank/catalog'
import type {
  PublicBankArtifact,
  PublicBankAssetPack,
  PublicBankAssetSyncProgress,
  PublicBankImportStatus,
  PublicBankInstalledInfo,
  PublicBankManifest,
  VaultInfo
} from '../../shared/contracts'
import { detectTarCodec, extractTarArchive } from '../utils/tar-gzip'
import { DatabaseService } from './database'
import { QUESTION_PARSE_VERSION, VaultService } from './vault'

export const DEFAULT_PUBLIC_BANK_MANIFEST_URL =
  'https://tizhou.nghqqa.cn/downloads/tizhou-public-bank.json'
export const PUBLIC_BANK_META_FILE = '.tizhou-public-bank.json'
const PUBLIC_BANKS_DIR_NAME = 'public-banks'
const PUBLIC_BANK_STATE_META_KEY = 'public_bank_state'
const PUBLIC_BANK_LAYOUT_META_KEY = 'public_bank_asset_layout'
const ASSET_SYNC_PROGRESS_FILE = '.asset-sync-progress.json'
const MAX_BUNDLE_BYTES = 2.5 * 1024 * 1024 * 1024
const MANIFEST_FETCH_TIMEOUT_MS = 15_000
const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 45_000
const SAFE_BANK_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/i
const HEX_SHA256_RE = /^[0-9a-f]{64}$/i
const HEX_FINGERPRINT_RE = /^[0-9a-f]{16,128}$/i
// 可下载产物的文件名必须自带内容指纹：内容一变文件名就变，才能安全地永久缓存与断点续传
const SAFE_ARTIFACT_FILE_RE =
  /^tizhou-public-bank-[0-9a-f]+(?:-[a-z0-9]+)*\.(?:tar|tar\.gz|tar\.br|tar\.zst)$/
const SAFE_PACK_ID_RE = /^[a-z0-9]{1,32}$/i
const SAFE_ASSET_BASE_RE = /^[a-z0-9][a-z0-9-]*\/$/
const MAX_ASSET_PACKS = 2000
// 单个产物的下载尝试次数上限：每次中断后从已落盘的字节续传，而不是从零重下
const DOWNLOAD_MAX_ATTEMPTS = 8
const DOWNLOAD_RETRY_BASE_DELAY_MS = 800
const DOWNLOAD_RETRY_MAX_DELAY_MS = 8_000
// 续传被服务端无视或内容校验不过时，允许从头重来的次数
const DOWNLOAD_MAX_RESTARTS = 2
// 这些状态码说明产物确实不存在，重试没有意义
const DOWNLOAD_FATAL_STATUS = new Set([403, 404, 410])
const ASSET_FETCH_TIMEOUT_MS = 30_000
const ASSET_FETCH_CONCURRENCY = 8

export interface PublicBankImporterOptions {
  manifestUrl?: string
  fetchImpl?: typeof fetch
  onStatusChange?: (status: PublicBankImportStatus) => void
  streamIdleTimeoutMs?: number
  /** 下载重试退避的倍率（测试时调小可加速），默认 1 */
  retryDelayScale?: number
}

// 导入时记下的线上拆分布局，落库后供后台补齐与按需取图使用
interface PublicBankAssetLayout {
  fingerprint: string
  assetBase?: string
  assetPacks: PublicBankAssetPack[]
}

type DownloadPlan =
  { kind: 'split'; core: PublicBankArtifact } | { kind: 'legacy'; bundle: PublicBankArtifact }

class DownloadHttpError extends Error {
  constructor(
    readonly status: number,
    label = '公共题库包'
  ) {
    super(`下载${label}失败（HTTP ${status}）`)
    this.name = 'DownloadHttpError'
  }
}

/** 重试也救不回来的下载错误：不再退避重试，直接上报 */
class DownloadFatalError extends Error {
  name = 'DownloadFatalError'
}

// 服务端给出的体积与清单对不上
class DownloadSizeMismatchError extends DownloadFatalError {
  name = 'DownloadSizeMismatchError'
}

function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase()
  return (
    normalized === '127.0.0.1' ||
    normalized === 'localhost' ||
    normalized === '[::1]' ||
    normalized === '::1'
  )
}

function assertAllowedRemoteUrl(rawUrl: string, label: string): URL {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new Error(`${label}地址格式无效`)
  }
  if (parsed.protocol === 'https:') return parsed
  if (parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname)) return parsed
  throw new Error(`${label}仅支持 HTTPS 安全地址`)
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
}

/** 校验单个可下载产物；任何一项不合法都返回 undefined（调用方退回整包路径） */
function validateArtifact(value: unknown): PublicBankArtifact | undefined {
  if (!value || typeof value !== 'object') return undefined
  const raw = value as Record<string, unknown>
  if (typeof raw.file !== 'string' || !SAFE_ARTIFACT_FILE_RE.test(raw.file)) return undefined
  if (typeof raw.sha256 !== 'string' || !HEX_SHA256_RE.test(raw.sha256)) return undefined
  if (
    typeof raw.bytes !== 'number' ||
    !Number.isInteger(raw.bytes) ||
    raw.bytes <= 0 ||
    raw.bytes > MAX_BUNDLE_BYTES
  ) {
    return undefined
  }
  return {
    file: raw.file,
    bytes: raw.bytes,
    sha256: raw.sha256.toLowerCase(),
    ...(isNonNegativeInteger(raw.uncompressedBytes)
      ? { uncompressedBytes: raw.uncompressedBytes }
      : {})
  }
}

function validateAssetPacks(value: unknown, assetCount: number): PublicBankAssetPack[] | undefined {
  if (assetCount === 0 && (value === undefined || (Array.isArray(value) && value.length === 0))) {
    return []
  }
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_ASSET_PACKS) {
    return undefined
  }
  const ids = new Set<string>()
  const packs: PublicBankAssetPack[] = []
  for (const item of value) {
    if (!item || typeof item !== 'object') return undefined
    const artifact = validateArtifact(item)
    const id = (item as Record<string, unknown>).id
    if (!artifact || typeof id !== 'string' || !SAFE_PACK_ID_RE.test(id) || ids.has(id)) {
      return undefined
    }
    ids.add(id)
    const assetCountVal = (item as Record<string, unknown>).assetCount
    packs.push({
      ...artifact,
      id,
      assetCount: isNonNegativeInteger(assetCountVal) ? assetCountVal : 0
    })
  }
  return packs
}

/** 校验远程公共题库清单结构与取值边界 */
export function validatePublicBankManifest(value: unknown): PublicBankManifest {
  if (!value || typeof value !== 'object') {
    throw new Error('公共题库清单格式无效')
  }
  const raw = value as Record<string, unknown>
  if (raw.version !== 1) {
    throw new Error(`公共题库清单版本不受支持：${String(raw.version ?? '')}`)
  }
  if (typeof raw.bankId !== 'string' || !SAFE_BANK_ID_RE.test(raw.bankId)) {
    throw new Error('公共题库 ID 格式不合法')
  }
  if (typeof raw.name !== 'string' || !raw.name.trim()) {
    throw new Error('公共题库名称不能为空')
  }
  if (typeof raw.fingerprint !== 'string' || !HEX_FINGERPRINT_RE.test(raw.fingerprint)) {
    throw new Error('公共题库指纹格式不合法')
  }
  if (typeof raw.builtAt !== 'string' || !raw.builtAt.trim()) {
    throw new Error('公共题库构建时间缺失')
  }
  if (
    typeof raw.questionCount !== 'number' ||
    !Number.isInteger(raw.questionCount) ||
    raw.questionCount <= 0
  ) {
    throw new Error('公共题库题目数量无效')
  }
  if (
    typeof raw.documentCount !== 'number' ||
    !Number.isInteger(raw.documentCount) ||
    raw.documentCount < 0
  ) {
    throw new Error('公共题库文档数量无效')
  }
  if (
    typeof raw.assetCount !== 'number' ||
    !Number.isInteger(raw.assetCount) ||
    raw.assetCount < 0
  ) {
    throw new Error('公共题库附件数量无效')
  }
  if (
    typeof raw.bundleFile !== 'string' ||
    !raw.bundleFile.trim() ||
    raw.bundleFile.includes('..') ||
    /[\u0000-\u001f]/.test(raw.bundleFile)
  ) {
    throw new Error('公共题库下载地址格式不合法')
  }
  if (typeof raw.sha256 !== 'string' || !HEX_SHA256_RE.test(raw.sha256)) {
    throw new Error('公共题库校验摘要格式不合法')
  }
  if (
    typeof raw.bytes !== 'number' ||
    !Number.isInteger(raw.bytes) ||
    raw.bytes <= 0 ||
    raw.bytes > MAX_BUNDLE_BYTES
  ) {
    throw new Error('公共题库压缩包体积异常或超出限制')
  }
  // 拆分布局是可选字段：任一核心字段缺省或写坏都整组退回整包路径（不能保留 core 却丢掉 assetPacks）
  const core = validateArtifact(raw.core)
  const assetPacks = core ? validateAssetPacks(raw.assetPacks, raw.assetCount) : undefined
  const assetBase =
    typeof raw.assetBase === 'string' &&
    SAFE_ASSET_BASE_RE.test(raw.assetBase) &&
    !raw.assetBase.includes('..')
      ? raw.assetBase
      : undefined
  return {
    version: 1,
    bankId: raw.bankId,
    name: raw.name.trim(),
    fingerprint: raw.fingerprint.toLowerCase(),
    builtAt: raw.builtAt.trim(),
    questionCount: raw.questionCount,
    documentCount: raw.documentCount,
    assetCount: raw.assetCount,
    bundleFile: raw.bundleFile.trim(),
    sha256: raw.sha256.toLowerCase(),
    bytes: raw.bytes,
    ...(isNonNegativeInteger(raw.uncompressedBytes)
      ? { uncompressedBytes: raw.uncompressedBytes }
      : {}),
    ...(core && assetPacks !== undefined
      ? {
          core,
          assetPacks,
          ...(assetBase ? { assetBase } : {})
        }
      : {})
  }
}

export function resolvePublicBankManifestUrl(override?: string): string {
  const configured = override?.trim() || process.env.TIZHOU_PUBLIC_BANK_URL?.trim()
  return configured || DEFAULT_PUBLIC_BANK_MANIFEST_URL
}

function parseContentRange(
  header: string | null
): { start: number; end: number; total: number } | undefined {
  if (!header) return undefined
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+)$/i.exec(header.trim())
  if (!match) return undefined
  const start = Number(match[1])
  const end = Number(match[2])
  const total = Number(match[3])
  if (![start, end, total].every(Number.isSafeInteger) || start > end) return undefined
  return { start, end, total }
}

async function sha256OfFile(filePath: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(filePath)) hash.update(chunk)
  return hash.digest('hex')
}

function fileSizeIfExists(filePath: string): number {
  try {
    const stat = lstatSync(filePath)
    return stat.isFile() ? stat.size : 0
  } catch {
    return 0
  }
}

/** 磁盘上已有且大小与归档一致的文件才算到位（半截文件会被重写） */
function isCompleteFile(filePath: string, expectedSize: number): boolean {
  return fileSizeIfExists(filePath) === expectedSize
}

function delayWithSignal(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolveDelay, rejectDelay) => {
    if (signal.aborted) {
      rejectDelay(new Error('导入已取消'))
      return
    }
    const onAbort = (): void => {
      clearTimeout(timer)
      rejectDelay(new Error('导入已取消'))
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolveDelay()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function describeBytes(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

function messageOf(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback
}

/** Windows 路径大小写不敏感，归一化后才能可靠地按路径去重 */
function pathKey(filePath: string): string {
  const normalized = resolve(filePath)
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

const HASHED_DOWNLOAD_PART_RE = /^\.download-[0-9a-f]{16}\.part$/

function partFileNameForSha256(expectedSha256: string): string {
  return `.download-${expectedSha256.slice(0, 16).toLowerCase()}.part`
}

async function closeWriteStreamSafe(stream: WriteStream, destroyFirst: boolean): Promise<void> {
  if (stream.closed) return
  if (destroyFirst) {
    await new Promise<void>((resolveClosed) => {
      stream.once('close', () => resolveClosed())
      stream.once('error', () => resolveClosed())
      if (!stream.destroyed) stream.destroy()
    })
    return
  }
  await new Promise<void>((resolveEnd, rejectEnd) => {
    const cleanup = (): void => {
      stream.off('error', onError)
      stream.off('close', onClose)
    }
    const onError = (err: Error): void => {
      cleanup()
      rejectEnd(err)
    }
    const onClose = (): void => {
      cleanup()
      resolveEnd()
    }
    stream.once('error', onError)
    stream.once('close', onClose)
    if (!stream.writableEnded && !stream.destroyed) stream.end()
  })
}

/** 清理上一次异常中断遗留的临时目录；按内容指纹命名的断点分片保留供续传 */
function cleanupStaleTempEntries(root: string): void {
  if (!existsSync(root)) return
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (
      entry.name.startsWith('.staging-') ||
      entry.name.startsWith('.backup-') ||
      entry.name.startsWith('.catalog-') ||
      entry.name.startsWith('.failed-') ||
      (entry.name.startsWith('.download-') && !HASHED_DOWNLOAD_PART_RE.test(entry.name))
    ) {
      rmSync(join(root, entry.name), { recursive: true, force: true })
    }
  }
}

/** 清理不再需要的下载分片文件（保留名单以外的全部移除，防旧版本残留占空间） */
function cleanupUnusedDownloadParts(root: string, keepFileNames: Set<string> = new Set()): void {
  if (!existsSync(root)) return
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.name.startsWith('.download-') || keepFileNames.has(entry.name)) continue
    rmSync(join(root, entry.name), { recursive: true, force: true })
  }
}

/**
 * 桌面端「一键导入线上公共题库」服务：
 * - 拉取清单并比对本地指纹（本地已最新时秒切，不重复下载数百 MB）
 * - 流式下载压缩包 + 实时 SHA-256 校验 + 空闲超时熔断 + 随时取消清理
 * - 纯 Node 安全解包（防目录穿越）并原子替换本地资产目录
 * - 单事务 SQLite 拷贝入库（保留用户错题、复习、收藏与笔记）
 */
export class PublicBankImporter {
  private readonly fetchImpl: typeof fetch
  private readonly streamIdleTimeoutMs: number
  private readonly retryDelayScale: number
  private readonly publicBanksRoot: string
  private activeImport: Promise<PublicBankImportStatus> | null = null
  private activeAbort: AbortController | null = null
  private status: PublicBankImportStatus
  private assetSyncProgress?: PublicBankAssetSyncProgress
  private assetSyncRun: { controller: AbortController; promise: Promise<void> } | null = null
  // 按需取图的并发上限与去重：同一张图被多个题目同时请求时只取一次
  private assetFetchActive = 0
  private readonly assetFetchQueue: Array<() => void> = []
  private readonly assetFetchInFlight = new Map<string, Promise<string | undefined>>()
  // 正在后台写入磁盘的图片：读者须等写入完成，避免读到半截文件
  private readonly pendingAssetWrites = new Map<string, Array<() => void>>()
  // 前台按需取图优先于后台分包下载：取图进行中时打断当前分包连接（已下载的字节保留），
  // 等取图结束再从断点续传，避免慢线路上批量下载把取图请求堵在后面
  private assetSyncLink = new AbortController()
  private onDemandActive = 0
  private readonly onDemandIdleWaiters: Array<() => void> = []
  private switchingBankDir = false

  constructor(
    private readonly database: DatabaseService,
    private readonly vaults: VaultService,
    dataDirectory: string,
    private readonly options: PublicBankImporterOptions = {}
  ) {
    this.fetchImpl = options.fetchImpl ?? fetch
    this.streamIdleTimeoutMs = options.streamIdleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS
    this.retryDelayScale = options.retryDelayScale ?? 1
    this.publicBanksRoot = resolve(dataDirectory, PUBLIC_BANKS_DIR_NAME)
    cleanupStaleTempEntries(this.publicBanksRoot)
    const installed = this.readInstalledInfo()
    this.status = {
      phase: installed ? 'completed' : 'idle',
      running: false,
      installed: Boolean(installed),
      ...(installed ? { installedBank: installed } : {}),
      updateAvailable: false
    }
  }

  private manifestUrl(): string {
    return resolvePublicBankManifestUrl(this.options.manifestUrl)
  }

  /** 读取当前已落盘且仍在 SQLite 注册的有效公共题库元信息 */
  private readInstalledInfo(): PublicBankInstalledInfo | undefined {
    const rawState = this.database.getMeta(PUBLIC_BANK_STATE_META_KEY)
    if (!rawState) return undefined
    let parsed: PublicBankInstalledInfo
    try {
      parsed = JSON.parse(rawState) as PublicBankInstalledInfo
    } catch {
      return undefined
    }
    if (!parsed?.bankId || !parsed?.vaultId || !SAFE_BANK_ID_RE.test(parsed.bankId)) {
      return undefined
    }
    const vault = this.database.listVaults().find((item) => item.id === parsed.vaultId)
    if (!vault) return undefined
    const targetDir = join(this.publicBanksRoot, parsed.bankId)
    if (
      !existsSync(targetDir) ||
      !existsSync(join(targetDir, ASSET_MANIFEST_FILE)) ||
      !existsSync(join(targetDir, ASSETS_DIR_NAME))
    ) {
      return undefined
    }
    return parsed
  }

  /** 读取导入时记下的线上拆分布局（仅对当前已安装指纹有效） */
  private readAssetLayout(): PublicBankAssetLayout | undefined {
    const raw = this.database.getMeta(PUBLIC_BANK_LAYOUT_META_KEY)
    if (!raw) return undefined
    try {
      const parsed = JSON.parse(raw) as PublicBankAssetLayout
      if (
        !parsed ||
        typeof parsed.fingerprint !== 'string' ||
        !Array.isArray(parsed.assetPacks) ||
        (parsed.assetPacks.length === 0 && !parsed.assetBase)
      ) {
        return undefined
      }
      return parsed
    } catch {
      return undefined
    }
  }

  private emit(next: PublicBankImportStatus): PublicBankImportStatus {
    this.status = this.assetSyncProgress ? { ...next, assetSync: this.assetSyncProgress } : next
    this.options.onStatusChange?.(this.status)
    return this.status
  }

  // 配图后台补齐进度独立于导入状态推送：导入已完成（running=false）时图片仍在后台到位。
  // 同步刷新状态快照，保证之后轮询 getStatus() 也能读到最新进度。
  private emitAssetSync(progress: PublicBankAssetSyncProgress): void {
    this.assetSyncProgress = progress
    this.status = { ...this.status, assetSync: progress }
    this.options.onStatusChange?.(this.status)
  }

  private computeUpdateAvailable(
    installed: PublicBankInstalledInfo | undefined,
    remote: PublicBankManifest | undefined
  ): boolean {
    if (!remote) return false
    if (!installed) return true
    return installed.fingerprint !== remote.fingerprint
  }

  async getStatus(options?: { checkRemote?: boolean }): Promise<PublicBankImportStatus> {
    const installed = this.readInstalledInfo()
    if (this.activeImport) {
      return {
        ...this.status,
        installed: Boolean(installed),
        ...(installed ? { installedBank: installed } : {})
      }
    }
    if (!options?.checkRemote) {
      return {
        ...this.status,
        installed: Boolean(installed),
        ...(installed ? { installedBank: installed } : { installedBank: undefined }),
        updateAvailable: this.computeUpdateAvailable(installed, this.status.remoteManifest)
      }
    }
    try {
      const remoteManifest = await this.fetchManifest()
      return this.emit({
        phase: installed ? 'completed' : 'idle',
        running: false,
        installed: Boolean(installed),
        ...(installed ? { installedBank: installed } : {}),
        remoteManifest,
        updateAvailable: this.computeUpdateAvailable(installed, remoteManifest),
        message: installed
          ? installed.fingerprint === remoteManifest.fingerprint
            ? '本地公共题库已是最新版本'
            : `发现新版公共题库（${remoteManifest.questionCount} 题 · ${remoteManifest.documentCount} 文档）`
          : `可一键导入线上公共题库（${remoteManifest.questionCount} 题 · ${remoteManifest.documentCount} 文档）`
      })
    } catch (error) {
      return this.emit({
        phase: installed ? 'completed' : 'idle',
        running: false,
        installed: Boolean(installed),
        ...(installed ? { installedBank: installed } : {}),
        updateAvailable: false,
        error: error instanceof Error ? error.message : '检查线上公共题库信息失败'
      })
    }
  }

  startImport(options?: { force?: boolean }): PublicBankImportStatus {
    if (this.activeImport) {
      return this.status
    }
    const controller = new AbortController()
    this.activeAbort = controller
    const installed = this.readInstalledInfo()
    this.emit({
      phase: 'checking',
      running: true,
      installed: Boolean(installed),
      ...(installed ? { installedBank: installed } : {}),
      remoteManifest: this.status.remoteManifest,
      updateAvailable: this.status.updateAvailable,
      progress: 0,
      message: '正在获取线上公共题库版本信息…'
    })
    this.activeImport = this.runImport(controller.signal, Boolean(options?.force)).finally(() => {
      if (this.activeAbort === controller) {
        this.activeAbort = null
      }
      this.activeImport = null
    })
    return this.status
  }

  cancelImport(): PublicBankImportStatus {
    // 后台配图补齐随导入一起停下（应用退出时也会走到这里）
    this.assetSyncRun?.controller.abort()
    if (!this.activeAbort || !this.activeImport) {
      return this.status
    }
    this.activeAbort.abort()
    const installed = this.readInstalledInfo()
    return this.emit({
      phase: 'cancelled',
      running: true,
      installed: Boolean(installed),
      ...(installed ? { installedBank: installed } : {}),
      remoteManifest: this.status.remoteManifest,
      updateAvailable: this.computeUpdateAvailable(installed, this.status.remoteManifest),
      message: '正在取消公共题库导入…'
    })
  }

  async waitForIdle(): Promise<PublicBankImportStatus> {
    if (this.activeImport) {
      return this.activeImport
    }
    return this.status
  }

  /** 等待后台配图补齐结束（完成、出错或被取消）；供测试与退出前清理使用 */
  async waitForAssetSyncIdle(): Promise<void> {
    while (this.assetSyncRun) {
      await this.assetSyncRun.promise.catch(() => {})
    }
  }

  private async fetchManifest(signal?: AbortSignal): Promise<PublicBankManifest> {
    const manifestUrl = assertAllowedRemoteUrl(this.manifestUrl(), '公共题库清单').toString()
    const timeoutSignal = AbortSignal.timeout(MANIFEST_FETCH_TIMEOUT_MS)
    const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal
    const response = await this.fetchImpl(manifestUrl, {
      headers: { Accept: 'application/json', 'Cache-Control': 'no-cache' },
      signal: combinedSignal
    })
    if (!response.ok) {
      throw new Error(`获取公共题库清单失败（HTTP ${response.status}）`)
    }
    const raw: unknown = await response.json()
    return validatePublicBankManifest(raw)
  }

  /** 把清单里的相对文件名解析成最终的 HTTPS 下载地址 */
  private artifactUrl(artifact: Pick<PublicBankArtifact, 'file'>): string {
    const manifestBase = assertAllowedRemoteUrl(this.manifestUrl(), '公共题库清单')
    return assertAllowedRemoteUrl(
      new URL(artifact.file, manifestBase).toString(),
      '公共题库资源包'
    ).toString()
  }

  /**
   * 下载一个产物到 partPath，带断点续传与自动重试：
   * 每次断线后用 HTTP Range 从已落盘的字节继续；服务端不理会 Range、续传范围对不上或
   * 内容校验不过时从头重来（有限次）。只有明确不存在（403/404/410）或体积与清单不符才立即失败。
   */
  private async downloadArtifact(params: {
    url: string
    partPath: string
    expectedBytes: number
    expectedSha256: string
    /** 取消信号：整个导入或后台补齐被取消 */
    signal: AbortSignal
    /** 每次联网尝试时取一个新的「让路」信号：它被 abort 说明这次尝试是给前台让路，不算失败 */
    interrupt?: () => AbortSignal
    /** 每次尝试前先经过它；被让路中断后等它返回再续传（前台按需取图结束时才放行） */
    resumeGate?: () => Promise<void>
    /** 状态文案里的产物名，默认「公共题库压缩包」 */
    label?: string
    onProgress?: (downloadedBytes: number) => void
  }): Promise<void> {
    const { partPath, expectedBytes, expectedSha256, signal } = params
    const label = params.label ?? '公共题库压缩包'
    let offset = fileSizeIfExists(partPath)
    let restarts = 0
    let attempts = 0
    let lastError: unknown
    while (true) {
      if (signal.aborted) throw new Error('导入已取消')
      await params.resumeGate?.()
      if (signal.aborted) throw new Error('导入已取消')
      const link = params.interrupt?.()
      const netSignal = link ? AbortSignal.any([signal, link]) : signal
      try {
        if (offset < expectedBytes) {
          const outcome = await this.streamArtifact({ ...params, signal: netSignal, offset })
          if (outcome === 'restart') {
            restarts += 1
            if (restarts > DOWNLOAD_MAX_RESTARTS) {
              throw new DownloadFatalError('服务器多次未能返回正确的续传范围，请稍后重试')
            }
            rmSync(partPath, { force: true })
            offset = 0
            continue
          }
        }
        const actualSize = fileSizeIfExists(partPath)
        const actualSha = actualSize === expectedBytes ? await sha256OfFile(partPath) : ''
        if (actualSize !== expectedBytes || actualSha !== expectedSha256.toLowerCase()) {
          restarts += 1
          if (restarts > DOWNLOAD_MAX_RESTARTS) {
            throw new DownloadFatalError(`${label} SHA-256 校验失败，可能传输受损，请重试`)
          }
          rmSync(partPath, { force: true })
          offset = 0
          continue
        }
        return
      } catch (error) {
        if (signal.aborted) throw new Error('导入已取消')
        offset = fileSizeIfExists(partPath)
        if (link?.aborted) {
          // 这次尝试是给前台按需取图让路才中断的：不算失败，回到循环顶部等让路结束后续传
          continue
        }
        if (error instanceof DownloadFatalError) {
          // 不可恢复或内容校验失败：删掉已损坏分片，防止下次继续基于坏分片续传
          rmSync(partPath, { force: true })
          throw error
        }
        if (error instanceof DownloadHttpError && DOWNLOAD_FATAL_STATUS.has(error.status)) {
          rmSync(partPath, { force: true })
          throw error
        }
        lastError = error
        attempts += 1
        if (attempts >= DOWNLOAD_MAX_ATTEMPTS) break
        await delayWithSignal(
          Math.min(
            DOWNLOAD_RETRY_MAX_DELAY_MS,
            DOWNLOAD_RETRY_BASE_DELAY_MS * 2 ** (attempts - 1)
          ) * this.retryDelayScale,
          signal
        )
      }
    }
    throw new Error(
      `下载${label}失败（已重试 ${attempts} 次）：${messageOf(lastError, '网络异常')}`
    )
  }
  /** 从 offset 起续传一个产物；返回 restart 表示服务端给的续传范围对不上，需要从头再来 */
  private async streamArtifact(params: {
    url: string
    partPath: string
    expectedBytes: number
    signal: AbortSignal
    offset: number
    label?: string
    onProgress?: (downloadedBytes: number) => void
  }): Promise<'complete' | 'restart'> {
    const { partPath, expectedBytes, signal } = params
    const headers: Record<string, string> = {
      Accept: 'application/octet-stream',
      'Accept-Encoding': 'identity'
    }
    if (params.offset > 0) {
      headers.Range = `bytes=${params.offset}-`
    }
    const idleAbort = new AbortController()
    const requestSignal = AbortSignal.any([signal, idleAbort.signal])
    const response = await this.fetchImpl(params.url, { headers, signal: requestSignal })
    if (!response.ok || !response.body) {
      void response.body?.cancel().catch(() => {})
      throw new DownloadHttpError(response.status, params.label)
    }
    let startOffset = params.offset
    if (response.status === 206) {
      const range = parseContentRange(response.headers.get('content-range'))
      if (!range || range.start !== params.offset || range.total !== expectedBytes) {
        void response.body.cancel().catch(() => {})
        return 'restart'
      }
    } else if (response.status === 200) {
      // 服务端没有理会 Range（或本来就是从 0 开始）：整包从头写，并按清单体积把关
      const declared = Number(response.headers.get('content-length'))
      if (Number.isFinite(declared) && declared > 0 && declared !== expectedBytes) {
        void response.body.cancel().catch(() => {})
        throw new DownloadSizeMismatchError(
          `下载文件大小与清单不符（期望 ${expectedBytes}，实得 ${declared}）`
        )
      }
      startOffset = 0
    } else {
      void response.body.cancel().catch(() => {})
      throw new DownloadHttpError(response.status, params.label)
    }

    mkdirSync(this.publicBanksRoot, { recursive: true })
    const out = createWriteStream(partPath, startOffset > 0 ? { flags: 'a' } : { flags: 'w' })
    let writeError: Error | undefined
    const onOutError = (err: Error): void => {
      writeError = err
    }
    out.once('error', onOutError)
    const reader = response.body.getReader()
    let received = 0

    const readChunkWithTimeout = async (): Promise<ReadableStreamReadResult<Uint8Array>> => {
      if (signal.aborted) throw new Error('导入已取消')
      return await new Promise<ReadableStreamReadResult<Uint8Array>>(
        (resolveChunk, rejectChunk) => {
          let settled = false
          const cleanup = (): void => {
            clearTimeout(idleTimer)
            signal.removeEventListener('abort', onAbort)
          }
          const onAbort = (): void => {
            if (settled) return
            settled = true
            cleanup()
            rejectChunk(new Error('导入已取消'))
          }
          const idleTimer = setTimeout(() => {
            if (settled) return
            settled = true
            cleanup()
            idleAbort.abort()
            rejectChunk(new Error('下载中断（网络长时间无响应）'))
          }, this.streamIdleTimeoutMs)
          signal.addEventListener('abort', onAbort, { once: true })
          reader.read().then(
            (res) => {
              if (settled) return
              settled = true
              cleanup()
              resolveChunk(res)
            },
            (err) => {
              if (settled) return
              settled = true
              cleanup()
              rejectChunk(err instanceof Error ? err : new Error(String(err)))
            }
          )
        }
      )
    }

    try {
      while (true) {
        const readResult = await readChunkWithTimeout()
        if (readResult.done) break
        const chunk = Buffer.from(readResult.value)
        received += chunk.length
        if (startOffset + received > expectedBytes) {
          throw new DownloadSizeMismatchError('下载文件超出清单声明体积，已中止以防损坏')
        }
        if (!out.write(chunk)) {
          await new Promise<void>((resolveDrain, rejectDrain) => {
            const cleanupDrain = (): void => {
              out.off('drain', onDrain)
              out.off('error', onError)
              signal.removeEventListener('abort', onAbortDrain)
            }
            const onDrain = (): void => {
              cleanupDrain()
              resolveDrain()
            }
            const onError = (error: Error): void => {
              writeError = error
              cleanupDrain()
              rejectDrain(error)
            }
            const onAbortDrain = (): void => {
              cleanupDrain()
              rejectDrain(new Error('导入已取消'))
            }
            out.once('drain', onDrain)
            out.once('error', onError)
            signal.addEventListener('abort', onAbortDrain, { once: true })
          })
        }
        params.onProgress?.(startOffset + received)
      }
      out.off('error', onOutError)
      if (writeError) {
        await closeWriteStreamSafe(out, true)
        await reader.cancel().catch(() => {})
        throw writeError
      }
      await closeWriteStreamSafe(out, false)
    } catch (error) {
      out.off('error', onOutError)
      const shouldDestroy =
        error instanceof DownloadSizeMismatchError ||
        Boolean(writeError) ||
        out.destroyed ||
        out.errored !== null
      if (shouldDestroy) {
        await closeWriteStreamSafe(out, true)
      } else {
        // 网络中断或主动取消：先刷完已收缓冲再关闭，保留完整进度供下次 Range 续传
        await closeWriteStreamSafe(out, false).catch(() => closeWriteStreamSafe(out, true))
      }
      await reader.cancel().catch(() => {})
      throw error
    }
    if (startOffset + received !== expectedBytes) {
      // 连接提前断开：已写入的字节留在分片里，下一次尝试从断点续传
      throw new Error(
        `下载未完成或大小不符（实收 ${startOffset + received} / 期望 ${expectedBytes}）`
      )
    }
    return 'complete'
  }

  private async runImport(signal: AbortSignal, force: boolean): Promise<PublicBankImportStatus> {
    const installed = this.readInstalledInfo()
    let remoteManifest: PublicBankManifest | undefined
    const jobId = randomUUID()
    mkdirSync(this.publicBanksRoot, { recursive: true })
    let activePartPath: string | undefined
    const stagingDir = join(this.publicBanksRoot, `.staging-${jobId}`)
    const stagingCatalogPath = join(this.publicBanksRoot, `.catalog-${jobId}.sqlite`)
    const backupDir = join(this.publicBanksRoot, `.backup-${jobId}`)
    let movedToTarget = false
    let movedOldToBackup = false
    let movedAssetsForward = false
    let targetDir = ''

    try {
      // 后台配图补齐会写入题库目录，重导入前先让它停下来
      await this.stopAssetSync()
      remoteManifest = await this.fetchManifest(signal)
      if (signal.aborted) throw new Error('导入已取消')
      const manifest: PublicBankManifest = remoteManifest

      // 本地已有同指纹公共题库且文件完整时直接切换到它，避免重复下载
      if (installed && installed.fingerprint === manifest.fingerprint && !force) {
        const currentVault = this.database.getActiveVault()
        if (!currentVault || currentVault.id !== installed.vaultId) {
          this.database.switchVault(installed.vaultId)
          this.vaults.startWatching()
        }
        const activeLayout = this.readAssetLayout()
        if (!activeLayout || activeLayout.fingerprint !== installed.fingerprint) {
          this.assetSyncProgress = undefined
        }
        const switched = this.emit({
          phase: 'completed',
          running: false,
          installed: true,
          installedBank: installed,
          remoteManifest: manifest,
          updateAvailable: false,
          progress: 100,
          message: `已启用本地最新公共题库（${installed.questionCount} 题 · ${installed.documentCount} 文档）`
        })
        // 上次没补齐的配图趁这次机会继续
        void this.resumeAssetSync()
        return switched
      }

      const inProgress = (patch: Partial<PublicBankImportStatus>): PublicBankImportStatus =>
        this.emit({
          phase: 'downloading',
          running: true,
          installed: Boolean(installed),
          ...(installed ? { installedBank: installed } : {}),
          remoteManifest: manifest,
          updateAvailable: true,
          ...patch
        })

      // 优先只下题库主体包（下完即可刷题）；线上没有拆分布局（或主体包缺失）时退回整包
      let plan: DownloadPlan = manifest.core
        ? { kind: 'split', core: manifest.core }
        : {
            kind: 'legacy',
            bundle: {
              file: manifest.bundleFile,
              bytes: manifest.bytes,
              sha256: manifest.sha256,
              ...(manifest.uncompressedBytes !== undefined
                ? { uncompressedBytes: manifest.uncompressedBytes }
                : {})
            }
          }
      let artifact = plan.kind === 'split' ? plan.core : plan.bundle
      activePartPath = join(this.publicBanksRoot, partFileNameForSha256(artifact.sha256))
      let lastEmitTime = 0
      const emitProgress = (downloadedBytes: number): void => {
        const nowMs = Date.now()
        if (nowMs - lastEmitTime < 200 && downloadedBytes !== artifact.bytes) return
        lastEmitTime = nowMs
        this.emit(
          inProgress({
            progress: Math.min(99, Math.floor((downloadedBytes / artifact.bytes) * 100)),
            downloadedBytes,
            totalBytes: artifact.bytes
          })
        )
      }

      inProgress({
        progress: 0,
        downloadedBytes: 0,
        totalBytes: artifact.bytes,
        message:
          plan.kind === 'split'
            ? `正在下载题库主体（约 ${describeBytes(artifact.bytes)}）…`
            : '正在下载公共题库资源包…'
      })
      try {
        await this.downloadArtifact({
          url: this.artifactUrl(artifact),
          partPath: activePartPath,
          expectedBytes: artifact.bytes,
          expectedSha256: artifact.sha256,
          signal,
          onProgress: emitProgress
        })
      } catch (error) {
        if (!(
          plan.kind === 'split' &&
          error instanceof DownloadHttpError &&
          error.status === 404
        )) {
          throw error
        }
        // 主体包尚未就绪（发布进行中或镜像缺文件）：退回整包，保证永远导得进来
        plan = {
          kind: 'legacy',
          bundle: {
            file: manifest.bundleFile,
            bytes: manifest.bytes,
            sha256: manifest.sha256,
            ...(manifest.uncompressedBytes !== undefined
              ? { uncompressedBytes: manifest.uncompressedBytes }
              : {})
          }
        }
        artifact = plan.bundle
        activePartPath = join(this.publicBanksRoot, partFileNameForSha256(artifact.sha256))
        inProgress({
          progress: 0,
          downloadedBytes: 0,
          totalBytes: artifact.bytes,
          message: '题库主体包暂不可用，改用完整资源包…'
        })
        await this.downloadArtifact({
          url: this.artifactUrl(artifact),
          partPath: activePartPath,
          expectedBytes: artifact.bytes,
          expectedSha256: artifact.sha256,
          signal,
          onProgress: emitProgress
        })
      }
      if (signal.aborted) throw new Error('导入已取消')

      inProgress({
        phase: 'extracting',
        message: plan.kind === 'split' ? '正在解包题库主体…' : '正在解包题库与图片资源…'
      })

      const expectedUncompressed = artifact.uncompressedBytes ?? 0
      let lastExtractEmit = 0
      // 分片文件名不带后缀，压缩编码按清单里的产物名识别
      await extractTarArchive({
        archivePath: activePartPath,
        codec: detectTarCodec(artifact.file),
        destDir: stagingDir,
        signal,
        onProgress: ({ files, bytes }) => {
          const nowMs = Date.now()
          if (nowMs - lastExtractEmit < 250) return
          lastExtractEmit = nowMs
          const pct =
            expectedUncompressed > 0
              ? Math.min(99, Math.floor((bytes / expectedUncompressed) * 100))
              : undefined
          this.emit(
            inProgress({
              phase: 'extracting',
              ...(pct !== undefined ? { progress: pct } : {}),
              message: `正在解包资源（已处理 ${files} 个文件）…`
            })
          )
        }
      })
      if (signal.aborted) throw new Error('导入已取消')
      if (plan.kind === 'split') {
        // 主体包不带图片：先建好空附件目录，图片随后由后台补齐与按需直取
        mkdirSync(join(stagingDir, ASSETS_DIR_NAME), { recursive: true })
      }

      inProgress({
        phase: 'importing',
        message: '正在校验并写入本地 SQLite 题库…'
      })

      const extractedCatalogPath = join(stagingDir, 'catalog.sqlite')
      const extractedManifestPath = join(stagingDir, ASSET_MANIFEST_FILE)
      if (!existsSync(extractedCatalogPath) || !existsSync(extractedManifestPath)) {
        throw new Error('压缩包内容不完整（缺少 catalog.sqlite 或 asset-manifest.json）')
      }
      const { db: validatedCatalog, summary } = openCatalog(extractedCatalogPath)
      validatedCatalog.close()

      if (summary.bankId !== manifest.bankId) {
        throw new Error(`公共题库包 ID 不一致（${summary.bankId} != ${manifest.bankId}）`)
      }
      if (summary.fingerprint !== manifest.fingerprint) {
        throw new Error('公共题库内容指纹与清单不一致，已中止导入')
      }
      const assetManifestRaw: unknown = JSON.parse(readFileSync(extractedManifestPath, 'utf8'))
      if (!isAssetManifest(assetManifestRaw)) {
        throw new Error('公共题库附件清单格式无效')
      }

      // 将临时 catalog.sqlite 移到 staging 外侧以便事务导入，导入完成后删除，为用户节省 ~270 MB 空间
      renameSync(extractedCatalogPath, stagingCatalogPath)

      const nowIso = new Date().toISOString()
      const nextInstalled: PublicBankInstalledInfo = {
        bankId: manifest.bankId,
        vaultId: summary.vault.id,
        name: manifest.name,
        fingerprint: manifest.fingerprint,
        builtAt: manifest.builtAt,
        questionCount: summary.questionCount,
        documentCount: summary.documentCount,
        importedAt: nowIso
      }
      writeFileSync(
        join(stagingDir, PUBLIC_BANK_META_FILE),
        `${JSON.stringify(nextInstalled, null, 2)}\n`,
        'utf8'
      )

      targetDir = join(this.publicBanksRoot, manifest.bankId)
      const previousVault = this.database.listVaults().find((v) => v.id === summary.vault.id)

      this.vaults.stopWatching()
      this.vaults.clearManifestCache()

      // 等待前台按需取图全部收口再换目录，避免换目录期间写入已失效的旧路径
      await this.waitForOnDemandIdle()
      this.switchingBankDir = true
      try {
        if (existsSync(targetDir)) {
          if (lstatSync(targetDir).isSymbolicLink()) {
            throw new Error('检测到公共题库目录为符号链接，已拒绝覆盖')
          }
          renameSync(targetDir, backupDir)
          movedOldToBackup = true
        }
        // 更新已有题库时把旧配图目录整体带进新目录：文件名即内容哈希，没变的图片不必重新下载
        if (plan.kind === 'split' && movedOldToBackup) {
          const oldAssets = join(backupDir, ASSETS_DIR_NAME)
          if (existsSync(oldAssets) && !lstatSync(oldAssets).isSymbolicLink()) {
            rmSync(join(stagingDir, ASSETS_DIR_NAME), { recursive: true, force: true })
            renameSync(oldAssets, join(stagingDir, ASSETS_DIR_NAME))
            movedAssetsForward = true
          }
        }
        renameSync(stagingDir, targetDir)
        movedToTarget = true
      } finally {
        this.switchingBankDir = false
      }

      const targetVault: VaultInfo = {
        id: summary.vault.id,
        name: manifest.name,
        path: targetDir,
        connectedAt: previousVault?.connectedAt ?? nowIso,
        lastIndexedAt: nowIso,
        questionCount: summary.questionCount,
        documentCount: summary.documentCount,
        warnings: [],
        isBuiltin: false,
        readOnly: true
      }

      const importResult = this.database.importCatalogVault({
        catalogPath: stagingCatalogPath,
        vault: targetVault,
        parseVersion: QUESTION_PARSE_VERSION,
        publicBankStateJson: JSON.stringify(nextInstalled)
      })
      // 清除上一版本的同步进度快照；若本次落为整包（或回退整包），同时清空旧拆分布局，防止重启后误下分包
      this.assetSyncProgress = undefined
      if (plan.kind === 'split') {
        const layout: PublicBankAssetLayout = {
          fingerprint: manifest.fingerprint,
          ...(manifest.assetBase ? { assetBase: manifest.assetBase } : {}),
          assetPacks: manifest.assetPacks ?? []
        }
        this.database.setMeta(PUBLIC_BANK_LAYOUT_META_KEY, JSON.stringify(layout))
        cleanupUnusedDownloadParts(
          this.publicBanksRoot,
          new Set(layout.assetPacks.map((pack) => partFileNameForSha256(pack.sha256)))
        )
      } else {
        this.database.setMeta(PUBLIC_BANK_LAYOUT_META_KEY, '')
        cleanupUnusedDownloadParts(this.publicBanksRoot)
      }

      rmSync(stagingCatalogPath, { force: true })
      if (activePartPath) {
        rmSync(activePartPath, { force: true })
        activePartPath = undefined
      }
      if (movedOldToBackup && existsSync(backupDir)) {
        rmSync(backupDir, { recursive: true, force: true })
        movedOldToBackup = false
        movedAssetsForward = false
      }
      this.vaults.startWatching()

      const completed = this.emit({
        phase: 'completed',
        running: false,
        installed: true,
        installedBank: nextInstalled,
        remoteManifest: manifest,
        updateAvailable: false,
        progress: 100,
        message:
          plan.kind === 'split'
            ? `公共题库导入完成：新增 ${importResult.added} 题，更新 ${importResult.updated} 题，当前共 ${importResult.questionCount} 题 · ${importResult.documentCount} 文档。配图将在后台自动补齐，查看题目时也会按需即时加载`
            : `公共题库导入完成：新增 ${importResult.added} 题，更新 ${importResult.updated} 题，当前共 ${importResult.questionCount} 题 · ${importResult.documentCount} 文档`
      })
      // 题库此刻已可使用；配图分包在后台静默补齐，不阻塞导入结果
      if (plan.kind === 'split') void this.resumeAssetSync()
      return completed
    } catch (error) {
      if (movedToTarget && targetDir && existsSync(targetDir)) {
        this.switchingBankDir = true
        try {
          const failedDir = join(this.publicBanksRoot, `.failed-${jobId}`)
          // 带进来的旧配图先还给备份目录，回滚后旧题库仍是完整的
          if (movedAssetsForward && movedOldToBackup && existsSync(backupDir)) {
            try {
              renameSync(join(targetDir, ASSETS_DIR_NAME), join(backupDir, ASSETS_DIR_NAME))
            } catch {
              /* 还不回去就随失败目录一起清理，下次导入会重新补齐 */
            }
          }
          try {
            renameSync(targetDir, failedDir)
            rmSync(failedDir, { recursive: true, force: true })
          } catch {
            rmSync(targetDir, { recursive: true, force: true })
          }
          if (movedOldToBackup && existsSync(backupDir)) {
            try {
              renameSync(backupDir, targetDir)
            } catch {
              /* 若无法回退保留备份目录供后续恢复 */
            }
          }
        } finally {
          this.switchingBankDir = false
        }
      }
      this.vaults.clearManifestCache()
      this.vaults.startWatching()

      const latestInstalled = this.readInstalledInfo()
      const cancelled = signal.aborted
      const msg = error instanceof Error ? error.message : '导入公共题库失败'
      return this.emit({
        phase: cancelled ? 'cancelled' : 'error',
        running: false,
        installed: Boolean(latestInstalled),
        ...(latestInstalled ? { installedBank: latestInstalled } : {}),
        ...(remoteManifest ? { remoteManifest } : {}),
        updateAvailable: this.computeUpdateAvailable(latestInstalled, remoteManifest),
        ...(cancelled ? { message: '已取消公共题库导入' } : { error: msg })
      })
    } finally {
      // 取消或网络中断后保留未完成的分片供下次 Range 续传；其余暂存目录和临时 catalog 一律清理
      rmSync(stagingDir, { recursive: true, force: true })
      rmSync(stagingCatalogPath, { force: true })
    }
  }

  /**
   * 启动或续传后台配图补齐。已在运行、当前题库不是拆分布局或配图已全部到位时直接返回；
   * 题库主体此刻早已可用，这里只影响图片何时离线齐全。
   */
  resumeAssetSync(): Promise<void> {
    if (this.assetSyncRun) return this.assetSyncRun.promise
    const controller = new AbortController()
    const run: { controller: AbortController; promise: Promise<void> } = {
      controller,
      promise: Promise.resolve()
    }
    this.assetSyncRun = run
    run.promise = this.runAssetSync(controller.signal)
      .catch((error: unknown) => {
        if (controller.signal.aborted) return
        this.emitAssetSync({
          ...(this.assetSyncProgress ?? {
            completedPacks: 0,
            totalPacks: 0,
            downloadedBytes: 0,
            totalBytes: 0
          }),
          state: 'error',
          error: messageOf(error, '配图后台补齐失败')
        })
      })
      .finally(() => {
        if (this.assetSyncRun === run) this.assetSyncRun = null
      })
    return run.promise
  }

  private async stopAssetSync(): Promise<void> {
    const run = this.assetSyncRun
    if (!run) return
    run.controller.abort()
    await run.promise.catch(() => {})
  }

  /** 按清单顺序逐个下载并解包配图分包；已完成的全局记录在题库目录里，重启后接着补 */
  private async runAssetSync(signal: AbortSignal): Promise<void> {
    const installed = this.readInstalledInfo()
    const layout = this.readAssetLayout()
    if (
      !installed ||
      !layout ||
      layout.fingerprint !== installed.fingerprint ||
      layout.assetPacks.length === 0
    ) {
      // 当前题库不是拆分布局（整包自带全部图片）：若残留未完成的进度，就此收尾
      if (this.assetSyncProgress && this.assetSyncProgress.state !== 'done') {
        this.emitAssetSync({
          ...this.assetSyncProgress,
          state: 'done',
          message: '配图已全部同步'
        })
      }
      return
    }
    const vaultDir = join(this.publicBanksRoot, installed.bankId)
    const packs = layout.assetPacks
    const done = this.readAssetSyncDone(vaultDir, installed.fingerprint)
    const totalBytes = packs.reduce((sum, pack) => sum + pack.bytes, 0)
    const doneBytes = (): number =>
      packs.reduce((sum, pack) => (done.has(pack.id) ? sum + pack.bytes : sum), 0)
    const emit = (
      state: PublicBankAssetSyncProgress['state'],
      patch: { downloadedBytes?: number; message?: string } = {}
    ): void => {
      this.emitAssetSync({
        state,
        completedPacks: done.size,
        totalPacks: packs.length,
        totalBytes,
        downloadedBytes: Math.min(totalBytes, patch.downloadedBytes ?? doneBytes()),
        message: patch.message
      })
    }

    if (packs.every((pack) => done.has(pack.id))) {
      emit('done', { message: '配图已全部同步' })
      return
    }

    for (const pack of packs) {
      if (done.has(pack.id)) continue
      if (signal.aborted) return
      const bytesBefore = doneBytes()
      let lastEmitTime = 0
      const message = `正在后台补齐配图（${done.size + 1}/${packs.length}）…`
      emit('running', { message })
      const partPath = join(this.publicBanksRoot, partFileNameForSha256(pack.sha256))
      let extractedPack = false
      try {
        await this.downloadArtifact({
          url: this.artifactUrl(pack),
          partPath,
          expectedBytes: pack.bytes,
          expectedSha256: pack.sha256,
          signal,
          // 前台按需取图优先：取图时打断这次分包下载，取完再从断点续传
          interrupt: () => this.assetSyncLink.signal,
          resumeGate: () => this.waitForOnDemandIdle(),
          label: '配图分包',
          onProgress: (bytes) => {
            const nowMs = Date.now()
            if (nowMs - lastEmitTime < 300 && bytes !== pack.bytes) return
            lastEmitTime = nowMs
            emit('running', { downloadedBytes: bytesBefore + bytes, message })
          }
        })
        await extractTarArchive({
          archivePath: partPath,
          codec: detectTarCodec(pack.file),
          destDir: vaultDir,
          signal,
          atomic: true,
          allowEntry: (relPath) => relPath.startsWith(`${ASSETS_DIR_NAME}/`),
          // 断点续传：磁盘上已完整的图片直接跳过
          skip: (relPath, size) => isCompleteFile(join(vaultDir, ...relPath.split('/')), size),
          onEntry: (relPath, event) =>
            this.noteAssetWrite(join(vaultDir, ...relPath.split('/')), event)
        })
        if (signal.aborted) return
        extractedPack = true
        done.add(pack.id)
        this.writeAssetSyncDone(vaultDir, installed.fingerprint, done)
      } catch (error) {
        if (signal.aborted) return
        throw error
      } finally {
        this.flushPendingAssetWrites()
        if (extractedPack) rmSync(partPath, { force: true })
      }
    }

    const removedOrphans = this.removeOrphanAssets(vaultDir)
    cleanupUnusedDownloadParts(this.publicBanksRoot)
    emit('done', {
      message:
        removedOrphans > 0
          ? `配图已全部同步（清理了 ${removedOrphans} 张已下架的旧图）`
          : '配图已全部同步'
    })
  }

  /**
   * 公共题库配图尚未落盘时按需从线上取这一张图片并落盘，返回落盘后的绝对路径。
   * 不是拆分布局、线上没有单图目录或取不到时返回 undefined，由调用方按「附件不存在」处理。
   */
  async fetchMissingCatalogAsset(
    realRoot: string,
    entry: AssetManifestEntry
  ): Promise<string | undefined> {
    // 前台取图优先：先打断后台分包下载让它让路，取完图再从断点续传
    this.onDemandActive += 1
    this.assetSyncLink.abort()
    this.assetSyncLink = new AbortController()
    try {
      return await this.fetchCatalogAssetNow(realRoot, entry)
    } finally {
      this.onDemandActive -= 1
      if (this.onDemandActive === 0) {
        for (const release of this.onDemandIdleWaiters.splice(0)) release()
      }
    }
  }

  private async fetchCatalogAssetNow(
    realRoot: string,
    entry: AssetManifestEntry
  ): Promise<string | undefined> {
    if (this.switchingBankDir) return undefined
    const installed = this.readInstalledInfo()
    const expectedSize = entry?.size
    if (
      !installed ||
      !entry ||
      !isSafeManifestFile(entry.file) ||
      !Number.isInteger(expectedSize) ||
      expectedSize <= 0
    ) {
      return undefined
    }
    const vaultDir = resolve(join(this.publicBanksRoot, installed.bankId))
    if (resolve(realRoot) !== vaultDir) return undefined
    const layout = this.readAssetLayout()
    const assetBase = layout?.assetBase
    if (!layout || layout.fingerprint !== installed.fingerprint || !assetBase) {
      return undefined
    }
    const target = resolve(join(vaultDir, ASSETS_DIR_NAME), ...entry.file.split('/'))
    await this.waitForAssetWrite(target)
    if (isCompleteFile(target, expectedSize)) return target
    const key = pathKey(target)
    const inFlight = this.assetFetchInFlight.get(key)
    if (inFlight) return inFlight
    const task = this.withAssetFetchSlot(async () => {
      if (isCompleteFile(target, expectedSize)) return target
      const response = await this.fetchImpl(
        this.artifactUrl({ file: `${assetBase}${entry.file}` }),
        {
          headers: { Accept: 'image/*', 'Accept-Encoding': 'identity' },
          signal: AbortSignal.timeout(ASSET_FETCH_TIMEOUT_MS)
        }
      )
      if (!response.ok || !response.body) throw new DownloadHttpError(response.status, '配图')
      const buffer = Buffer.from(await response.arrayBuffer())
      if (buffer.length !== expectedSize) {
        throw new DownloadSizeMismatchError('配图大小与清单不符')
      }
      // 产物文件名就是内容的 SHA-256：落盘前核对，杜绝缓存节点返回错文件
      const expectedSha = basename(entry.file, extname(entry.file)).toLowerCase()
      if (createHash('sha256').update(buffer).digest('hex') !== expectedSha) {
        throw new DownloadSizeMismatchError('配图内容校验失败')
      }
      if (this.switchingBankDir) return undefined
      const currentInstalled = this.readInstalledInfo()
      if (!currentInstalled || currentInstalled.fingerprint !== installed.fingerprint) {
        return undefined
      }
      mkdirSync(dirname(target), { recursive: true })
      const tempPath = `${target}.${process.pid}.${randomUUID().slice(0, 8)}.part`
      try {
        writeFileSync(tempPath, buffer)
        renameSync(tempPath, target)
      } catch (err) {
        try {
          rmSync(tempPath, { force: true })
        } catch {
          /* 忽略临时文件清理失败 */
        }
        throw err
      }
      return target
    }).finally(() => {
      this.assetFetchInFlight.delete(key)
    })
    this.assetFetchInFlight.set(key, task)
    return task
  }

  // ---- 后台写入与按需读取的协调 ----

  /** 前台按需取图全部结束后才放行，供后台分包下载在让路后续传 */
  private waitForOnDemandIdle(): Promise<void> {
    if (this.onDemandActive === 0) return Promise.resolve()
    return new Promise<void>((resolveWait) => {
      this.onDemandIdleWaiters.push(resolveWait)
    })
  }

  private noteAssetWrite(filePath: string, event: 'start' | 'done' | 'skipped'): void {
    const key = pathKey(filePath)
    if (event === 'start') {
      if (!this.pendingAssetWrites.has(key)) this.pendingAssetWrites.set(key, [])
      return
    }
    const waiters = this.pendingAssetWrites.get(key)
    this.pendingAssetWrites.delete(key)
    for (const waiter of waiters ?? []) waiter()
  }

  /** 解包结束或中断后放行所有等待者，避免读者卡在不会再完成的写入上 */
  private flushPendingAssetWrites(): void {
    const all = [...this.pendingAssetWrites.values()]
    this.pendingAssetWrites.clear()
    for (const waiters of all) for (const waiter of waiters) waiter()
  }

  private waitForAssetWrite(filePath: string): Promise<void> {
    const waiters = this.pendingAssetWrites.get(pathKey(filePath))
    if (!waiters) return Promise.resolve()
    return new Promise<void>((resolveWait) => {
      waiters.push(resolveWait)
    })
  }

  /** 按需取图的并发闸门：同一时刻最多 ASSET_FETCH_CONCURRENCY 个请求在途 */
  private withAssetFetchSlot<T>(task: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolveSlot, rejectSlot) => {
      const run = (): void => {
        this.assetFetchActive += 1
        task()
          .then(resolveSlot, rejectSlot)
          .finally(() => {
            this.assetFetchActive -= 1
            this.assetFetchQueue.shift()?.()
          })
      }
      if (this.assetFetchActive < ASSET_FETCH_CONCURRENCY) run()
      else this.assetFetchQueue.push(run)
    })
  }

  private readAssetSyncDone(vaultDir: string, fingerprint: string): Set<string> {
    try {
      const parsed = JSON.parse(readFileSync(join(vaultDir, ASSET_SYNC_PROGRESS_FILE), 'utf8')) as {
        fingerprint?: unknown
        done?: unknown
      }
      if (parsed?.fingerprint !== fingerprint || !Array.isArray(parsed.done)) return new Set()
      return new Set(parsed.done.filter((id): id is string => typeof id === 'string'))
    } catch {
      return new Set()
    }
  }

  private writeAssetSyncDone(vaultDir: string, fingerprint: string, done: Set<string>): void {
    const target = join(vaultDir, ASSET_SYNC_PROGRESS_FILE)
    const tempPath = `${target}.${process.pid}.tmp`
    writeFileSync(tempPath, `${JSON.stringify({ fingerprint, done: [...done].sort() })}\n`, 'utf8')
    renameSync(tempPath, target)
  }

  /** 配图全部到位后，清掉不再被附件清单引用的旧图片与残留临时文件 */
  private removeOrphanAssets(vaultDir: string): number {
    const assetsDir = join(vaultDir, ASSETS_DIR_NAME)
    let keep: Set<string>
    try {
      const parsed: unknown = JSON.parse(readFileSync(join(vaultDir, ASSET_MANIFEST_FILE), 'utf8'))
      if (!isAssetManifest(parsed)) return 0
      keep = new Set(Object.values(parsed.assets).map((entry) => entry.file))
    } catch {
      return 0
    }
    let removed = 0
    for (const shard of readdirSync(assetsDir, { withFileTypes: true })) {
      if (!shard.isDirectory()) continue
      const shardDir = join(assetsDir, shard.name)
      for (const file of readdirSync(shardDir, { withFileTypes: true })) {
        if (!file.isFile() || keep.has(`${shard.name}/${file.name}`)) continue
        rmSync(join(shardDir, file.name), { force: true })
        removed += 1
      }
    }
    return removed
  }
}
