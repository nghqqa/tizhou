import { Directory, Encoding } from '@capacitor/filesystem'
import { ImpactStyle } from '@capacitor/haptics'
import { Style as StatusBarStyle } from '@capacitor/status-bar'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BackButtonListenerEvent } from '@capacitor/app'
import type { ConnectionStatus } from '@capacitor/network'
import { AUTH_IDENTITY_STORAGE_KEY, AUTH_TOKEN_STORAGE_KEY } from '../src/shared/server-protocol'
import {
  STATUS_BAR_COLOR_DARK,
  STATUS_BAR_COLOR_LIGHT,
  createCapacitorAuthStorage,
  createCapacitorNetworkBridge,
  createHardwareBackHandler,
  getCapacitorPlatform,
  installHardwareBackButton,
  isCapacitorNative,
  registerBackCloseHandler,
  resetSharedNetworkBridgeForTest,
  sanitizeShareFileName,
  setCapacitorAdapterForTest,
  shareTextFile,
  syncStatusBarTheme,
  triggerHaptic,
  type CapacitorPluginsAdapter
} from '../src/renderer/src/platform/capacitor-bridge'
import { createHttpTransport } from '../src/renderer/src/transport/http-transport'
import { getCapabilities, getTransport, setTransport } from '../src/renderer/src/transport'
import { OfflineStore, createMemoryStorage } from '../src/renderer/src/services/offline-store'
import { buildWebCsp, resolveApiOrigin, selectPrecacheBundleFiles } from '../vite.pwa'

interface MockAdapterContext {
  adapter: CapacitorPluginsAdapter
  store: Map<string, string>
  emitBackButton: (event: BackButtonListenerEvent) => void
  emitNetworkChange: (status: ConnectionStatus) => void
  backRemoved: ReturnType<typeof vi.fn>
  networkRemoved: ReturnType<typeof vi.fn>
}

function createMockAdapter(
  options: {
    native?: boolean
    platform?: string
    initialConnected?: boolean
  } = {}
): MockAdapterContext {
  const native = options.native ?? true
  const platform = options.platform ?? (native ? 'android' : 'web')
  const store = new Map<string, string>()
  let backListener: ((event: BackButtonListenerEvent) => void) | undefined
  let networkListener: ((status: ConnectionStatus) => void) | undefined
  const backRemoved = vi.fn(async () => {})
  const networkRemoved = vi.fn(async () => {})

  const adapter: CapacitorPluginsAdapter = {
    isNativePlatform: vi.fn(() => native),
    getPlatform: vi.fn(() => platform),
    preferences: {
      get: vi.fn(async ({ key }: { key: string }) => ({ value: store.get(key) ?? null })),
      set: vi.fn(async ({ key, value }: { key: string; value: string }) => {
        store.set(key, value)
      }),
      remove: vi.fn(async ({ key }: { key: string }) => {
        store.delete(key)
      })
    },
    statusBar: {
      setStyle: vi.fn(async () => {}),
      setBackgroundColor: vi.fn(async () => {}),
      setOverlaysWebView: vi.fn(async () => {})
    },
    app: {
      addListener: vi.fn(async (_eventName, listener) => {
        backListener = listener
        return { remove: backRemoved }
      }),
      exitApp: vi.fn(async () => {})
    },
    haptics: {
      impact: vi.fn(async () => {})
    },
    filesystem: {
      writeFile: vi.fn(async ({ path }) => ({ uri: `file:///cache/${path}` })),
      getUri: vi.fn(async ({ path }) => ({ uri: `file:///cache/${path}` }))
    },
    share: {
      share: vi.fn(async () => ({ activityType: 'com.tencent.xin' }))
    },
    network: {
      getStatus: vi.fn(async () => ({
        connected: options.initialConnected ?? true,
        connectionType: ((options.initialConnected ?? true) ? 'wifi' : 'none') as 'wifi' | 'none'
      })),
      addListener: vi.fn(async (_eventName, listener) => {
        networkListener = listener
        return { remove: networkRemoved }
      })
    }
  }

  return {
    adapter,
    store,
    backRemoved,
    networkRemoved,
    emitBackButton: (event) => backListener?.(event),
    emitNetworkChange: (status) => networkListener?.(status)
  }
}

afterEach(() => {
  setCapacitorAdapterForTest(undefined)
  setTransport(undefined)
  resetSharedNetworkBridgeForTest()
  vi.unstubAllGlobals()
})

describe('Capacitor 环境识别与传输层切换', () => {
  it('在 Capacitor 原生环境下返回 target=capacitor 与平台标识', () => {
    const { adapter } = createMockAdapter({ native: true, platform: 'android' })
    setCapacitorAdapterForTest(adapter)
    setTransport(undefined)

    expect(isCapacitorNative()).toBe(true)
    expect(getCapacitorPlatform()).toBe('android')
    expect(getCapabilities().target).toBe('capacitor')
    expect(getTransport().platform).toBe('android')
  })

  it('在无原生环境（纯 Web / Node）下优雅降级为 web 且不触发任何原生插件', async () => {
    const { adapter } = createMockAdapter({ native: false, platform: 'web' })
    setCapacitorAdapterForTest(adapter)
    setTransport(undefined)

    expect(isCapacitorNative()).toBe(false)
    expect(getCapabilities().target).toBe('web')

    await syncStatusBarTheme(true, adapter)
    await triggerHaptic('selection', true, adapter)
    const stopBack = installHardwareBackButton(
      {
        getPathname: () => '/',
        navigateBack: vi.fn(),
        showToast: vi.fn()
      },
      adapter
    )
    stopBack()

    expect(adapter.statusBar.setStyle).not.toHaveBeenCalled()
    expect(adapter.haptics.impact).not.toHaveBeenCalled()
    expect(adapter.app.addListener).not.toHaveBeenCalled()
    await expect(
      shareTextFile({ fileName: 'report.md', content: '# test' }, adapter)
    ).rejects.toThrow('不支持原生系统分享')
  })
})

describe('持久化凭据（@capacitor/preferences）', () => {
  it('通过 Preferences 读写与清除 Token / Identity，并与 HttpTransport 启动水合联动', async () => {
    const { adapter, store } = createMockAdapter({ native: true })
    store.set(AUTH_TOKEN_STORAGE_KEY, 'persisted-token-123')
    store.set(
      AUTH_IDENTITY_STORAGE_KEY,
      JSON.stringify({ userId: 'u-1', kind: 'user', email: 'test@example.com' })
    )

    const authStorage = createCapacitorAuthStorage(adapter)
    const calls: Array<{ url: string; auth: string | null }> = []
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers)
      calls.push({ url: String(input), auth: headers.get('authorization') })
      return new Response(JSON.stringify({ ok: true, result: { ok: 1 } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      })
    }) as unknown as typeof fetch

    const transport = createHttpTransport({
      target: 'capacitor',
      apiBaseUrl: 'https://api.tizhou.example.com',
      fetchImpl: fetchMock,
      ...authStorage
    })

    expect(transport.capabilities.target).toBe('capacitor')
    await transport.invoke({ method: 'dashboard.get' })
    expect(calls[0]).toEqual({
      url: 'https://api.tizhou.example.com/api/rpc',
      auth: 'Bearer persisted-token-123'
    })

    // 写入与清除同步落盘到 Preferences（串行写队列异步按序完成）
    authStorage.setToken('fresh-token-456')
    authStorage.setIdentity({
      userId: 'u-2',
      kind: 'guest',
      createdAt: '2026-01-01T00:00:00.000Z'
    })
    await new Promise((r) => setTimeout(r, 0))
    expect(store.get(AUTH_TOKEN_STORAGE_KEY)).toBe('fresh-token-456')
    expect(JSON.parse(store.get(AUTH_IDENTITY_STORAGE_KEY)!)).toEqual({
      userId: 'u-2',
      kind: 'guest',
      createdAt: '2026-01-01T00:00:00.000Z'
    })

    authStorage.setToken(null)
    authStorage.setIdentity(null)
    await new Promise((r) => setTimeout(r, 0))
    expect(store.has(AUTH_TOKEN_STORAGE_KEY)).toBe(false)
    expect(store.has(AUTH_IDENTITY_STORAGE_KEY)).toBe(false)
  })

  it('Preferences 为空时自动从旧 localStorage 迁移凭据并清理旧键', async () => {
    const { adapter, store } = createMockAdapter({ native: true })
    const legacy = new Map<string, string>([
      [AUTH_TOKEN_STORAGE_KEY, 'legacy-token'],
      [AUTH_IDENTITY_STORAGE_KEY, JSON.stringify({ userId: 'g-1', kind: 'guest' })]
    ])
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => legacy.get(key) ?? null,
      setItem: (key: string, value: string) => legacy.set(key, value),
      removeItem: (key: string) => legacy.delete(key)
    })

    const authStorage = createCapacitorAuthStorage(adapter)
    expect(await authStorage.getToken()).toBe('legacy-token')
    expect(await authStorage.getIdentity()).toEqual({ userId: 'g-1', kind: 'guest' })
    expect(store.get(AUTH_TOKEN_STORAGE_KEY)).toBe('legacy-token')
    expect(legacy.has(AUTH_TOKEN_STORAGE_KEY)).toBe(false)
    expect(legacy.has(AUTH_IDENTITY_STORAGE_KEY)).toBe(false)
  })
})

describe('状态栏主题同步', () => {
  it('浅色与深色模式分别同步对应的 StatusBar Style 与背景色', async () => {
    const { adapter } = createMockAdapter({ native: true })

    await syncStatusBarTheme(false, adapter)
    expect(adapter.statusBar.setOverlaysWebView).toHaveBeenCalledWith({ overlay: true })
    expect(adapter.statusBar.setStyle).toHaveBeenCalledWith({ style: StatusBarStyle.Light })
    expect(adapter.statusBar.setBackgroundColor).toHaveBeenCalledWith({
      color: STATUS_BAR_COLOR_LIGHT
    })

    await syncStatusBarTheme(true, adapter)
    expect(adapter.statusBar.setStyle).toHaveBeenLastCalledWith({ style: StatusBarStyle.Dark })
    expect(adapter.statusBar.setBackgroundColor).toHaveBeenLastCalledWith({
      color: STATUS_BAR_COLOR_DARK
    })
  })

  it('部分平台不支持 setBackgroundColor 时不阻断其它状态栏设置', async () => {
    const { adapter } = createMockAdapter({ native: true, platform: 'ios' })
    vi.mocked(adapter.statusBar.setBackgroundColor).mockRejectedValueOnce(
      new Error('not supported')
    )

    await expect(syncStatusBarTheme(true, adapter)).resolves.toBeUndefined()
    expect(adapter.statusBar.setStyle).toHaveBeenCalledWith({ style: StatusBarStyle.Dark })
  })
})

describe('Android 硬件返回键优先级', () => {
  it('优先级严格为：关闭弹窗/抽屉 > 路由回退 > 根 Tab 双击退出', async () => {
    let pathname = '/settings'
    let overlayOpen = true
    let now = 1000
    const navigateBack = vi.fn(() => {
      pathname = '/me'
    })
    const navigateRoot = vi.fn(() => {
      pathname = '/'
    })
    const showToast = vi.fn()
    const exitApp = vi.fn()

    const handleBack = createHardwareBackHandler({
      getPathname: () => pathname,
      closeOverlay: () => {
        if (!overlayOpen) return false
        overlayOpen = false
        return true
      },
      canNavigateBack: () => true,
      navigateBack,
      navigateRoot,
      showToast,
      exitApp,
      now: () => now
    })

    // 1. 有弹层时优先关闭弹层
    expect(await handleBack({ canGoBack: true })).toBe('closed-overlay')
    expect(navigateBack).not.toHaveBeenCalled()
    expect(exitApp).not.toHaveBeenCalled()

    // 2. 二级页面时路由回退
    expect(await handleBack({ canGoBack: true })).toBe('navigated-back')
    expect(navigateBack).toHaveBeenCalledTimes(1)
    expect(pathname).toBe('/me')

    // 3. 在底部根 Tab 首次按返回 -> 弹 Toast「再按一次退出应用」
    expect(await handleBack({ canGoBack: true })).toBe('toast-exit')
    expect(showToast).toHaveBeenLastCalledWith('再按一次退出应用')
    expect(exitApp).not.toHaveBeenCalled()

    // 4. 超过 2 秒后再按 -> 重新提示，不退出
    now += 2500
    expect(await handleBack({ canGoBack: true })).toBe('toast-exit')
    expect(exitApp).not.toHaveBeenCalled()

    // 5. 2 秒内再按 -> 退出应用
    now += 1200
    expect(await handleBack({ canGoBack: true })).toBe('exited')
    expect(exitApp).toHaveBeenCalledTimes(1)
  })

  it('二级页面无历史栈时安全回首页，并支持 registerBackCloseHandler 与监听器卸载', async () => {
    const { adapter, emitBackButton, backRemoved } = createMockAdapter({ native: true })
    const navigateBack = vi.fn()
    const navigateRoot = vi.fn()
    const showToast = vi.fn()

    const customCloser = vi.fn(() => true)
    const unregisterCloser = registerBackCloseHandler(customCloser)

    const uninstall = installHardwareBackButton(
      {
        getPathname: () => '/about',
        canNavigateBack: () => false,
        navigateBack,
        navigateRoot,
        showToast
      },
      adapter
    )
    await Promise.resolve()

    // 自定义关闭器优先消费
    emitBackButton({ canGoBack: false })
    await Promise.resolve()
    expect(customCloser).toHaveBeenCalledTimes(1)
    expect(navigateRoot).not.toHaveBeenCalled()

    // 注销关闭器后，无历史栈回首页
    unregisterCloser()
    emitBackButton({ canGoBack: false })
    await Promise.resolve()
    expect(navigateRoot).toHaveBeenCalledTimes(1)

    uninstall()
    await Promise.resolve()
    expect(backRemoved).toHaveBeenCalledTimes(1)
  })
})

describe('答题触觉反馈与原生导出分享', () => {
  it('触觉反馈按动作区分强度，受设置开关控制', async () => {
    const { adapter } = createMockAdapter({ native: true })

    await triggerHaptic('selection', true, adapter)
    expect(adapter.haptics.impact).toHaveBeenLastCalledWith({ style: ImpactStyle.Light })

    await triggerHaptic('submit', true, adapter)
    expect(adapter.haptics.impact).toHaveBeenLastCalledWith({ style: ImpactStyle.Medium })

    await triggerHaptic('submit', false, adapter)
    expect(adapter.haptics.impact).toHaveBeenCalledTimes(2)
  })

  it('原生分享清洗文件名、写入 Cache 并调起 Share；用户取消时不抛错', async () => {
    expect(sanitizeShareFileName('../evil/../../report:1?.md')).toBe('report_1_.md')
    expect(sanitizeShareFileName('...')).toBe('tizhou-export.txt')

    const { adapter } = createMockAdapter({ native: true })
    const result = await shareTextFile(
      {
        fileName: 'wrong-2026.html',
        content: '<html>ok</html>',
        title: '错题本'
      },
      adapter
    )
    expect(adapter.filesystem.writeFile).toHaveBeenCalledWith({
      path: 'exports/wrong-2026.html',
      data: '<html>ok</html>',
      directory: Directory.Cache,
      encoding: Encoding.UTF8,
      recursive: true
    })
    expect(adapter.share.share).toHaveBeenCalledWith(
      expect.objectContaining({
        title: '错题本',
        url: 'file:///cache/exports/wrong-2026.html',
        files: ['file:///cache/exports/wrong-2026.html']
      })
    )
    expect(result).toEqual({
      shared: true,
      fileName: 'wrong-2026.html',
      uri: 'file:///cache/exports/wrong-2026.html'
    })

    vi.mocked(adapter.share.share).mockRejectedValueOnce(new Error('Share canceled by user'))
    const cancelled = await shareTextFile({ fileName: 'report.md', content: '# 报告' }, adapter)
    expect(cancelled).toMatchObject({ shared: false, cancelled: true, fileName: 'report.md' })
  })
})

describe('原生网络监听联动 OfflineStore', () => {
  it('网络从离线恢复在线时自动派发 online 事件并触发离线作答队列同步', async () => {
    const { adapter, emitNetworkChange, networkRemoved } = createMockAdapter({
      native: true,
      initialConnected: false
    })
    const network = createCapacitorNetworkBridge(adapter)
    const stopNetwork = network.start()
    await Promise.resolve()
    expect(network.isOnline()).toBe(false)

    const sent: unknown[] = []
    const store = new OfflineStore({
      storage: createMemoryStorage(),
      send: async (request) => {
        sent.push(request)
        return { ok: true }
      },
      isOnline: () => network.isOnline()
    })
    const fakeTransport = createHttpTransport({ target: 'capacitor' })
    const stopStore = store.start(fakeTransport, network.target)
    store.setIdentity({
      userId: 'u-offline',
      kind: 'guest',
      createdAt: '2026-01-01T00:00:00.000Z'
    })

    // 离线期间入队作答：不发送
    await store.enqueueAttempt({
      questionId: 'q-1',
      answer: ['A'],
      durationSeconds: 12,
      mode: 'practice',
      clientMutationId: 'mut-cap-1'
    })
    expect(sent).toHaveLength(0)
    expect(store.snapshot.pendingCount).toBe(1)

    // 原生网络恢复 -> 自动回传队列
    emitNetworkChange({ connected: true, connectionType: 'wifi' })
    await vi.waitFor(() => {
      expect(sent).toHaveLength(1)
    })
    expect(network.isOnline()).toBe(true)
    expect(store.snapshot.pendingCount).toBe(0)

    stopStore()
    stopNetwork()
    await Promise.resolve()
    expect(networkRemoved).toHaveBeenCalledTimes(1)
  })
})

describe('Web / Capacitor 跨源 CSP 生成（vite.pwa.ts）', () => {
  it('配置外部 VITE_API_BASE_URL 时自动把后端 origin 加入 img-src 与 connect-src', () => {
    expect(resolveApiOrigin('https://api.tizhou.example.com/v1')).toBe(
      'https://api.tizhou.example.com'
    )
    expect(resolveApiOrigin('http://192.168.1.10:8787')).toBe('http://192.168.1.10:8787')
    expect(resolveApiOrigin('/api')).toBeUndefined()
    expect(resolveApiOrigin('javascript:alert(1)')).toBeUndefined()

    const csp = buildWebCsp('https://api.tizhou.example.com/prefix')
    expect(csp).toContain("img-src 'self' data: blob: https://api.tizhou.example.com")
    expect(csp).toContain("connect-src 'self' https://api.tizhou.example.com")
    expect(csp).not.toContain('localhost:*')
    expect(csp).toContain("frame-src 'self' blob:")
  })

  it('未配置外部 API 地址时生产 CSP 收紧为同源，开发模式才放行 localhost', () => {
    const csp = buildWebCsp('')
    expect(csp).toContain("img-src 'self' data: blob:;")
    expect(csp).toContain("connect-src 'self'")
    expect(csp).not.toContain('localhost:*')

    const devCsp = buildWebCsp('', { allowLocalDev: true })
    expect(devCsp).toContain(
      "connect-src 'self' http://localhost:* http://127.0.0.1:* ws://localhost:* ws://127.0.0.1:*"
    )
  })
})

describe('PWA 预缓存清单过滤（vite.pwa.ts）', () => {
  it('按模块来源排除 @capacitor/* 插件分包与桌面专属路由，保留主入口、共享依赖与 web-export', () => {
    const selected = selectPrecacheBundleFiles({
      'assets/index-entry.js': {
        type: 'chunk',
        fileName: 'assets/index-entry.js',
        isEntry: true,
        facadeModuleId: 'E:/tizhou/src/renderer/index.html',
        moduleIds: [
          'E:/tizhou/node_modules/@capacitor/core/dist/esm/index.js',
          'E:/tizhou/src/renderer/src/main.tsx'
        ],
        imports: []
      },
      'assets/index-core-helper.js': {
        type: 'chunk',
        fileName: 'assets/index-core-helper.js',
        isEntry: false,
        facadeModuleId: null,
        moduleIds: ['E:/tizhou/node_modules/@capacitor/core/dist/esm/definitions.js'],
        imports: []
      },
      'assets/index-fs.js': {
        type: 'chunk',
        fileName: 'assets/index-fs.js',
        isEntry: false,
        facadeModuleId: 'E:/tizhou/node_modules/@capacitor/filesystem/dist/esm/index.js',
        moduleIds: [
          '\0commonjsHelpers.js',
          'E:/tizhou/node_modules/@capacitor/filesystem/dist/esm/index.js'
        ],
        imports: []
      },
      'assets/web-fs.js': {
        type: 'chunk',
        fileName: 'assets/web-fs.js',
        isEntry: false,
        facadeModuleId: 'E:/tizhou/node_modules/@capacitor/filesystem/dist/esm/web.js',
        moduleIds: ['E:/tizhou/node_modules/@capacitor/filesystem/dist/esm/web.js'],
        imports: ['assets/index-fs.js']
      },
      'assets/web-export-abc.js': {
        type: 'chunk',
        fileName: 'assets/web-export-abc.js',
        isEntry: false,
        facadeModuleId: 'E:/tizhou/src/renderer/src/services/web-export.ts',
        moduleIds: ['E:/tizhou/src/renderer/src/services/web-export.ts'],
        imports: ['assets/index-entry.js']
      },
      'assets/KnowledgeBuilderPage-123.js': {
        type: 'chunk',
        fileName: 'assets/KnowledgeBuilderPage-123.js',
        isEntry: false,
        facadeModuleId:
          'E:\\tizhou\\src\\renderer\\src\\pages\\knowledge-builder\\KnowledgeBuilderPage.tsx',
        moduleIds: [
          'E:\\tizhou\\src\\renderer\\src\\pages\\knowledge-builder\\KnowledgeBuilderPage.tsx'
        ],
        imports: ['assets/Wrench.es-123.js']
      },
      'assets/EnvironmentPage-123.js': {
        type: 'chunk',
        fileName: 'assets/EnvironmentPage-123.js',
        isEntry: false,
        facadeModuleId: 'E:/tizhou/src/renderer/src/pages/settings/EnvironmentPage.tsx',
        moduleIds: ['E:/tizhou/src/renderer/src/pages/settings/EnvironmentPage.tsx'],
        imports: []
      },
      'assets/Wrench.es-123.js': {
        type: 'chunk',
        fileName: 'assets/Wrench.es-123.js',
        isEntry: false,
        facadeModuleId: null,
        moduleIds: ['E:/tizhou/node_modules/@phosphor-icons/react/dist/csr/Wrench.es.js'],
        imports: []
      },
      'assets/index-main.css': {
        type: 'asset',
        fileName: 'assets/index-main.css'
      }
    })

    expect(selected).toEqual([
      './assets/Wrench.es-123.js',
      './assets/index-core-helper.js',
      './assets/index-entry.js',
      './assets/index-main.css',
      './assets/web-export-abc.js'
    ])
  })

  it('候选排除 chunk 被保留 chunk 静态 import 时自动保留，防止离线缺失依赖', () => {
    const selected = selectPrecacheBundleFiles({
      'assets/shared-page.js': {
        type: 'chunk',
        fileName: 'assets/shared-page.js',
        isEntry: false,
        facadeModuleId: 'E:/tizhou/src/renderer/src/pages/DashboardPage.tsx',
        moduleIds: ['E:/tizhou/src/renderer/src/pages/DashboardPage.tsx'],
        imports: ['assets/index-haptics.js']
      },
      'assets/index-haptics.js': {
        type: 'chunk',
        fileName: 'assets/index-haptics.js',
        isEntry: false,
        facadeModuleId: 'E:/tizhou/node_modules/@capacitor/haptics/dist/esm/index.js',
        moduleIds: ['E:/tizhou/node_modules/@capacitor/haptics/dist/esm/index.js'],
        imports: ['assets/web-haptics.js']
      },
      'assets/web-haptics.js': {
        type: 'chunk',
        fileName: 'assets/web-haptics.js',
        isEntry: false,
        facadeModuleId: 'E:/tizhou/node_modules/@capacitor/haptics/dist/esm/web.js',
        moduleIds: ['E:/tizhou/node_modules/@capacitor/haptics/dist/esm/web.js'],
        imports: []
      },
      'assets/index-share.js': {
        type: 'chunk',
        fileName: 'assets/index-share.js',
        isEntry: false,
        facadeModuleId: 'E:/tizhou/node_modules/@capacitor/share/dist/esm/index.js',
        moduleIds: ['E:/tizhou/node_modules/@capacitor/share/dist/esm/index.js'],
        imports: []
      }
    })

    expect(selected).toEqual([
      './assets/index-haptics.js',
      './assets/shared-page.js',
      './assets/web-haptics.js'
    ])
  })
})
