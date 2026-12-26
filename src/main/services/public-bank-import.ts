import { createHash, randomUUID } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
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
  PublicBankAssetSyncProgress,
  PublicBankImportStatus,
  PublicBankInstalledInfo,
  PublicBankManifest,
  VaultInfo
} from '../../shared/contracts'
import { detectTarCodec, extractTarArchive } from '../utils/tar-gzip'
import { DatabaseService } from './database'
import {
  ASSET_FETCH_CONCURRENCY,
  ASSET_FETCH_TIMEOUT_MS,
  assertAllowedRemoteUrl,
  DEFAULT_STREAM_IDLE_TIMEOUT_MS,
  DownloadHttpError,
  DownloadSizeMismatchError,
  MANIFEST_FETCH_TIMEOUT_MS,
  PUBLIC_BANK_LAYOUT_META_KEY,
  PUBLIC_BANK_META_FILE,
  PUBLIC_BANK_STATE_META_KEY,
  PUBLIC_BANKS_DIR_NAME,
  resolvePublicBankManifestUrl,
  SAFE_BANK_ID_RE,
  validatePublicBankManifest,
  type DownloadPlan,
  type PublicBankAssetLayout,
  type PublicBankImporterOptions
} from './public-bank/manifest'
import {
  cleanupStaleTempEntries,
  cleanupUnusedDownloadParts,
  describeBytes,
  downloadPublicBankArtifact,
  isCompleteFile,
  messageOf,
  partFileNameForSha256,
  pathKey,
  readAssetSyncDone,
  removeOrphanAssets,
  writeAssetSyncDone
} from './public-bank/transfer'
import { QUESTION_PARSE_VERSION, VaultService } from './vault'

export {
  DEFAULT_PUBLIC_BANK_MANIFEST_URL,
  PUBLIC_BANK_META_FILE,
  resolvePublicBankManifestUrl,
  validatePublicBankManifest,
  type PublicBankImporterOptions
} from './public-bank/manifest'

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

  private downloadArtifact(
    params: Parameters<typeof downloadPublicBankArtifact>[1]
  ): Promise<void> {
    return downloadPublicBankArtifact(
      {
        fetchImpl: this.fetchImpl,
        publicBanksRoot: this.publicBanksRoot,
        streamIdleTimeoutMs: this.streamIdleTimeoutMs,
        retryDelayScale: this.retryDelayScale
      },
      params
    )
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
    const done = readAssetSyncDone(vaultDir, installed.fingerprint)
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
        writeAssetSyncDone(vaultDir, installed.fingerprint, done)
      } catch (error) {
        if (signal.aborted) return
        throw error
      } finally {
        this.flushPendingAssetWrites()
        if (extractedPack) rmSync(partPath, { force: true })
      }
    }

    const removedOrphans = removeOrphanAssets(vaultDir)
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
}
