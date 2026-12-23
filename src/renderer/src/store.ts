import { create } from 'zustand'
import type { AppSettings, BootstrapData, PublicBankImportStatus } from '@shared/contracts'
import { invoke } from './api'
import { getAppVersion } from './services/app-info'
import {
  checkAndroidRelease,
  readSkippedMobileVersion,
  writeSkippedMobileVersion,
  type MobileUpdateState
} from './services/mobile-update'
import { TransportError } from './transport/http-transport'

interface AppState {
  data?: BootstrapData
  loading: boolean
  error?: string
  /** 初始化失败是因为连不上服务器：网页端此时仍可打开已缓存的离线题包 */
  offline: boolean
  toast?: string
  publicBankStatus?: PublicBankImportStatus
  mobileUpdate?: MobileUpdateState
  mobileUpdateDialogOpen: boolean
  dismissedMobileBannerKey?: string
  zenMode: boolean
  isFullscreen: boolean
  initialize: (options?: { clearData?: boolean }) => Promise<void>
  refreshDashboard: () => Promise<void>
  refreshVault: () => Promise<void>
  refreshPublicBankStatus: (checkRemote?: boolean) => Promise<void>
  startPublicBankImport: (force?: boolean) => Promise<void>
  cancelPublicBankImport: () => Promise<void>
  setPublicBankStatus: (status: PublicBankImportStatus) => void
  updateSettings: (patch: Partial<AppSettings>) => Promise<void>
  syncSettings: (settings: AppSettings) => void
  toggleZenMode: () => void
  setZenMode: (value: boolean) => void
  setFullscreen: (value: boolean) => void
  clearError: () => void
  showToast: (message: string) => void
  clearToast: () => void
  checkMobileUpdate: (options?: { openDialog?: boolean; silent?: boolean }) => Promise<void>
  setMobileUpdateDialogOpen: (open: boolean) => void
  skipMobileUpdateVersion: (version: string) => void
  dismissMobileUpdateBanner: (key: string) => void
}

let toastTimer: ReturnType<typeof setTimeout> | undefined
let activeMobileCheck: Promise<void> | undefined

export const useAppStore = create<AppState>((set, get) => ({
  loading: true,
  offline: false,
  mobileUpdateDialogOpen: false,
  zenMode: false,
  isFullscreen: false,
  async initialize(options) {
    set(
      options?.clearData
        ? { data: undefined, loading: true, error: undefined }
        : { loading: true, error: undefined }
    )
    try {
      const data = await invoke<BootstrapData>({ method: 'bootstrap' })
      set({ data, loading: false, offline: false })
    } catch (error) {
      set({
        error: error instanceof Error ? error.message : '应用初始化失败',
        loading: false,
        // 只有网络没通才算离线；服务端报错时照旧显示失败页
        offline: error instanceof TransportError && error.kind === 'network'
      })
    }
  },
  async refreshDashboard() {
    if (!get().data) return get().initialize()
    try {
      const dashboard = await invoke<BootstrapData['dashboard']>({ method: 'dashboard.get' })
      set((state) => (state.data ? { data: { ...state.data, dashboard } } : state))
    } catch (error) {
      set({ error: error instanceof Error ? error.message : '刷新失败' })
    }
  },
  // 磁盘监听在主进程自动重索引后不推送事件，窗口重新获得焦点时拉一次活动库状态即可对齐计数
  async refreshVault() {
    if (!get().data) return
    try {
      const vault = await invoke<BootstrapData['vault'] | undefined>({ method: 'vault.active' })
      if (!vault) return
      set((state) =>
        state.data && vault.lastIndexedAt !== state.data.vault.lastIndexedAt
          ? { data: { ...state.data, vault } }
          : state
      )
    } catch {
      // 焦点刷新失败不打扰用户，下次焦点再试
    }
  },
  async refreshPublicBankStatus(checkRemote = false) {
    try {
      const status = await invoke<PublicBankImportStatus>({
        method: 'publicBank.status',
        params: { checkRemote }
      })
      set({ publicBankStatus: status })
    } catch {
      // 非桌面端或未就绪时静默忽略
    }
  },
  async startPublicBankImport(force = false) {
    const token = Date.now()
    set((state) => ({
      publicBankStatus: {
        phase: 'checking',
        running: true,
        installed: Boolean(state.publicBankStatus?.installed),
        ...(state.publicBankStatus?.installedBank
          ? { installedBank: state.publicBankStatus.installedBank }
          : {}),
        ...(state.publicBankStatus?.remoteManifest
          ? { remoteManifest: state.publicBankStatus.remoteManifest }
          : {}),
        updateAvailable: Boolean(state.publicBankStatus?.updateAvailable),
        progress: 0,
        message: '正在准备导入线上公共题库…'
      }
    }))
    try {
      const status = await invoke<PublicBankImportStatus>({
        method: 'publicBank.import',
        params: { force }
      })
      void token
      set((state) => {
        // 若事件通道已先一步推来终态或实际下载进度，避免被启动 RPC 的初始状态覆盖
        if (
          state.publicBankStatus &&
          !state.publicBankStatus.running &&
          (state.publicBankStatus.phase === 'completed' || state.publicBankStatus.phase === 'error')
        ) {
          return state
        }
        return { publicBankStatus: status }
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : '启动公共题库导入失败'
      set((state) => ({
        publicBankStatus: {
          phase: 'error',
          running: false,
          installed: Boolean(state.publicBankStatus?.installed),
          ...(state.publicBankStatus?.installedBank
            ? { installedBank: state.publicBankStatus.installedBank }
            : {}),
          updateAvailable: Boolean(state.publicBankStatus?.updateAvailable),
          error: message
        }
      }))
    }
  },
  async cancelPublicBankImport() {
    try {
      const status = await invoke<PublicBankImportStatus>({ method: 'publicBank.cancel' })
      set({ publicBankStatus: status })
    } catch {
      /* 忽略取消失败 */
    }
  },
  setPublicBankStatus(status) {
    set({ publicBankStatus: status })
  },
  async updateSettings(patch) {
    if (!get().data) return
    try {
      const settings = await invoke<AppSettings>({ method: 'settings.save', params: patch })
      set((state) => (state.data ? { data: { ...state.data, settings } } : state))
    } catch (error) {
      set({ error: error instanceof Error ? error.message : '设置保存失败' })
    }
  },
  syncSettings(settings) {
    set((state) => (state.data ? { data: { ...state.data, settings } } : state))
  },
  toggleZenMode() {
    set((state) => ({ zenMode: !state.zenMode }))
  },
  setZenMode(value) {
    set({ zenMode: value })
  },
  setFullscreen(value) {
    set({ isFullscreen: value })
  },
  clearError() {
    set({ error: undefined })
  },
  showToast(message) {
    if (toastTimer) clearTimeout(toastTimer)
    set({ toast: message })
    toastTimer = setTimeout(() => {
      set({ toast: undefined })
      toastTimer = undefined
    }, 3600)
  },
  clearToast() {
    if (toastTimer) clearTimeout(toastTimer)
    toastTimer = undefined
    set({ toast: undefined })
  },
  async checkMobileUpdate(options) {
    if (options?.openDialog) set({ mobileUpdateDialogOpen: true })
    if (activeMobileCheck) {
      await activeMobileCheck
      return
    }
    const prev = get().mobileUpdate
    if (!options?.silent) {
      set({
        mobileUpdate: {
          status: 'checking',
          currentVersion: prev?.currentVersion ?? getAppVersion(),
          skippedVersion: readSkippedMobileVersion() || prev?.skippedVersion
        }
      })
    }
    activeMobileCheck = (async () => {
      const result = await checkAndroidRelease()
      // 后台静默检查失败且已有之前状态时不打扰用户
      if (options?.silent && result.status === 'error' && prev) {
        return
      }
      set({ mobileUpdate: result })
    })().finally(() => {
      activeMobileCheck = undefined
    })
    await activeMobileCheck
  },
  setMobileUpdateDialogOpen(open) {
    set({ mobileUpdateDialogOpen: open })
  },
  skipMobileUpdateVersion(version) {
    const skipped = writeSkippedMobileVersion(version)
    set((state) => ({
      mobileUpdateDialogOpen: false,
      mobileUpdate: state.mobileUpdate
        ? { ...state.mobileUpdate, skippedVersion: skipped }
        : undefined
    }))
  },
  dismissMobileUpdateBanner(key) {
    set({ dismissedMobileBannerKey: key })
  }
}))
