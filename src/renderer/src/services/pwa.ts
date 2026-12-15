import { getCapabilities } from '../transport'

/** 网页端 Service Worker 注册：离线预缓存与导航回退由 dist-web/sw.js 承担。
 *  仅浏览器运行目标注册；Electron 桌面端加载本地文件、Capacitor 有原生壳，都不需要也不会成功 */
export function registerServiceWorker(): void {
  if (getCapabilities().target !== 'web') return
  if (!('serviceWorker' in navigator) || !window.isSecureContext) return
  const register = (): void => {
    navigator.serviceWorker
      .register(new URL('sw.js', document.baseURI).href, { scope: './' })
      .catch((error: unknown) => {
        // 注册失败只影响离线能力，不影响在线使用：告警即可，不打断应用
        console.warn('[pwa] Service Worker 注册失败：', error)
      })
  }
  // 等页面加载完再注册，避免与首屏关键请求抢带宽
  if (document.readyState === 'complete') register()
  else window.addEventListener('load', register, { once: true })
}
