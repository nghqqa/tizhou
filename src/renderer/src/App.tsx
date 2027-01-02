import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react'
import {
  Button,
  FluentProvider,
  MessageBar,
  MessageBarActions,
  MessageBarBody,
  ProgressBar,
  Spinner
} from '@fluentui/react-components'
import {
  ArrowClockwiseIcon,
  ArrowsInSimpleIcon,
  ArrowsOutSimpleIcon,
  CaretRightIcon,
  GearIcon,
  ListChecksIcon,
  MagnifyingGlassIcon,
  MoonIcon,
  QuestionIcon,
  SparkleIcon,
  SunIcon,
  UserCircleIcon
} from '@phosphor-icons/react'
import { NavLink, Navigate, Route, Routes, useLocation, useNavigate } from 'react-router-dom'
import type { AppUpdateStatus } from '@shared/contracts'
import { APP_ROUTES } from '@shared/routes'
import { darkTheme, lightTheme } from './theme'
import { applyPwaUpdate, onPwaUpdateAvailable } from './services/pwa'
import { useAppStore } from './store'
import { useAuthStore } from './services/auth-store'
import { invoke } from './api'
import { filterNavGroups } from './nav-items'
import { hasOpenModal, isEditableTarget, isMacPlatform } from './services/shortcuts'
import { hasPreviousScreen, noteLocationVisited } from './services/navigation'
import { useOnlineStatus } from './services/online-status'
import { resolveActiveTab } from './services/shell-mode'
import { applyThemeColor } from './services/theme-color'
import { getUpdateReminderState, normalizeVersionTag } from './services/update-reminder'
import { getMobileUpdateBannerState } from './services/mobile-update'
import { installKeyboardInset } from './services/viewport'
import {
  installHardwareBackButton,
  registerBackCloseHandler,
  syncStatusBarTheme
} from './platform/capacitor-bridge'
import { getCapabilities, getTransport } from './transport'
import { LoadingState } from './components/ui'
import { CommandPalette } from './components/CommandPalette'
import { ImageLightboxHost } from './components/ImageLightbox'
import { MarkdownContent } from './components/MarkdownContent'
import { MobileUpdateModal } from './components/MobileUpdateModal'
import { OfflineBanner } from './components/OfflineBanner'
import { RouteErrorBoundary } from './components/RouteErrorBoundary'
import { ShortcutHelpDialog } from './components/ShortcutHelpDialog'
import { SpeedCalcWarmupDialog } from './components/SpeedCalcWarmupDialog'
import { TabBar } from './components/TabBar'
import { formatSignedInSyncStatus, useOfflineSnapshotState } from './hooks/useOfflineSnapshot'
import { useResolvedTheme } from './hooks/useResolvedTheme'
import { useShellMode, useSyncShellMode } from './hooks/useShellMode'
import { OfflineBootScreen } from './pages/me/OfflineBootScreen'

const DashboardPage = lazy(() =>
  import('./pages/DashboardPage').then((module) => ({ default: module.DashboardPage }))
)
const PracticePage = lazy(() =>
  import('./pages/practice/PracticePage').then((module) => ({ default: module.PracticePage }))
)
const ReviewPage = lazy(() =>
  import('./pages/practice/ReviewPage').then((module) => ({ default: module.ReviewPage }))
)
const ExamHomePage = lazy(() =>
  import('./pages/exam/ExamHomePage').then((module) => ({ default: module.ExamHomePage }))
)
const ExamRunPage = lazy(() =>
  import('./pages/exam/ExamRunPage').then((module) => ({ default: module.ExamRunPage }))
)
const ExamResultPage = lazy(() =>
  import('./pages/ExamResultPage').then((module) => ({ default: module.ExamResultPage }))
)
const KnowledgePage = lazy(() =>
  import('./pages/KnowledgePages').then((module) => ({ default: module.KnowledgePage }))
)
const KnowledgeBuilderPage = lazy(() =>
  import('./pages/knowledge-builder/KnowledgeBuilderPage').then((module) => ({
    default: module.KnowledgeBuilderPage
  }))
)
const PatternsPage = lazy(() =>
  import('./pages/KnowledgePages').then((module) => ({ default: module.PatternsPage }))
)
const ShenlunSolutionPage = lazy(() =>
  import('./pages/shenlun/ShenlunSolutionPage').then((module) => ({
    default: module.ShenlunSolutionPage
  }))
)
const ReportsPage = lazy(() =>
  import('./pages/insights/ReportsPage').then((module) => ({ default: module.ReportsPage }))
)
const DiagnosisPage = lazy(() =>
  import('./pages/insights/DiagnosisPage').then((module) => ({ default: module.DiagnosisPage }))
)
const AiPage = lazy(() =>
  import('./pages/ai/AiAssistantPage').then((module) => ({ default: module.AiPage }))
)
const AiTrainingPage = lazy(() =>
  import('./pages/ai/AiTrainingPage').then((module) => ({ default: module.AiTrainingPage }))
)
const ModelSettingsPage = lazy(() =>
  import('./pages/ai/ModelSettingsPage').then((module) => ({ default: module.ModelSettingsPage }))
)
const EnvironmentPage = lazy(() =>
  import('./pages/settings/EnvironmentPage').then((module) => ({ default: module.EnvironmentPage }))
)
const SettingsPage = lazy(() =>
  import('./pages/settings/SettingsPage').then((module) => ({ default: module.SettingsPage }))
)
const AccountPage = lazy(() =>
  import('./pages/account/AccountPage').then((module) => ({ default: module.AccountPage }))
)
const MePage = lazy(() =>
  import('./pages/me/MePage').then((module) => ({ default: module.MePage }))
)
const AboutPage = lazy(() =>
  import('./pages/me/AboutPage').then((module) => ({ default: module.AboutPage }))
)
function AppShell(): React.JSX.Element {
  const {
    data,
    loading,
    error,
    offline,
    toast,
    zenMode,
    isFullscreen,
    initialize,
    refreshVault,
    clearError,
    clearToast,
    updateSettings,
    toggleZenMode,
    setZenMode,
    setFullscreen,
    showToast
  } = useAppStore()
  const location = useLocation()
  const navigate = useNavigate()
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [shortcutHelpOpen, setShortcutHelpOpen] = useState(false)
  const [warmupOpen, setWarmupOpen] = useState(false)
  const [updateStatus, setUpdateStatus] = useState<AppUpdateStatus | null>(null)
  const [dismissedUpdateKey, setDismissedUpdateKey] = useState<string | null>(null)
  const [updateDialog, setUpdateDialog] = useState<AppUpdateStatus & { open: boolean }>({
    open: false,
    checking: false,
    available: false,
    downloading: false,
    downloaded: false,
    currentVersion: ''
  })
  const isMac = isMacPlatform()
  const capabilities = getCapabilities()
  const navGroups = filterNavGroups(
    capabilities,
    data?.runtime ? data.vault.documentBuckets : undefined
  )
  // 底部 Tab 的移动壳只在网页端与 App 端的窄视口出现；桌面端无论多窄都是侧栏形态
  const mobileShell = useShellMode() === 'mobile'
  const activeTab = resolveActiveTab(location.pathname)
  const { isDark, toggleTheme } = useResolvedTheme()
  const authAvailable = useAuthStore((state) => state.available)
  const authIdentity = useAuthStore((state) => state.identity)
  const isSignedIn = authIdentity?.kind === 'user'
  const online = useOnlineStatus()
  const offlineState = useOfflineSnapshotState()
  const signedInSyncStatus = formatSignedInSyncStatus(
    online,
    offlineState.status === 'loading' ? null : (offlineState.snapshot?.pendingCount ?? 0)
  )

  useEffect(() => {
    if (!capabilities.nativeFullscreen) return () => {}
    void invoke<boolean>({ method: 'window.fullscreen.get' })
      .then((fullscreen) => setFullscreen(fullscreen))
      .catch(() => {})
    return getTransport().onFullscreenChanged((fullscreen) => {
      setFullscreen(fullscreen)
      setZenMode(fullscreen)
    })
  }, [capabilities.nativeFullscreen, setFullscreen, setZenMode])

  useEffect(() => {
    const onGlobalKeyDown = (event: KeyboardEvent): void => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        setShortcutHelpOpen(false)
        setPaletteOpen((value) => !value)
        return
      }
      if (
        event.altKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.isComposing &&
        event.key.toLowerCase() === 'z' &&
        !isEditableTarget(event.target) &&
        !hasOpenModal()
      ) {
        event.preventDefault()
        toggleZenMode()
        return
      }
      if (
        event.key === '?' &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey &&
        !isEditableTarget(event.target) &&
        !paletteOpen &&
        !updateDialog.open &&
        (!hasOpenModal() || shortcutHelpOpen)
      ) {
        event.preventDefault()
        setShortcutHelpOpen((value) => !value)
      }
    }
    window.addEventListener('keydown', onGlobalKeyDown)
    return () => window.removeEventListener('keydown', onGlobalKeyDown)
  }, [paletteOpen, shortcutHelpOpen, toggleZenMode, updateDialog.open])

  const updateBusyRef = useRef(false)

  useEffect(() => {
    if (!capabilities.localVault) return () => {}
    let cancelled = false
    void useAppStore.getState().refreshPublicBankStatus(false)
    const unsubscribe = getTransport().onPublicBankStatus((status) => {
      if (cancelled) return
      const store = useAppStore.getState()
      const prev = store.publicBankStatus
      store.setPublicBankStatus(status)
      if (prev?.running && status.phase === 'completed') {
        void store.initialize()
        store.showToast(status.message || '公共题库导入完成，已启用完整真题库')
      } else if (prev?.running && status.phase === 'error' && status.error) {
        store.showToast(status.error)
      }
    })
    return () => {
      cancelled = true
      unsubscribe()
    }
  }, [capabilities.localVault])

  useEffect(() => {
    if (!capabilities.autoUpdate) return () => {}
    let cancelled = false
    void invoke<AppUpdateStatus>({ method: 'app.update.status' })
      .then((status) => {
        if (!cancelled) setUpdateStatus(status)
      })
      .catch(() => {})
    const unsubscribe = getTransport().onUpdateStatus((status) => {
      if (cancelled) return
      setUpdateStatus(status)
      setUpdateDialog((prev) =>
        prev.open
          ? {
              ...prev,
              checking: status.checking,
              available: status.available,
              downloading: status.downloading,
              downloaded: status.downloaded,
              progress: status.progress,
              version: status.version ?? prev.version,
              currentVersion: status.currentVersion || prev.currentVersion,
              releaseNotes: status.releaseNotes ?? prev.releaseNotes,
              source: status.source ?? prev.source,
              error: status.error
            }
          : prev
      )
    })
    return () => {
      cancelled = true
      unsubscribe()
    }
  }, [capabilities.autoUpdate])

  const mobileUpdate = useAppStore((state) => state.mobileUpdate)
  const mobileUpdateDialogOpen = useAppStore((state) => state.mobileUpdateDialogOpen)
  const dismissedMobileBannerKey = useAppStore((state) => state.dismissedMobileBannerKey)
  const checkMobileUpdate = useAppStore((state) => state.checkMobileUpdate)
  const setMobileUpdateDialogOpen = useAppStore((state) => state.setMobileUpdateDialogOpen)
  const skipMobileUpdateVersion = useAppStore((state) => state.skipMobileUpdateVersion)
  const dismissMobileUpdateBanner = useAppStore((state) => state.dismissMobileUpdateBanner)

  useEffect(() => {
    if (!capabilities.mobileUpdate) return () => {}
    const timer = window.setTimeout(() => {
      void checkMobileUpdate({ silent: true })
    }, 2500)
    return () => window.clearTimeout(timer)
  }, [capabilities.mobileUpdate, checkMobileUpdate])

  const mobileUpdateBanner = useMemo(
    () =>
      getMobileUpdateBannerState(mobileUpdate, {
        dialogOpen: mobileUpdateDialogOpen,
        pathname: location.pathname,
        dismissedKey: dismissedMobileBannerKey
      }),
    [mobileUpdate, mobileUpdateDialogOpen, location.pathname, dismissedMobileBannerKey]
  )

  const updateReminder = useMemo(
    () =>
      getUpdateReminderState(updateStatus, data?.settings, {
        dialogOpen: updateDialog.open,
        pathname: location.pathname,
        dismissedKey: dismissedUpdateKey
      }),
    [updateStatus, data?.settings, updateDialog.open, location.pathname, dismissedUpdateKey]
  )

  const openBackgroundUpdateDialog = (): void => {
    if (!updateStatus) {
      void checkForUpdates()
      return
    }
    setUpdateDialog({
      open: true,
      ...updateStatus
    })
  }

  const skipUpdateVersion = (version: string): void => {
    const normalized = normalizeVersionTag(version)
    if (!normalized) return
    void updateSettings({ skippedUpdateVersion: normalized })
    setUpdateDialog((prev) => (prev.open ? { ...prev, open: false } : prev))
  }

  const checkForUpdates = async (): Promise<void> => {
    if (updateStatus?.downloading || updateStatus?.downloaded) {
      openBackgroundUpdateDialog()
      return
    }
    if (updateBusyRef.current) return
    updateBusyRef.current = true
    setUpdateDialog((prev) => ({ ...prev, open: true, checking: true, error: undefined }))
    try {
      const result = await invoke({ method: 'app.update.check' })
      setUpdateStatus(result)
      setUpdateDialog({
        open: true,
        checking: false,
        available: result.available,
        downloading: result.downloading,
        downloaded: result.downloaded,
        progress: result.progress,
        version: result.version,
        currentVersion: result.currentVersion,
        releaseNotes: result.releaseNotes,
        source: result.source,
        error: result.error
      })
    } catch (cause) {
      setUpdateDialog((prev) => ({
        ...prev,
        open: true,
        checking: false,
        error: cause instanceof Error ? cause.message : '未知错误'
      }))
    } finally {
      updateBusyRef.current = false
    }
  }

  const startUpdateDownload = async (): Promise<void> => {
    setUpdateDialog((prev) => ({ ...prev, downloading: true, progress: 0, error: undefined }))
    const poll = window.setInterval(() => {
      void invoke({ method: 'app.update.status' })
        .then((status) => {
          setUpdateStatus(status)
          setUpdateDialog((prev) => ({
            ...prev,
            downloading: status.downloading,
            downloaded: status.downloaded,
            progress: status.progress,
            error: status.error
          }))
        })
        .catch(() => {})
    }, 350)
    try {
      const dlResult = await invoke({ method: 'app.update.download' })
      setUpdateStatus(dlResult)
      setUpdateDialog((prev) => ({
        ...prev,
        downloading: dlResult.downloading,
        downloaded: dlResult.downloaded,
        progress: dlResult.progress ?? (dlResult.downloaded ? 100 : prev.progress),
        error: dlResult.error
      }))
    } catch (cause) {
      setUpdateDialog((prev) => ({
        ...prev,
        downloading: false,
        error: cause instanceof Error ? cause.message : '下载失败'
      }))
    } finally {
      window.clearInterval(poll)
    }
  }

  const [pwaUpdateReady, setPwaUpdateReady] = useState(false)
  const [pwaUpdateDismissed, setPwaUpdateDismissed] = useState(false)

  useEffect(() => {
    return onPwaUpdateAvailable(() => setPwaUpdateReady(true))
  }, [])

  const pathnameRef = useRef(location.pathname)
  pathnameRef.current = location.pathname
  const shellModalsRef = useRef({
    paletteOpen: false,
    shortcutHelpOpen: false,
    warmupOpen: false,
    updateDialogOpen: false
  })
  shellModalsRef.current = {
    paletteOpen,
    shortcutHelpOpen,
    warmupOpen,
    updateDialogOpen: updateDialog.open
  }

  // Capacitor 原生外壳：拦截 Android 硬件返回键（先关弹窗 -> 再路由回退 -> 根 Tab 双击退出）
  useEffect(() => {
    const unregisterModalCloser = registerBackCloseHandler(() => {
      const state = shellModalsRef.current
      if (state.updateDialogOpen) {
        setUpdateDialog((prev) => ({ ...prev, open: false }))
        return true
      }
      if (state.warmupOpen) {
        setWarmupOpen(false)
        return true
      }
      if (state.shortcutHelpOpen) {
        setShortcutHelpOpen(false)
        return true
      }
      if (state.paletteOpen) {
        setPaletteOpen(false)
        return true
      }
      return false
    })
    const uninstallBack = installHardwareBackButton({
      getPathname: () => pathnameRef.current,
      canNavigateBack: hasPreviousScreen,
      navigateBack: () => navigate(-1),
      navigateRoot: () => navigate('/', { replace: true }),
      showToast
    })
    return () => {
      uninstallBack()
      unregisterModalCloser()
    }
  }, [navigate, showToast])

  useEffect(() => {
    void initialize()
  }, [initialize])
  // 账号与云同步（仅支持该能力的端）：进入时自动建立访客会话；登录失效等会话变化用全局提示告知
  useEffect(() => {
    void useAuthStore.getState().initialize()
    return useAuthStore.subscribe((state, previous) => {
      if (!state.notice || state.notice === previous.notice) return
      showToast(state.notice)
      useAuthStore.getState().dismissNotice()
    })
  }, [showToast])
  // 外部编辑器改题/导入脚本落盘后主进程会自动增量重索引；用户切回窗口时对齐侧栏计数
  useEffect(() => {
    const onFocus = (): void => void refreshVault()
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [refreshVault])
  useEffect(() => {
    // 记下应用内到过的屏数：手机做题态的「返回」据此判断有没有上一屏可退
    noteLocationVisited()
    document.querySelector('main')?.scrollTo({ top: 0 })
    // Fluent UI Dialog 在确认并立即触发路由卸载时可能残留 #root[aria-hidden="true"]，切页时兜底清理
    if (!document.querySelector('[role="dialog"]')) {
      document.getElementById('root')?.removeAttribute('aria-hidden')
    }
  }, [location.pathname])

  if (loading && !data) {
    return (
      <div className="boot-screen">
        <div className="brand-mark">
          <ListChecksIcon size={30} weight="bold" />
        </div>
        <Spinner size="large" label="正在准备工作台" />
      </div>
    )
  }
  if (!data) {
    // 网页端断网冷启动：工作台拿不到，但离线题包在本机，直接摆出来让人能继续练；
    // 同步渲染全局 toast，避免离线冷启动下报错提示被吞掉
    if (offline && capabilities.offlinePacks) {
      return (
        <div className="app-shell is-offline">
          <RouteErrorBoundary key="offline-boot">
            <OfflineBootScreen
              onRetry={() => {
                if (!useAuthStore.getState().ai) void useAuthStore.getState().refresh()
                void initialize()
              }}
            />
          </RouteErrorBoundary>
          {toast && (
            <div className="global-toast" role="status" aria-live="polite" onClick={clearToast}>
              {toast}
            </div>
          )}
        </div>
      )
    }
    return (
      <div className="boot-screen">
        <MessageBar intent="error">
          <MessageBarBody>{error ?? '应用初始化失败'}</MessageBarBody>
          <MessageBarActions>
            <Button onClick={() => void initialize()}>重试</Button>
          </MessageBarActions>
        </MessageBar>
      </div>
    )
  }

  return (
    <div className={`app-shell${zenMode ? ' is-zen' : ''}`}>
      <aside className="sidebar" aria-hidden={zenMode || undefined}>
        <div className="brand">
          <div className="brand-mark" aria-hidden>
            题
          </div>
          <div>
            <strong>题舟</strong>
            <span>题海行舟 · 终将上岸</span>
          </div>
        </div>
        {authAvailable && (
          <NavLink
            to="/account"
            data-testid="sidebar-account-entry"
            className={({ isActive }) =>
              `sidebar-account-card${isSignedIn ? ' is-signed-in' : ' is-guest'}${isActive ? ' is-active' : ''}`
            }
            title={
              isSignedIn
                ? `${authIdentity?.email ?? '已登录'} · ${signedInSyncStatus.replace(/^已登录 · /, '')}`
                : '当前为访客模式，点击登录或注册同步学习记录'
            }
          >
            <span className="sidebar-account-avatar" aria-hidden>
              <UserCircleIcon size={20} weight={isSignedIn ? 'fill' : 'regular'} />
            </span>
            <span className="sidebar-account-meta">
              <strong>{isSignedIn ? (authIdentity?.email ?? '已登录') : '登录 / 注册'}</strong>
              <small>{isSignedIn ? signedInSyncStatus : '访客模式 · 绑定防丢失'}</small>
            </span>
            <CaretRightIcon size={13} className="sidebar-account-caret" aria-hidden />
          </NavLink>
        )}
        <button
          type="button"
          className="sidebar-search-btn"
          title="全局快捷检索（Ctrl+K）"
          onClick={() => setPaletteOpen(true)}
        >
          <MagnifyingGlassIcon size={14} aria-hidden />
          <span>快捷检索</span>
          <kbd className="command-kbd">{isMac ? '⌘K' : 'Ctrl+K'}</kbd>
        </button>
        <nav className="main-nav" aria-label="主导航">
          {navGroups.map((group) => (
            <div className="nav-group" key={group.label}>
              <div className="nav-group-label">{group.label}</div>
              {group.items.map((item) => {
                const Icon = item.icon
                return (
                  <NavLink
                    key={item.path}
                    to={item.path}
                    end={item.path === '/'}
                    className={({ isActive }) => `nav-item ${isActive ? 'active' : ''}`}
                  >
                    <Icon size={18} aria-hidden />
                    <span>{item.label}</span>
                  </NavLink>
                )
              })}
            </div>
          ))}
        </nav>
        <div className="sidebar-footer">
          <Button
            appearance="subtle"
            size="small"
            icon={isDark ? <SunIcon size={15} /> : <MoonIcon size={15} />}
            aria-label={isDark ? '切换到浅色模式' : '切换到深色模式'}
            title={isDark ? '切换到浅色模式（白天）' : '切换到深色模式（夜间）'}
            onClick={toggleTheme}
          >
            <span className="sidebar-footer-label">{isDark ? '浅色模式' : '深色模式'}</span>
          </Button>
          {capabilities.autoUpdate && (
            <Button
              className="sidebar-update-btn"
              appearance="subtle"
              size="small"
              icon={<ArrowClockwiseIcon size={15} />}
              aria-label="检查更新"
              title={
                updateReminder.mode === 'downloaded'
                  ? `新版本 v${updateReminder.version} 已下载就绪，点击安装`
                  : updateReminder.mode === 'available'
                    ? `发现新版本 v${updateReminder.version}，点击查看`
                    : '检查更新'
              }
              onClick={() => void checkForUpdates()}
            >
              <span className="sidebar-footer-label">检查更新</span>
              {updateReminder.showSidebarDot && (
                <span
                  className={`sidebar-update-dot${updateReminder.mode === 'downloaded' ? ' is-downloaded' : ''}`}
                  aria-hidden
                />
              )}
            </Button>
          )}
          <Button
            appearance="subtle"
            size="small"
            icon={<QuestionIcon size={15} />}
            aria-label="快捷键速查"
            title="快捷键与操作速查 (?)"
            onClick={() => setShortcutHelpOpen(true)}
          />
        </div>
        <div className="vault-summary">
          <StatusIndicator builtin={data.vault.isBuiltin} readOnly={data.vault.readOnly} />
          <div>
            <span>{data.vault.name}</span>
            <small>
              {data.vault.questionCount} 题 · {data.vault.documentCount} 文档
            </small>
          </div>
          <Button
            appearance="subtle"
            size="small"
            icon={<GearIcon />}
            aria-label={data.runtime ? '题库设置（只读题库由服务端提供）' : '知识库设置'}
            title={data.runtime ? '题库设置（只读题库由服务端提供）' : '知识库设置'}
            onClick={() => navigate('/settings')}
          />
        </div>
      </aside>
      {zenMode && (
        <div className="zen-topbar" role="toolbar" aria-label="沉浸专注控制">
          <span className="zen-topbar-label">沉浸专注模式</span>
          <div className="zen-topbar-actions">
            {capabilities.nativeFullscreen && (
              <button
                type="button"
                className="zen-chip-btn"
                title={isFullscreen ? '退出系统全屏 (F11)' : '切换系统全屏 (F11)'}
                onClick={() => void invoke({ method: 'window.fullscreen.toggle' })}
              >
                <ArrowsOutSimpleIcon size={13} aria-hidden />
                <span>{isFullscreen ? '退出全屏' : '全屏 F11'}</span>
              </button>
            )}
            <button
              type="button"
              className="zen-chip-btn"
              title={`展开左侧导航栏 (${isMac ? '⌥Z' : 'Alt+Z'})`}
              onClick={() => setZenMode(false)}
            >
              <ArrowsInSimpleIcon size={13} aria-hidden />
              <span>
                退出专注 <kbd className="shortcut-kbd">({isMac ? '⌥Z' : 'Alt+Z'})</kbd>
              </span>
            </button>
          </div>
        </div>
      )}
      <main className="workspace" id="main-content">
        <OfflineBanner />
        {pwaUpdateReady && !pwaUpdateDismissed && (
          <div className="update-banner" role="status" aria-live="polite">
            <div className="update-banner-main">
              <SparkleIcon size={16} aria-hidden className="update-banner-icon" />
              <div className="update-banner-copy">
                <strong>发现题舟新版本</strong>
                <span>刷新页面即可加载最新题库渲染与功能改进，当前学习记录不受影响</span>
              </div>
            </div>
            <div className="update-banner-actions">
              <Button appearance="primary" size="small" onClick={() => applyPwaUpdate()}>
                立即刷新
              </Button>
              <Button appearance="subtle" size="small" onClick={() => setPwaUpdateDismissed(true)}>
                稍后
              </Button>
            </div>
          </div>
        )}
        {error && (
          <div className="global-message">
            <MessageBar intent="error">
              <MessageBarBody>{error}</MessageBarBody>
              <MessageBarActions>
                <Button onClick={clearError}>关闭</Button>
              </MessageBarActions>
            </MessageBar>
          </div>
        )}
        {capabilities.autoUpdate && updateReminder.showBanner && updateStatus && (
          <div
            className={`update-banner${updateReminder.mode === 'downloaded' ? ' is-downloaded' : ''}`}
            role="status"
            aria-live="polite"
          >
            <div className="update-banner-main">
              <SparkleIcon size={16} aria-hidden className="update-banner-icon" />
              <div className="update-banner-copy">
                {updateReminder.mode === 'downloaded' ? (
                  <>
                    <strong>新版本 v{updateReminder.version} 已下载完成</strong>
                    <span>重启应用即可完成升级，学习记录与题库不受影响</span>
                  </>
                ) : (
                  <>
                    <strong>有新版本 v{updateReminder.version} 可用</strong>
                    <span>
                      {updateStatus.currentVersion
                        ? `当前版本 v${updateStatus.currentVersion}，可查看更新说明并一键升级`
                        : '可查看更新说明并一键升级'}
                    </span>
                  </>
                )}
              </div>
            </div>
            <div className="update-banner-actions">
              {updateReminder.mode === 'downloaded' ? (
                <>
                  <Button
                    appearance="primary"
                    size="small"
                    onClick={() => void invoke({ method: 'app.update.install' })}
                  >
                    立即安装并重启
                  </Button>
                  <Button appearance="subtle" size="small" onClick={openBackgroundUpdateDialog}>
                    查看详情
                  </Button>
                </>
              ) : (
                <>
                  <Button appearance="primary" size="small" onClick={openBackgroundUpdateDialog}>
                    查看更新
                  </Button>
                  <Button
                    appearance="subtle"
                    size="small"
                    onClick={() => skipUpdateVersion(updateReminder.version!)}
                  >
                    跳过此版本
                  </Button>
                </>
              )}
              <Button
                appearance="subtle"
                size="small"
                onClick={() => {
                  if (updateReminder.dismissKey) setDismissedUpdateKey(updateReminder.dismissKey)
                }}
              >
                {updateReminder.mode === 'downloaded' ? '稍后' : '稍后提醒'}
              </Button>
            </div>
          </div>
        )}
        {capabilities.mobileUpdate && mobileUpdateBanner.showBanner && (
          <div className="update-banner" role="status" aria-live="polite">
            <div className="update-banner-main">
              <SparkleIcon size={16} aria-hidden className="update-banner-icon" />
              <div className="update-banner-copy">
                <strong>发现新版本 v{mobileUpdateBanner.version}</strong>
                <span>可在系统浏览器中下载新版 APK 覆盖安装，学习记录与账号保留</span>
              </div>
            </div>
            <div className="update-banner-actions">
              <Button
                appearance="primary"
                size="small"
                onClick={() => setMobileUpdateDialogOpen(true)}
              >
                查看更新
              </Button>
              {mobileUpdateBanner.version && (
                <Button
                  appearance="subtle"
                  size="small"
                  onClick={() => skipMobileUpdateVersion(mobileUpdateBanner.version!)}
                >
                  跳过此版本
                </Button>
              )}
              <Button
                appearance="subtle"
                size="small"
                onClick={() => {
                  if (mobileUpdateBanner.dismissKey) {
                    dismissMobileUpdateBanner(mobileUpdateBanner.dismissKey)
                  }
                }}
              >
                稍后提醒
              </Button>
            </div>
          </div>
        )}
        <Suspense fallback={<LoadingState label="正在打开页面" />}>
          <RouteErrorBoundary key={`${authIdentity?.userId ?? 'anon'}:${location.pathname}`}>
            <Routes>
              <Route path={APP_ROUTES.home} element={<DashboardPage />} />
              <Route path={APP_ROUTES.practice} element={<PracticePage />} />
              <Route path={APP_ROUTES.review} element={<ReviewPage />} />
              <Route path={APP_ROUTES.exam} element={<ExamHomePage />} />
              <Route path={APP_ROUTES.examRun} element={<ExamRunPage />} />
              <Route path={APP_ROUTES.examResultPattern} element={<ExamResultPage />} />
              <Route
                path={APP_ROUTES.knowledgeBuilder}
                element={
                  capabilities.knowledgeBuilder ? (
                    <KnowledgeBuilderPage />
                  ) : (
                    <Navigate to={APP_ROUTES.home} replace />
                  )
                }
              />
              <Route
                path={APP_ROUTES.knowledgeXingce}
                element={<KnowledgePage subject="xingce" kind="knowledge" />}
              />
              <Route
                path={APP_ROUTES.thinkingXingce}
                element={<KnowledgePage subject="xingce" kind="method" />}
              />
              <Route
                path={APP_ROUTES.knowledgeShenlun}
                element={<KnowledgePage subject="shenlun" kind="knowledge" />}
              />
              <Route
                path={APP_ROUTES.thinkingShenlun}
                element={<KnowledgePage subject="shenlun" kind="method" />}
              />
              <Route path={APP_ROUTES.patterns} element={<PatternsPage />} />
              <Route path={APP_ROUTES.shenlunSolution} element={<ShenlunSolutionPage />} />
              <Route path={APP_ROUTES.reports} element={<ReportsPage />} />
              <Route path={APP_ROUTES.ai} element={<AiPage />} />
              <Route path={APP_ROUTES.aiTraining} element={<AiTrainingPage />} />
              <Route path={APP_ROUTES.diagnosis} element={<DiagnosisPage />} />
              <Route
                path={APP_ROUTES.environment}
                element={
                  capabilities.localVault ? (
                    <EnvironmentPage />
                  ) : (
                    <Navigate to={APP_ROUTES.home} replace />
                  )
                }
              />
              <Route path={APP_ROUTES.modelSettings} element={<ModelSettingsPage />} />
              <Route path={APP_ROUTES.settings} element={<SettingsPage />} />
              <Route
                path={APP_ROUTES.account}
                element={
                  capabilities.accountSync ? (
                    <AccountPage />
                  ) : (
                    <Navigate to={APP_ROUTES.home} replace />
                  )
                }
              />
              {/* 「我的」是底部 Tab 的聚合页：侧栏形态下所有入口都在侧栏里，深链过来就回首页 */}
              <Route
                path={APP_ROUTES.me}
                element={mobileShell ? <MePage /> : <Navigate to={APP_ROUTES.home} replace />}
              />
              <Route path={APP_ROUTES.about} element={<AboutPage />} />
              <Route path="*" element={<Navigate to={APP_ROUTES.home} replace />} />
            </Routes>
          </RouteErrorBoundary>
        </Suspense>
        {toast && (
          <div className="global-toast" role="status" aria-live="polite" onClick={clearToast}>
            {toast}
          </div>
        )}
      </main>
      {mobileShell && <TabBar activeTab={activeTab} />}
      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        onToggleTheme={toggleTheme}
        onToggleZen={toggleZenMode}
        onOpenShortcuts={() => setShortcutHelpOpen(true)}
        onOpenWarmup={() => setWarmupOpen(true)}
      />
      <ShortcutHelpDialog open={shortcutHelpOpen} onClose={() => setShortcutHelpOpen(false)} />
      <SpeedCalcWarmupDialog open={warmupOpen} onClose={() => setWarmupOpen(false)} />
      {capabilities.autoUpdate && updateDialog.open && (
        <div
          className="update-modal-backdrop"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget && !updateDialog.downloading) {
              setUpdateDialog((prev) => ({ ...prev, open: false }))
            }
          }}
        >
          <div
            className="update-dialog-surface"
            role="dialog"
            aria-modal="true"
            aria-labelledby="update-dialog-title"
          >
            <h2 id="update-dialog-title" className="update-dialog-title">
              {updateDialog.checking
                ? '正在检查更新'
                : updateDialog.error
                  ? '检查更新失败'
                  : updateDialog.downloaded
                    ? '更新已下载完成'
                    : updateDialog.available && updateDialog.version
                      ? `发现新版本 ${updateDialog.version}`
                      : '检查更新'}
            </h2>
            <div className="update-dialog-body">
              {updateDialog.checking ? (
                <Spinner label="正在探测更新源并比对版本…" />
              ) : (
                <>
                  <div className="update-dialog-meta">
                    {updateDialog.currentVersion && (
                      <span className="pill">当前版本 {updateDialog.currentVersion}</span>
                    )}
                    {updateDialog.version && updateDialog.available && (
                      <span className="pill">最新版本 {updateDialog.version}</span>
                    )}
                    <span className="pill">
                      {updateDialog.source === 'cnb'
                        ? '更新源：国内镜像（cnb.cool）'
                        : '更新源：GitHub'}
                    </span>
                  </div>
                  {updateDialog.error ? (
                    <p className="warning" style={{ margin: 0 }}>
                      {updateDialog.error}
                    </p>
                  ) : updateDialog.downloaded ? (
                    <p style={{ margin: 0 }}>
                      新版本安装包已就绪，点击「立即安装并重启」即可完成升级，学习数据与题库不受影响。
                    </p>
                  ) : updateDialog.available ? (
                    <>
                      <div className="update-dialog-notes">
                        <MarkdownContent
                          content={
                            updateDialog.releaseNotes ??
                            '本次更新包含功能改进与稳定性修复。点击下方按钮开始下载更新。'
                          }
                        />
                      </div>
                      {updateDialog.downloading && (
                        <div className="update-dialog-progress">
                          <span className="muted" style={{ fontSize: 12 }}>
                            正在下载更新… {updateDialog.progress ?? 0}%
                          </span>
                          <ProgressBar
                            value={
                              updateDialog.progress !== undefined
                                ? updateDialog.progress / 100
                                : undefined
                            }
                          />
                        </div>
                      )}
                    </>
                  ) : (
                    <p style={{ margin: 0 }}>当前已是最新版本（{updateDialog.currentVersion}）。</p>
                  )}
                </>
              )}
            </div>
            <div className="update-dialog-actions">
              {!updateDialog.checking && !updateDialog.downloading && (
                <Button
                  appearance="secondary"
                  onClick={() => setUpdateDialog((prev) => ({ ...prev, open: false }))}
                >
                  关闭
                </Button>
              )}
              {!updateDialog.checking &&
                !updateDialog.downloading &&
                !updateDialog.downloaded &&
                !updateDialog.error &&
                updateDialog.available &&
                updateDialog.version &&
                normalizeVersionTag(updateDialog.version) !==
                  normalizeVersionTag(data.settings.skippedUpdateVersion) && (
                  <Button
                    appearance="secondary"
                    onClick={() => skipUpdateVersion(updateDialog.version!)}
                  >
                    跳过此版本
                  </Button>
                )}
              {updateDialog.downloaded ? (
                <Button
                  appearance="primary"
                  onClick={() => void invoke({ method: 'app.update.install' })}
                >
                  立即安装并重启
                </Button>
              ) : (
                updateDialog.available &&
                !updateDialog.error && (
                  <Button
                    appearance="primary"
                    disabled={updateDialog.downloading}
                    onClick={() => void startUpdateDownload()}
                  >
                    {updateDialog.downloading ? '正在下载…' : '立即下载'}
                  </Button>
                )
              )}
            </div>
          </div>
        </div>
      )}
      {capabilities.mobileUpdate && <MobileUpdateModal />}
    </div>
  )
}

function StatusIndicator({
  builtin,
  readOnly
}: {
  builtin: boolean
  readOnly?: boolean
}): React.JSX.Element {
  return (
    <span
      className={`vault-indicator ${builtin ? 'builtin' : 'connected'}`}
      aria-label={builtin ? '内置题库' : readOnly ? '线上公共真题库已启用' : '用户知识库已连接'}
    />
  )
}

export function App(): React.JSX.Element {
  const settings = useAppStore((state) => state.data?.settings)
  const syncSettings = useAppStore((state) => state.syncSettings)
  const { isDark } = useResolvedTheme()
  // 壳形态写进 <html data-shell>，移动端的样式都挂在它上面
  useSyncShellMode()
  useEffect(() => {
    return getTransport().onSettingsUpdated(syncSettings)
  }, [syncSettings])
  // 网页端与 App 端：软键盘弹出时把应用壳的高度减去键盘占用的高度（桌面端没有软键盘）
  useEffect(() => {
    if (getCapabilities().target === 'desktop') return () => {}
    return installKeyboardInset()
  }, [])
  const theme = useMemo(() => (isDark ? darkTheme : lightTheme), [isDark])
  useEffect(() => {
    document.documentElement.dataset.theme = isDark ? 'dark' : 'light'
    document.documentElement.dataset.reduceMotion = settings?.reduceMotion ? 'true' : 'false'
    applyThemeColor(isDark)
    void syncStatusBarTheme(isDark)
  }, [isDark, settings?.reduceMotion])
  return (
    <FluentProvider theme={theme} className="app-provider">
      <AppShell />
      <ImageLightboxHost />
    </FluentProvider>
  )
}
