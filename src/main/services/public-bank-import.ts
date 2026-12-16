import { createHash, randomUUID } from 'node:crypto'
import {
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { join, resolve } from 'node:path'
import { ASSET_MANIFEST_FILE, ASSETS_DIR_NAME, isAssetManifest } from '../../server/bank/assets'
import { openCatalog } from '../../server/bank/catalog'
import type {
  PublicBankImportStatus,
  PublicBankInstalledInfo,
  PublicBankManifest,
  VaultInfo
} from '../../shared/contracts'
import { extractTarGz } from '../utils/tar-gzip'
import { DatabaseService } from './database'
import { QUESTION_PARSE_VERSION, VaultService } from './vault'

export const DEFAULT_PUBLIC_BANK_MANIFEST_URL =
  'https://tizhou.nghqqa.cn/downloads/tizhou-public-bank.json'
export const PUBLIC_BANK_META_FILE = '.tizhou-public-bank.json'
const PUBLIC_BANKS_DIR_NAME = 'public-banks'
const PUBLIC_BANK_STATE_META_KEY = 'public_bank_state'
const MAX_BUNDLE_BYTES = 2.5 * 1024 * 1024 * 1024
const MANIFEST_FETCH_TIMEOUT_MS = 15_000
const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 45_000
const SAFE_BANK_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/i
const HEX_SHA256_RE = /^[0-9a-f]{64}$/i
const HEX_FINGERPRINT_RE = /^[0-9a-f]{16,128}$/i

export interface PublicBankImporterOptions {
  manifestUrl?: string
  fetchImpl?: typeof fetch
  onStatusChange?: (status: PublicBankImportStatus) => void
  streamIdleTimeoutMs?: number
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
    ...(typeof raw.uncompressedBytes === 'number' && Number.isFinite(raw.uncompressedBytes)
      ? { uncompressedBytes: raw.uncompressedBytes }
      : {})
  }
}

export function resolvePublicBankManifestUrl(override?: string): string {
  const configured = override?.trim() || process.env.TIZHOU_PUBLIC_BANK_URL?.trim()
  return configured || DEFAULT_PUBLIC_BANK_MANIFEST_URL
}

/** 清理上一次异常中断遗留的临时目录或未下完分片 */
function cleanupStaleTempEntries(root: string): void {
  if (!existsSync(root)) return
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (
      entry.name.startsWith('.staging-') ||
      entry.name.startsWith('.download-') ||
      entry.name.startsWith('.backup-') ||
      entry.name.startsWith('.catalog-') ||
      entry.name.startsWith('.failed-')
    ) {
      rmSync(join(root, entry.name), { recursive: true, force: true })
    }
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
  private readonly publicBanksRoot: string
  private activeImport: Promise<PublicBankImportStatus> | null = null
  private activeAbort: AbortController | null = null
  private status: PublicBankImportStatus

  constructor(
    private readonly database: DatabaseService,
    private readonly vaults: VaultService,
    dataDirectory: string,
    private readonly options: PublicBankImporterOptions = {}
  ) {
    this.fetchImpl = options.fetchImpl ?? fetch
    this.streamIdleTimeoutMs = options.streamIdleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS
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

  private emit(next: PublicBankImportStatus): PublicBankImportStatus {
    this.status = next
    this.options.onStatusChange?.(this.status)
    return this.status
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
    if (!this.activeAbort || !this.activeImport) {
      return this.status
    }
    this.activeAbort.abort()
    const installed = this.readInstalledInfo()
    return this.emit({
      phase: 'cancelled',
      running: false,
      installed: Boolean(installed),
      ...(installed ? { installedBank: installed } : {}),
      remoteManifest: this.status.remoteManifest,
      updateAvailable: this.computeUpdateAvailable(installed, this.status.remoteManifest),
      message: '已取消公共题库导入'
    })
  }

  async waitForIdle(): Promise<PublicBankImportStatus> {
    if (this.activeImport) {
      return this.activeImport
    }
    return this.status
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

  private async downloadBundle(params: {
    bundleUrl: string
    destPath: string
    expectedBytes: number
    expectedSha256: string
    signal: AbortSignal
    installed?: PublicBankInstalledInfo
    remoteManifest: PublicBankManifest
  }): Promise<void> {
    const response = await this.fetchImpl(params.bundleUrl, {
      headers: { 'Cache-Control': 'no-cache' },
      signal: params.signal
    })
    if (!response.ok || !response.body) {
      throw new Error(`下载公共题库包失败（HTTP ${response.status}）`)
    }
    const contentLengthHeader = response.headers.get('content-length')
    if (contentLengthHeader) {
      const parsedLength = Number(contentLengthHeader)
      if (
        Number.isFinite(parsedLength) &&
        parsedLength > 0 &&
        parsedLength !== params.expectedBytes
      ) {
        throw new Error(
          `下载文件大小与清单不符（期望 ${params.expectedBytes}，实得 ${parsedLength}）`
        )
      }
    }

    mkdirSync(this.publicBanksRoot, { recursive: true })
    const hash = createHash('sha256')
    const out = createWriteStream(params.destPath, { flags: 'w' })
    const reader = response.body.getReader()
    let downloadedBytes = 0
    let lastEmitTime = 0
    let lastPercent = -1

    const readChunkWithTimeout = async (): Promise<ReadableStreamReadResult<Uint8Array>> => {
      if (params.signal.aborted) throw new Error('导入已取消')
      return await new Promise<ReadableStreamReadResult<Uint8Array>>(
        (resolveChunk, rejectChunk) => {
          let settled = false
          const cleanup = (): void => {
            clearTimeout(idleTimer)
            params.signal.removeEventListener('abort', onAbort)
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
            rejectChunk(new Error('下载公共题库超时（网络长时间无响应）'))
          }, this.streamIdleTimeoutMs)
          params.signal.addEventListener('abort', onAbort, { once: true })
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
        downloadedBytes += chunk.length
        if (downloadedBytes > params.expectedBytes) {
          throw new Error('下载文件超出清单声明体积，已中止以防损坏')
        }
        hash.update(chunk)
        if (!out.write(chunk)) {
          await new Promise<void>((resolveDrain, rejectDrain) => {
            out.once('drain', resolveDrain)
            out.once('error', rejectDrain)
          })
        }
        const nowMs = Date.now()
        const percent = Math.min(
          99,
          Math.floor((downloadedBytes / Math.max(1, params.expectedBytes)) * 100)
        )
        if (percent !== lastPercent || nowMs - lastEmitTime >= 250) {
          lastPercent = percent
          lastEmitTime = nowMs
          this.emit({
            phase: 'downloading',
            running: true,
            installed: Boolean(params.installed),
            ...(params.installed ? { installedBank: params.installed } : {}),
            remoteManifest: params.remoteManifest,
            updateAvailable: true,
            progress: percent,
            downloadedBytes,
            totalBytes: params.expectedBytes,
            message: '正在下载公共题库资源包…'
          })
        }
      }
      await new Promise<void>((resolveClose, rejectClose) => {
        out.once('error', rejectClose)
        out.end(() => resolveClose())
      })
    } catch (error) {
      out.destroy()
      await reader.cancel().catch(() => {})
      throw error
    }

    if (downloadedBytes !== params.expectedBytes) {
      throw new Error(
        `下载未完成或大小不符（实收 ${downloadedBytes} / 期望 ${params.expectedBytes}）`
      )
    }
    this.emit({
      phase: 'verifying',
      running: true,
      installed: Boolean(params.installed),
      ...(params.installed ? { installedBank: params.installed } : {}),
      remoteManifest: params.remoteManifest,
      updateAvailable: true,
      progress: 100,
      downloadedBytes,
      totalBytes: params.expectedBytes,
      message: '正在校验压缩包完整性（SHA-256）…'
    })
    const actualSha = hash.digest('hex').toLowerCase()
    if (actualSha !== params.expectedSha256.toLowerCase()) {
      throw new Error('公共题库压缩包 SHA-256 校验失败，可能传输受损，请重试')
    }
  }

  private async runImport(signal: AbortSignal, force: boolean): Promise<PublicBankImportStatus> {
    const installed = this.readInstalledInfo()
    let remoteManifest: PublicBankManifest | undefined
    const jobId = randomUUID()
    mkdirSync(this.publicBanksRoot, { recursive: true })
    const partPath = join(this.publicBanksRoot, `.download-${jobId}.tar.gz.part`)
    const stagingDir = join(this.publicBanksRoot, `.staging-${jobId}`)
    const stagingCatalogPath = join(this.publicBanksRoot, `.catalog-${jobId}.sqlite`)
    const backupDir = join(this.publicBanksRoot, `.backup-${jobId}`)
    let movedToTarget = false
    let movedOldToBackup = false
    let targetDir = ''

    try {
      remoteManifest = await this.fetchManifest(signal)
      if (signal.aborted) throw new Error('导入已取消')

      // 本地已有同指纹公共题库且文件完整时直接切换到它，避免重复下载数百 MB
      if (installed && installed.fingerprint === remoteManifest.fingerprint && !force) {
        const currentVault = this.database.getActiveVault()
        if (!currentVault || currentVault.id !== installed.vaultId) {
          this.database.switchVault(installed.vaultId)
          this.vaults.startWatching()
        }
        return this.emit({
          phase: 'completed',
          running: false,
          installed: true,
          installedBank: installed,
          remoteManifest,
          updateAvailable: false,
          progress: 100,
          message: `已启用本地最新公共题库（${installed.questionCount} 题 · ${installed.documentCount} 文档）`
        })
      }

      const manifestBase = assertAllowedRemoteUrl(this.manifestUrl(), '公共题库清单')
      const bundleUrl = assertAllowedRemoteUrl(
        new URL(remoteManifest.bundleFile, manifestBase).toString(),
        '公共题库资源包'
      ).toString()

      this.emit({
        phase: 'downloading',
        running: true,
        installed: Boolean(installed),
        ...(installed ? { installedBank: installed } : {}),
        remoteManifest,
        updateAvailable: true,
        progress: 0,
        downloadedBytes: 0,
        totalBytes: remoteManifest.bytes,
        message: '正在下载公共题库资源包…'
      })

      await this.downloadBundle({
        bundleUrl,
        destPath: partPath,
        expectedBytes: remoteManifest.bytes,
        expectedSha256: remoteManifest.sha256,
        signal,
        installed,
        remoteManifest
      })
      if (signal.aborted) throw new Error('导入已取消')

      this.emit({
        phase: 'extracting',
        running: true,
        installed: Boolean(installed),
        ...(installed ? { installedBank: installed } : {}),
        remoteManifest,
        updateAvailable: true,
        message: '正在解包题库与图片资源…'
      })

      const expectedUncompressed = remoteManifest.uncompressedBytes ?? 0
      let lastExtractEmit = 0
      await extractTarGz({
        archivePath: partPath,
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
          this.emit({
            phase: 'extracting',
            running: true,
            installed: Boolean(installed),
            ...(installed ? { installedBank: installed } : {}),
            remoteManifest,
            updateAvailable: true,
            ...(pct !== undefined ? { progress: pct } : {}),
            message: `正在解包资源（已处理 ${files} 个文件）…`
          })
        }
      })
      rmSync(partPath, { force: true })
      if (signal.aborted) throw new Error('导入已取消')

      this.emit({
        phase: 'importing',
        running: true,
        installed: Boolean(installed),
        ...(installed ? { installedBank: installed } : {}),
        remoteManifest,
        updateAvailable: true,
        message: '正在校验并写入本地 SQLite 题库…'
      })

      const extractedCatalogPath = join(stagingDir, 'catalog.sqlite')
      const extractedManifestPath = join(stagingDir, ASSET_MANIFEST_FILE)
      if (!existsSync(extractedCatalogPath) || !existsSync(extractedManifestPath)) {
        throw new Error('压缩包内容不完整（缺少 catalog.sqlite 或 asset-manifest.json）')
      }
      const { db: validatedCatalog, summary } = openCatalog(extractedCatalogPath)
      validatedCatalog.close()

      if (summary.bankId !== remoteManifest.bankId) {
        throw new Error(`公共题库包 ID 不一致（${summary.bankId} != ${remoteManifest.bankId}）`)
      }
      if (summary.fingerprint !== remoteManifest.fingerprint) {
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
        bankId: remoteManifest.bankId,
        vaultId: summary.vault.id,
        name: remoteManifest.name,
        fingerprint: remoteManifest.fingerprint,
        builtAt: remoteManifest.builtAt,
        questionCount: summary.questionCount,
        documentCount: summary.documentCount,
        importedAt: nowIso
      }
      writeFileSync(
        join(stagingDir, PUBLIC_BANK_META_FILE),
        `${JSON.stringify(nextInstalled, null, 2)}\n`,
        'utf8'
      )

      targetDir = join(this.publicBanksRoot, remoteManifest.bankId)
      const previousVault = this.database.listVaults().find((v) => v.id === summary.vault.id)

      this.vaults.stopWatching()
      this.vaults.clearManifestCache()

      if (existsSync(targetDir)) {
        if (lstatSync(targetDir).isSymbolicLink()) {
          throw new Error('检测到公共题库目录为符号链接，已拒绝覆盖')
        }
        renameSync(targetDir, backupDir)
        movedOldToBackup = true
      }
      renameSync(stagingDir, targetDir)
      movedToTarget = true

      const targetVault: VaultInfo = {
        id: summary.vault.id,
        name: remoteManifest.name,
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

      rmSync(stagingCatalogPath, { force: true })
      if (movedOldToBackup && existsSync(backupDir)) {
        rmSync(backupDir, { recursive: true, force: true })
        movedOldToBackup = false
      }
      this.vaults.startWatching()

      return this.emit({
        phase: 'completed',
        running: false,
        installed: true,
        installedBank: nextInstalled,
        remoteManifest,
        updateAvailable: false,
        progress: 100,
        message: `公共题库导入完成：新增 ${importResult.added} 题，更新 ${importResult.updated} 题，当前共 ${importResult.questionCount} 题 · ${importResult.documentCount} 文档`
      })
    } catch (error) {
      if (movedToTarget && targetDir && existsSync(targetDir)) {
        const failedDir = join(this.publicBanksRoot, `.failed-${jobId}`)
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
      rmSync(partPath, { force: true })
      rmSync(stagingDir, { recursive: true, force: true })
      rmSync(stagingCatalogPath, { force: true })
    }
  }
}
