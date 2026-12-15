import { getCapabilities } from '../transport'

const PRELOAD_RELOAD_KEY = 'tizhou.preloadReloadedAt'
const PRELOAD_RELOAD_COOLDOWN_MS = 60_000

type UpdateListener = () => void
const updateListeners = new Set<UpdateListener>()
let updateAvailable = false
let preloadGuardInstalled = false

function notifyUpdateAvailable(): void {
  if (updateAvailable) return
  updateAvailable = true
  for (const listener of updateListeners) listener()
}

/** 订阅网页端新版本就绪通知：有新版 SW 接管时提示用户一键刷新，避免一直停在旧缓存 */
export function onPwaUpdateAvailable(listener: UpdateListener): () => void {
  updateListeners.add(listener)
  if (updateAvailable) listener()
  return () => {
    updateListeners.delete(listener)
  }
}

/** 安装分包 404 自愈：线上发版后旧页懒加载已删哈希分包时触发 vite:preloadError，60 秒内最多自动刷新一次 */
function installPreloadErrorGuard(): void {
  if (preloadGuardInstalled || typeof window === 'undefined') return
  preloadGuardInstalled = true
  window.addEventListener('vite:preloadError', (event) => {
    try {
      const last = Number(window.sessionStorage.getItem(PRELOAD_RELOAD_KEY) ?? '0')
      const now = Date.now()
      if (Number.isFinite(last) && now - last < PRELOAD_RELOAD_COOLDOWN_MS) return
      window.sessionStorage.setItem(PRELOAD_RELOAD_KEY, String(now))
      event.preventDefault()
      window.location.reload()
    } catch {
      // sessionStorage 不可用时不强刷，避免死循环
    }
  })
}

/** 网页端 Service Worker 注册：离线预缓存与导航回退由 dist-web/sw.js 承担。
 *  仅浏览器运行目标注册；Electron 桌面端加载本地文件、Capacitor 有原生壳，都不需要也不会成功 */
export function registerServiceWorker(): void {
  if (getCapabilities().target !== 'web') return
  installPreloadErrorGuard()
  if (!('serviceWorker' in navigator) || !window.isSecureContext) return
  const hadControllerAtBoot = Boolean(navigator.serviceWorker.controller)
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    // 只有原本已有旧 SW 控制页面时，controllerchange 才代表“线上发了新版”
    if (hadControllerAtBoot) notifyUpdateAvailable()
  })
  const register = (): void => {
    navigator.serviceWorker
      .register(new URL('sw.js', document.baseURI).href, { scope: './' })
      .then((registration) => {
        if (registration.waiting && hadControllerAtBoot) notifyUpdateAvailable()
        registration.addEventListener('updatefound', () => {
          const installing = registration.installing
          if (!installing) return
          installing.addEventListener('statechange', () => {
            if (installing.state === 'installed' && navigator.serviceWorker.controller) {
              notifyUpdateAvailable()
            }
          })
        })
      })
      .catch((error: unknown) => {
        // 注册失败只影响离线能力，不影响在线使用：告警即可，不打断应用
        console.warn('[pwa] Service Worker 注册失败：', error)
      })
  }
  // 等页面加载完再注册，避免与首屏关键请求抢带宽
  if (document.readyState === 'complete') register()
  else window.addEventListener('load', register, { once: true })
}
