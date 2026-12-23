import { createRequire } from 'node:module'
import type { AppUpdateStatus } from '../../shared/contracts'
import { fetchReleaseNotes, resolveUpdateFeed } from './update-feed'

// electron-updater 是 CommonJS 包，用 createRequire 兼容 ESM 主进程
const nodeRequire = createRequire(import.meta.url)

// E2E 场景驱动的 mock 更新器：WORKBENCH_E2E=1 时替换真实 autoUpdater，
// IPC 行为保持一致（check/download/install 事件流），由场景变量驱动结果。
export function createE2EMockUpdater(scenario: string) {
  const listeners = new Map<string, Array<(payload?: unknown) => void>>()
  const on = (event: string, cb: (payload?: unknown) => void): void => {
    const list = listeners.get(event) ?? []
    list.push(cb)
    listeners.set(event, list)
  }
  const emit = (event: string, payload?: unknown): void => {
    for (const cb of listeners.get(event) ?? []) cb(payload)
  }
  return {
    autoDownload: false,
    autoInstallOnAppQuit: false,
    logger: null,
    on,
    async checkForUpdates() {
      emit('checking-for-update')
      if (scenario === 'error') {
        const error = new Error('模拟更新服务不可用')
        emit('error', error)
        throw error
      }
      if (scenario === 'available') emit('update-available', { version: '9.9.9' })
      else emit('update-not-available')
      return null
    },
    async downloadUpdate() {
      if (scenario !== 'available') {
        emit('update-not-available')
        return null
      }
      emit('download-progress', { percent: 42 })
      emit('download-progress', { percent: 100 })
      emit('update-downloaded')
      return null
    },
    quitAndInstall() {
      // E2E 不做真实安装；downloaded 状态保留供断言
    }
  }
}

type AutoUpdaterInstance = typeof import('electron-updater').autoUpdater

export interface UpdateManagerOptions {
  isE2EMode: boolean
  e2eScenario: string
  getCurrentVersion: () => string
  onStatusChange?: (status: AppUpdateStatus) => void
  autoUpdater?: Partial<AutoUpdaterInstance>
  resolveFeed?: typeof resolveUpdateFeed
  loadReleaseNotes?: typeof fetchReleaseNotes
}

/** 自动更新器封装：E2E 模式使用可控 mock，正式包使用 electron-updater 并自动探测国内镜像/GitHub。 */
export class UpdateManager {
  private readonly autoUpdater: AutoUpdaterInstance
  private activeCheckPromise: Promise<AppUpdateStatus> | null = null
  private autoCheckTimer: ReturnType<typeof setTimeout> | null = null
  private hasChecked = false
  private isSetup = false
  private updateStatus: Omit<AppUpdateStatus, 'currentVersion'> = {
    checking: false,
    available: false,
    downloading: false,
    downloaded: false
  }

  constructor(private readonly options: UpdateManagerOptions) {
    if (options.autoUpdater) {
      this.autoUpdater = options.autoUpdater as AutoUpdaterInstance
    } else if (options.isE2EMode) {
      // mock 更新器只在 isE2EMode 下启用；正式包始终使用真实 electron-updater
      this.autoUpdater = createE2EMockUpdater(options.e2eScenario) as unknown as AutoUpdaterInstance
    } else {
      const electronUpdater = nodeRequire('electron-updater') as typeof import('electron-updater')
      this.autoUpdater = electronUpdater.autoUpdater
    }
  }

  private emitStatus(): void {
    this.options.onStatusChange?.(this.getStatus())
  }

  setup(): void {
    if (this.isSetup) return
    this.isSetup = true
    this.autoUpdater.autoDownload = false
    this.autoUpdater.autoInstallOnAppQuit = true
    this.autoUpdater.logger = null

    this.autoUpdater.on('checking-for-update', () => {
      this.updateStatus = { ...this.updateStatus, checking: true, error: undefined }
    })
    this.autoUpdater.on('update-available', (info) => {
      this.updateStatus = {
        ...this.updateStatus,
        checking: false,
        available: true,
        downloaded: false,
        progress: undefined,
        version: info.version,
        error: undefined
      }
    })
    this.autoUpdater.on('update-not-available', () => {
      this.updateStatus = {
        ...this.updateStatus,
        checking: false,
        available: false,
        downloaded: false,
        progress: undefined,
        error: undefined
      }
    })
    this.autoUpdater.on('download-progress', (progress) => {
      this.updateStatus = {
        ...this.updateStatus,
        downloading: true,
        progress: Math.round(progress.percent)
      }
      this.emitStatus()
    })
    this.autoUpdater.on('update-downloaded', () => {
      this.updateStatus = {
        ...this.updateStatus,
        downloading: false,
        downloaded: true,
        progress: 100
      }
      this.emitStatus()
    })
    this.autoUpdater.on('error', (error) => {
      const wasDownloading = this.updateStatus.downloading
      this.updateStatus = {
        ...this.updateStatus,
        checking: false,
        downloading: false,
        downloaded: false,
        error: error.message
      }
      if (wasDownloading) this.emitStatus()
    })
  }

  getStatus(): AppUpdateStatus {
    return { ...this.updateStatus, currentVersion: this.options.getCurrentVersion() }
  }

  scheduleAutoCheck(delayMs: number): void {
    this.cancelScheduledCheck()
    if (
      this.hasChecked ||
      this.activeCheckPromise ||
      this.updateStatus.checking ||
      this.updateStatus.downloading ||
      this.updateStatus.downloaded
    ) {
      return
    }
    this.autoCheckTimer = setTimeout(
      () => {
        this.autoCheckTimer = null
        void this.check()
      },
      Math.max(0, delayMs)
    )
    this.autoCheckTimer.unref?.()
  }

  cancelScheduledCheck(): void {
    if (!this.autoCheckTimer) return
    clearTimeout(this.autoCheckTimer)
    this.autoCheckTimer = null
  }

  dispose(): void {
    this.cancelScheduledCheck()
  }

  async check(): Promise<AppUpdateStatus> {
    this.cancelScheduledCheck()
    // 正在下载或已就绪的安装包状态不再被检查覆盖
    if (this.updateStatus.downloading || this.updateStatus.downloaded) {
      return this.getStatus()
    }
    // 并发检查共用同一 Promise，避免后台静默检查与手动点击竞态返回 checking=true
    if (this.activeCheckPromise) {
      return this.activeCheckPromise
    }
    this.activeCheckPromise = this.runCheck().finally(() => {
      this.activeCheckPromise = null
    })
    return this.activeCheckPromise
  }

  private async runCheck(): Promise<AppUpdateStatus> {
    try {
      this.updateStatus = {
        ...this.updateStatus,
        checking: true,
        error: undefined,
        releaseNotes: undefined
      }
      // 网络自动探测：cnb 可达且版本不落后 → 从国内镜像检查；否则回退 GitHub
      // （E2E 模式下跳过真实探测：检查结果由 mock updater 决定）
      const resolveFeed = this.options.resolveFeed ?? resolveUpdateFeed
      const loadReleaseNotes = this.options.loadReleaseNotes ?? fetchReleaseNotes
      const feed = await resolveFeed(fetch, { probeDisabled: this.options.isE2EMode })
      if (!this.options.isE2EMode && typeof this.autoUpdater.setFeedURL === 'function') {
        if (feed.provider === 'generic' && feed.url) {
          this.autoUpdater.setFeedURL({ provider: 'generic', url: feed.url })
        } else {
          this.autoUpdater.setFeedURL({
            provider: 'github',
            owner: 'nghqqa',
            repo: 'tizhou'
          })
        }
      }
      this.updateStatus = {
        ...this.updateStatus,
        source: feed.source
      }
      await this.autoUpdater.checkForUpdates()
      if (this.updateStatus.available && this.updateStatus.version) {
        const notes = await loadReleaseNotes(this.updateStatus.version, feed.source, fetch, {
          probeDisabled: this.options.isE2EMode
        })
        if (notes) this.updateStatus = { ...this.updateStatus, releaseNotes: notes }
      }
      // 未打包开发态下 electron-updater 直接返回 null 且不派发事件，这里兜底复位 checking
      this.updateStatus = { ...this.updateStatus, checking: false }
      this.hasChecked = true
      this.emitStatus()
      return this.getStatus()
    } catch (error) {
      const message = error instanceof Error ? error.message : '检查更新失败'
      this.updateStatus = { ...this.updateStatus, checking: false, error: message }
      this.hasChecked = true
      this.emitStatus()
      return this.getStatus()
    }
  }

  async download(): Promise<AppUpdateStatus> {
    try {
      // 防重入：仅在「发现更新且未在下载、未下载完成」时允许发起下载
      if (
        !this.updateStatus.available ||
        this.updateStatus.downloading ||
        this.updateStatus.downloaded
      )
        return this.getStatus()
      this.updateStatus = { ...this.updateStatus, downloading: true, error: undefined }
      this.emitStatus()
      await this.autoUpdater.downloadUpdate()
      return this.getStatus()
    } catch (error) {
      const hadDownloading = this.updateStatus.downloading
      const message = error instanceof Error ? error.message : '下载更新失败'
      this.updateStatus = { ...this.updateStatus, downloading: false, error: message }
      if (hadDownloading) this.emitStatus()
      return this.getStatus()
    }
  }

  install(): AppUpdateStatus {
    // 未下载完成不允许安装（安装失败不会卡状态：error 事件会把 downloaded 复位）
    if (!this.updateStatus.downloaded) return this.getStatus()
    this.autoUpdater.quitAndInstall()
    return { ...this.updateStatus, currentVersion: this.options.getCurrentVersion() }
  }
}
