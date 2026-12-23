import type { BackButtonListenerEvent } from '@capacitor/app'
import { Capacitor, type PluginListenerHandle } from '@capacitor/core'
import type { Directory, Encoding } from '@capacitor/filesystem'
import type { ImpactStyle } from '@capacitor/haptics'
import type { ConnectionStatus } from '@capacitor/network'
import type { Style as StatusBarStyle } from '@capacitor/status-bar'
import {
  AUTH_IDENTITY_STORAGE_KEY,
  AUTH_TOKEN_STORAGE_KEY,
  type AuthIdentity
} from '@shared/server-protocol'
import { SHELL_TABS } from '../services/shell-mode'

/** 与 theme-color.ts 保持一致的浅色/深色状态栏底色 */
export const STATUS_BAR_COLOR_LIGHT = '#f5f1e8'
export const STATUS_BAR_COLOR_DARK = '#151412'

/** 底部根 Tab 路径集合：Android 返回键命中这些路径时走「再按一次退出」逻辑 */
export const ROOT_TAB_PATHS = new Set<string>(SHELL_TABS.map((tab) => tab.path))

/** 再按一次退出应用的时间窗口（毫秒） */
export const DOUBLE_BACK_EXIT_WINDOW_MS = 2000

export type HapticFeedbackKind = 'selection' | 'submit'

export interface ShareTextFileOptions {
  fileName: string
  content: string
  title?: string
  text?: string
}

export interface ShareTextFileResult {
  shared: boolean
  cancelled?: boolean
  fileName: string
  uri?: string
}

export interface CapacitorAuthStorage {
  getToken: () => Promise<string | null>
  setToken: (token: string | null | undefined) => void
  getIdentity: () => Promise<AuthIdentity | null>
  setIdentity: (identity: AuthIdentity | null) => void
}

/** 可注入的 Capacitor 原生插件适配层：生产环境走官方插件，单测可完全 mock */
export interface CapacitorPluginsAdapter {
  isNativePlatform(): boolean
  getPlatform(): string
  preferences: {
    get(options: { key: string }): Promise<{ value: string | null }>
    set(options: { key: string; value: string }): Promise<void>
    remove(options: { key: string }): Promise<void>
  }
  statusBar: {
    setStyle(options: { style: StatusBarStyle }): Promise<void>
    setBackgroundColor(options: { color: string }): Promise<void>
    setOverlaysWebView(options: { overlay: boolean }): Promise<void>
  }
  app: {
    addListener(
      eventName: 'backButton',
      listenerFunc: (event: BackButtonListenerEvent) => void
    ): Promise<PluginListenerHandle>
    exitApp(): Promise<void>
  }
  haptics: {
    impact(options: { style: ImpactStyle }): Promise<void>
  }
  filesystem: {
    writeFile(options: {
      path: string
      data: string
      directory?: Directory
      encoding?: Encoding
      recursive?: boolean
    }): Promise<{ uri: string }>
    getUri(options: { path: string; directory: Directory }): Promise<{ uri: string }>
  }
  share: {
    share(options: {
      title?: string
      text?: string
      url?: string
      files?: string[]
      dialogTitle?: string
    }): Promise<{ activityType?: string }>
  }
  network: {
    getStatus(): Promise<ConnectionStatus>
    addListener(
      eventName: 'networkStatusChange',
      listenerFunc: (status: ConnectionStatus) => void
    ): Promise<PluginListenerHandle>
  }
}

/** 与官方插件 enum 运行时取值保持一致，避免顶层静态引入原生插件包 */
const STATUS_BAR_STYLE = {
  Dark: 'DARK' as StatusBarStyle,
  Light: 'LIGHT' as StatusBarStyle
}
const IMPACT_STYLE = {
  Light: 'LIGHT' as ImpactStyle,
  Medium: 'MEDIUM' as ImpactStyle
}
const FILESYSTEM_DIRECTORY_CACHE = 'CACHE' as Directory
const FILESYSTEM_ENCODING_UTF8 = 'utf8' as Encoding

/** 仅在真正进入 Capacitor 原生环境时按需加载插件实现，失败时允许后续重试 */
function createLazyPlugin<T>(load: () => Promise<T>): () => Promise<T> {
  let pending: Promise<T> | undefined
  return () => {
    if (!pending) {
      pending = load().catch((error: unknown) => {
        pending = undefined
        throw error
      })
    }
    return pending
  }
}

const loadPreferences = createLazyPlugin<CapacitorPluginsAdapter['preferences']>(() =>
  import('@capacitor/preferences').then((mod) => mod.Preferences)
)
const loadStatusBar = createLazyPlugin<CapacitorPluginsAdapter['statusBar']>(() =>
  import('@capacitor/status-bar').then((mod) => mod.StatusBar)
)
const loadApp = createLazyPlugin<CapacitorPluginsAdapter['app']>(() =>
  import('@capacitor/app').then((mod) => mod.App)
)
const loadHaptics = createLazyPlugin<CapacitorPluginsAdapter['haptics']>(() =>
  import('@capacitor/haptics').then((mod) => mod.Haptics)
)
const loadFilesystem = createLazyPlugin<CapacitorPluginsAdapter['filesystem']>(() =>
  import('@capacitor/filesystem').then((mod) => mod.Filesystem)
)
const loadShare = createLazyPlugin<CapacitorPluginsAdapter['share']>(() =>
  import('@capacitor/share').then((mod) => mod.Share)
)
const loadNetwork = createLazyPlugin<CapacitorPluginsAdapter['network']>(() =>
  import('@capacitor/network').then((mod) => mod.Network)
)

const defaultAdapter: CapacitorPluginsAdapter = {
  isNativePlatform: () => {
    try {
      return Capacitor.isNativePlatform()
    } catch {
      return false
    }
  },
  getPlatform: () => {
    try {
      return Capacitor.getPlatform()
    } catch {
      return 'web'
    }
  },
  preferences: {
    get: async (options) => (await loadPreferences()).get(options),
    set: async (options) => (await loadPreferences()).set(options),
    remove: async (options) => (await loadPreferences()).remove(options)
  },
  statusBar: {
    setStyle: async (options) => (await loadStatusBar()).setStyle(options),
    setBackgroundColor: async (options) => (await loadStatusBar()).setBackgroundColor(options),
    setOverlaysWebView: async (options) => (await loadStatusBar()).setOverlaysWebView(options)
  },
  app: {
    addListener: async (eventName, listenerFunc) =>
      (await loadApp()).addListener(eventName, listenerFunc),
    exitApp: async () => (await loadApp()).exitApp()
  },
  haptics: {
    impact: async (options) => (await loadHaptics()).impact(options)
  },
  filesystem: {
    writeFile: async (options) => (await loadFilesystem()).writeFile(options),
    getUri: async (options) => (await loadFilesystem()).getUri(options)
  },
  share: {
    share: async (options) => (await loadShare()).share(options)
  },
  network: {
    getStatus: async () => (await loadNetwork()).getStatus(),
    addListener: async (eventName, listenerFunc) =>
      (await loadNetwork()).addListener(eventName, listenerFunc)
  }
}

let activeAdapter: CapacitorPluginsAdapter = defaultAdapter

/** 仅供单元测试替换 Capacitor 插件实现；传 undefined 恢复默认官方插件 */
export function setCapacitorAdapterForTest(adapter?: CapacitorPluginsAdapter): void {
  activeAdapter = adapter ?? defaultAdapter
}

/** 当前是否运行在 Capacitor 原生壳（Android / iOS）中 */
export function isCapacitorNative(adapter: CapacitorPluginsAdapter = activeAdapter): boolean {
  try {
    return adapter.isNativePlatform()
  } catch {
    return false
  }
}

/** 当前 Capacitor 平台名称：android / ios / web */
export function getCapacitorPlatform(adapter: CapacitorPluginsAdapter = activeAdapter): string {
  try {
    return adapter.getPlatform()
  } catch {
    return 'web'
  }
}

// ─────────────────────── 1. 持久化凭据（Preferences） ───────────────────────

function isAuthIdentity(value: unknown): value is AuthIdentity {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as Record<string, unknown>
  return (
    typeof candidate.userId === 'string' &&
    (candidate.kind === 'guest' || candidate.kind === 'user')
  )
}

function readLegacyLocalStorage(key: string): string | null {
  if (typeof localStorage === 'undefined') return null
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

function removeLegacyLocalStorage(key: string): void {
  if (typeof localStorage === 'undefined') return
  try {
    localStorage.removeItem(key)
  } catch {
    // 忽略存储受限异常
  }
}

/**
 * 为 HttpTransport 提供基于 @capacitor/preferences 的持久化凭据存取器。
 * - 写入时同步更新内存镜像并异步落盘到原生 Preferences，避免 WebView 清理 localStorage 掉登录；
 * - 首次读取若 Preferences 为空，尝试从旧 localStorage 平滑迁移一次；
 * - 任何原生存储异常均安全吞掉，不阻塞会话主流程。
 */
export function createCapacitorAuthStorage(
  adapter: CapacitorPluginsAdapter = activeAdapter
): CapacitorAuthStorage {
  let tokenHydrated = false
  let cachedToken: string | null = null
  let identityHydrated = false
  let cachedIdentity: AuthIdentity | null = null
  // 串行写队列：保证 login -> logout -> login 等快速操作按 FIFO 顺序落盘，防止旧写入晚到覆盖新令牌
  let writeChain: Promise<void> = Promise.resolve()

  const persist = (key: string, value: string | null): void => {
    writeChain = writeChain
      .then(async () => {
        if (value) await adapter.preferences.set({ key, value })
        else await adapter.preferences.remove({ key })
      })
      .catch(() => {
        // 原生持久化失败时至少本次会话仍保存在内存里
      })
  }

  return {
    getToken: async () => {
      if (tokenHydrated) return cachedToken
      try {
        const { value } = await adapter.preferences.get({ key: AUTH_TOKEN_STORAGE_KEY })
        if (value) {
          cachedToken = value
          tokenHydrated = true
          return cachedToken
        }
      } catch {
        // 降级检查旧存储
      }
      const migrated = readLegacyLocalStorage(AUTH_TOKEN_STORAGE_KEY)
      cachedToken = migrated || null
      tokenHydrated = true
      if (migrated) {
        persist(AUTH_TOKEN_STORAGE_KEY, migrated)
        removeLegacyLocalStorage(AUTH_TOKEN_STORAGE_KEY)
      }
      return cachedToken
    },
    setToken: (token) => {
      const normalized = token?.trim() ? token : null
      cachedToken = normalized
      tokenHydrated = true
      persist(AUTH_TOKEN_STORAGE_KEY, normalized)
      if (!normalized) removeLegacyLocalStorage(AUTH_TOKEN_STORAGE_KEY)
    },
    getIdentity: async () => {
      if (identityHydrated) return cachedIdentity
      let raw: string | null = null
      try {
        const { value } = await adapter.preferences.get({ key: AUTH_IDENTITY_STORAGE_KEY })
        raw = value
      } catch {
        raw = null
      }
      if (!raw) {
        const migrated = readLegacyLocalStorage(AUTH_IDENTITY_STORAGE_KEY)
        if (migrated) {
          raw = migrated
          persist(AUTH_IDENTITY_STORAGE_KEY, migrated)
          removeLegacyLocalStorage(AUTH_IDENTITY_STORAGE_KEY)
        }
      }
      try {
        const parsed: unknown = raw ? JSON.parse(raw) : null
        cachedIdentity = isAuthIdentity(parsed) ? parsed : null
      } catch {
        cachedIdentity = null
      }
      identityHydrated = true
      return cachedIdentity
    },
    setIdentity: (identity) => {
      cachedIdentity = identity
      identityHydrated = true
      persist(AUTH_IDENTITY_STORAGE_KEY, identity ? JSON.stringify(identity) : null)
      if (!identity) removeLegacyLocalStorage(AUTH_IDENTITY_STORAGE_KEY)
    }
  }
}

// ─────────────────────── 2. 状态栏主题同步 ───────────────────────

/**
 * 同步原生状态栏的文字颜色与背景色，保持 WebView 铺在状态栏下方（overlaysWebView: true）。
 * 非 Capacitor 环境下安全空操作。
 */
export async function syncStatusBarTheme(
  isDark: boolean,
  adapter: CapacitorPluginsAdapter = activeAdapter
): Promise<void> {
  if (!isCapacitorNative(adapter)) return
  const style = isDark ? STATUS_BAR_STYLE.Dark : STATUS_BAR_STYLE.Light
  const color = isDark ? STATUS_BAR_COLOR_DARK : STATUS_BAR_COLOR_LIGHT
  // overlaysWebView 与 setBackgroundColor 在部分系统（如 iOS / Android 15+）可能不支持，逐项容错
  try {
    await adapter.statusBar.setOverlaysWebView({ overlay: true })
  } catch {
    // 忽略平台不支持
  }
  try {
    await adapter.statusBar.setStyle({ style })
  } catch {
    // 忽略状态栏异常
  }
  try {
    await adapter.statusBar.setBackgroundColor({ color })
  } catch {
    // iOS 或 Android 15+ 上无背景色接口时静默跳过
  }
}

// ─────────────────────── 3. Android 硬件返回键 ───────────────────────

/** 允许页面或浮层主动注册自定义返回关闭器（后进先出，返回 true 表示已消费） */
const customBackClosers: Array<() => boolean> = []

export function registerBackCloseHandler(handler: () => boolean): () => void {
  customBackClosers.push(handler)
  return () => {
    const index = customBackClosers.lastIndexOf(handler)
    if (index >= 0) customBackClosers.splice(index, 1)
  }
}

/**
 * 尝试关闭当前页面最顶层的弹窗 / 抽屉：
 * 1. 先检查页面主动注册的自定义关闭器（LIFO）；
 * 2. 再关闭最顶层打开的原生 <dialog open>（如 BottomSheet / PrintPreviewOverlay / 快捷键弹窗等）；
 * 3. 再对非原生 [role="dialog"] / 浮层派发 Escape 键事件（兼容 Fluent Dialog / 命令面板 / 记忆抽屉）。
 */
export function closeTopmostOverlay(
  doc: Document | undefined = typeof document !== 'undefined' ? document : undefined
): boolean {
  for (let i = customBackClosers.length - 1; i >= 0; i -= 1) {
    try {
      if (customBackClosers[i]!()) return true
    } catch {
      // 某个关闭器异常时不阻断后续兜底
    }
  }
  if (!doc) return false

  const openDialogs = doc.querySelectorAll('dialog[open]')
  if (openDialogs.length > 0) {
    const topmost = openDialogs[openDialogs.length - 1] as HTMLDialogElement
    if (typeof topmost.close === 'function') {
      topmost.close()
      return true
    }
  }

  const modal = doc.querySelector(
    '[role="dialog"], .command-palette-backdrop, .update-modal-backdrop, .material-sheet-panel'
  )
  if (modal) {
    // 对模态元素与 document/window 派发 Escape，触发 Fluent UI / 自定义弹层的关闭回调
    const targets: EventTarget[] = [modal, doc]
    if (typeof window !== 'undefined') targets.push(window)
    for (const target of targets) {
      try {
        target.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'Escape',
            code: 'Escape',
            bubbles: true,
            cancelable: true
          })
        )
      } catch {
        // 某些受限环境无 KeyboardEvent 构造器时跳过
      }
    }
    return true
  }

  return false
}

export interface HardwareBackHandlerOptions {
  getPathname: () => string
  closeOverlay?: () => boolean
  canNavigateBack?: () => boolean
  navigateBack: () => void
  navigateRoot?: () => void
  showToast: (message: string) => void
  exitApp?: () => Promise<void> | void
  now?: () => number
  exitWindowMs?: number
}

export type HardwareBackOutcome = 'closed-overlay' | 'navigated-back' | 'toast-exit' | 'exited'

/**
 * 创建 Android 硬件返回键决策函数（纯逻辑，便于单测全分支覆盖）：
 * 1. 优先关闭当前打开的 Dialog/Drawer；
 * 2. 若不在底部根 Tab，执行路由回退（无历史栈时安全回首页）；
 * 3. 在底部根 Tab 时，2 秒内连按两次退出应用，否则弹 Toast 提示「再按一次退出应用」。
 */
export function createHardwareBackHandler(
  options: HardwareBackHandlerOptions
): (event: BackButtonListenerEvent) => Promise<HardwareBackOutcome> {
  let lastRootBackAt = -Infinity
  const clock = options.now ?? (() => Date.now())
  const windowMs = options.exitWindowMs ?? DOUBLE_BACK_EXIT_WINDOW_MS
  const closeOverlay = options.closeOverlay ?? (() => closeTopmostOverlay())

  return async (event: BackButtonListenerEvent): Promise<HardwareBackOutcome> => {
    if (closeOverlay()) {
      lastRootBackAt = -Infinity
      return 'closed-overlay'
    }

    const pathname = options.getPathname() || '/'
    if (!ROOT_TAB_PATHS.has(pathname)) {
      lastRootBackAt = -Infinity
      const canGoBack = options.canNavigateBack ? options.canNavigateBack() : event.canGoBack
      if (canGoBack || event.canGoBack) {
        options.navigateBack()
      } else if (options.navigateRoot) {
        options.navigateRoot()
      } else {
        options.navigateBack()
      }
      return 'navigated-back'
    }

    const current = clock()
    if (current - lastRootBackAt <= windowMs) {
      lastRootBackAt = -Infinity
      await options.exitApp?.()
      return 'exited'
    }

    lastRootBackAt = current
    options.showToast('再按一次退出应用')
    return 'toast-exit'
  }
}

/** 在 Capacitor 原生环境中注册 Android 硬件返回键监听；非原生环境返回空清理函数 */
export function installHardwareBackButton(
  options: Omit<HardwareBackHandlerOptions, 'exitApp'>,
  adapter: CapacitorPluginsAdapter = activeAdapter
): () => void {
  if (!isCapacitorNative(adapter)) return () => {}
  const handler = createHardwareBackHandler({
    ...options,
    exitApp: async () => {
      try {
        await adapter.app.exitApp()
      } catch {
        // 忽略不支持退出的平台（如 iOS）
      }
    }
  })

  let disposed = false
  let listenerHandle: PluginListenerHandle | undefined
  void Promise.resolve(
    adapter.app.addListener('backButton', (event) => {
      void handler(event)
    })
  )
    .then((handle) => {
      if (disposed) {
        void handle.remove()
      } else {
        listenerHandle = handle
      }
    })
    .catch(() => {
      // 插件不可用时静默降级
    })

  return () => {
    disposed = true
    void listenerHandle?.remove()
  }
}

// ─────────────────────── 4. 答题触觉反馈（Haptics） ───────────────────────

/**
 * 触发答题轻震动反馈：
 * - selection：点选选项，Light 轻触；
 * - submit：提交作答/交卷，Medium 确认震动；
 * - 受应用设置 hapticsEnabled 控制（默认开启，关闭时不触发）；
 * - 非 Capacitor 原生环境下安全空操作。
 */
export async function triggerHaptic(
  kind: HapticFeedbackKind,
  enabled = true,
  adapter: CapacitorPluginsAdapter = activeAdapter
): Promise<void> {
  if (!enabled) return
  if (!isCapacitorNative(adapter)) {
    // 手机浏览器端若支持 Vibration API 则真实触发轻震动反馈
    if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
      try {
        navigator.vibrate(kind === 'submit' ? 20 : 10)
      } catch {
        // 忽略权限或静音策略限制
      }
    }
    return
  }
  const style = kind === 'submit' ? IMPACT_STYLE.Medium : IMPACT_STYLE.Light
  try {
    await adapter.haptics.impact({ style })
  } catch {
    // 无震动马达或系统静音策略下静默忽略
  }
}

// ─────────────────────── 5. 原生导出与分享（Filesystem + Share） ───────────────────────

/** 清洗文件名，禁止路径穿越字符，保证安全写入 Cache 目录 */
export function sanitizeShareFileName(fileName: string): string {
  const base = fileName.split(/[\\/]/).pop()?.trim() ?? ''
  const cleaned = base.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/^\.+/, '')
  return cleaned || 'tizhou-export.txt'
}

function isShareCancelledError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /cancel|dismiss|abort/i.test(message)
}

/**
 * 在 Capacitor 原生环境中将导出内容写入 Cache 目录并调起系统分享面板
 * （可直接发给微信 / GoodNotes / Notability / 文件 App）。
 */
export async function shareTextFile(
  options: ShareTextFileOptions,
  adapter: CapacitorPluginsAdapter = activeAdapter
): Promise<ShareTextFileResult> {
  const safeName = sanitizeShareFileName(options.fileName)
  if (!isCapacitorNative(adapter)) {
    throw new Error('当前环境不支持原生系统分享')
  }
  const path = `exports/${safeName}`
  const written = await adapter.filesystem.writeFile({
    path,
    data: options.content,
    directory: FILESYSTEM_DIRECTORY_CACHE,
    encoding: FILESYSTEM_ENCODING_UTF8,
    recursive: true
  })
  const uri =
    written.uri ||
    (await adapter.filesystem.getUri({ path, directory: FILESYSTEM_DIRECTORY_CACHE })).uri
  try {
    await adapter.share.share({
      title: options.title ?? safeName,
      text: options.text,
      url: uri,
      files: [uri],
      dialogTitle: options.title ?? '分享导出文件'
    })
    return { shared: true, fileName: safeName, uri }
  } catch (error) {
    if (isShareCancelledError(error)) {
      return { shared: false, cancelled: true, fileName: safeName, uri }
    }
    throw error
  }
}

// ─────────────────────── 6. 原生网络监听（Network） ───────────────────────

export interface CapacitorNetworkBridge {
  /** 传给 OfflineStore.start(transport, target) 与 useOnlineStatus 的事件目标 */
  readonly target: EventTarget
  /** 实时联网状态（传给 OfflineStore 的 isOnline） */
  isOnline(): boolean
  /** 启动 @capacitor/network 监听；返回停止函数 */
  start(): () => void
}

/**
 * 创建原生网络状态桥接器：
 * - 在 Capacitor 环境下订阅 @capacitor/network 的 networkStatusChange，同步联网状态并在 target 上
 *   派发标准 online / offline 事件，无缝驱动 OfflineStore 自动补传队列与在线横幅；
 * - 在非原生（Web / Electron）环境下直接回退到 navigator.onLine 与 window，不改变浏览器既有行为。
 */
export function createCapacitorNetworkBridge(
  adapter: CapacitorPluginsAdapter = activeAdapter
): CapacitorNetworkBridge {
  const native = isCapacitorNative(adapter)
  const internalTarget = new EventTarget()
  let connected = typeof navigator !== 'undefined' ? navigator.onLine : true

  const updateStatus = (nextConnected: boolean, forceEmitOnline = false): void => {
    const changed = nextConnected !== connected
    connected = nextConnected
    if (changed || (forceEmitOnline && nextConnected)) {
      internalTarget.dispatchEvent(new Event(nextConnected ? 'online' : 'offline'))
    }
  }

  return {
    get target(): EventTarget {
      if (!native && typeof window !== 'undefined') return window
      return internalTarget
    },
    isOnline(): boolean {
      if (!native) return typeof navigator !== 'undefined' ? navigator.onLine : true
      return connected
    },
    start(): () => void {
      if (!native) return () => {}
      let disposed = false
      let listenerHandle: PluginListenerHandle | undefined

      void Promise.resolve(adapter.network.getStatus())
        .then((status) => {
          if (!disposed) updateStatus(status.connected)
        })
        .catch(() => {
          // 读取初始网络状态失败时维持现有判定
        })

      void Promise.resolve(
        adapter.network.addListener('networkStatusChange', (status) => {
          if (!disposed) updateStatus(status.connected, status.connected)
        })
      )
        .then((handle) => {
          if (disposed) {
            void handle.remove()
          } else {
            listenerHandle = handle
          }
        })
        .catch(() => {
          // 监听注册失败时 OfflineStore 仍有自带的退避重试兜底
        })

      return () => {
        disposed = true
        void listenerHandle?.remove()
      }
    }
  }
}

let sharedNetworkBridge: CapacitorNetworkBridge | undefined
let sharedNetworkBridgeStop: (() => void) | undefined

/** 获取全局共享的网络桥接器（按当前运行环境懒初始化） */
export function getSharedNetworkBridge(): CapacitorNetworkBridge {
  if (!sharedNetworkBridge) {
    sharedNetworkBridge = createCapacitorNetworkBridge()
  }
  return sharedNetworkBridge
}

/** 启动全局原生网络监听（幂等，多次调用安全） */
export function ensureNativeNetworkBridgeStarted(): CapacitorNetworkBridge {
  const bridge = getSharedNetworkBridge()
  if (!sharedNetworkBridgeStop) {
    sharedNetworkBridgeStop = bridge.start()
  }
  return bridge
}

/** 仅供单测重置全局网络桥接单例 */
export function resetSharedNetworkBridgeForTest(): void {
  sharedNetworkBridgeStop?.()
  sharedNetworkBridgeStop = undefined
  sharedNetworkBridge = undefined
}
