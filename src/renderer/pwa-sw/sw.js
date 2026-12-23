// 题舟网页端 Service Worker 源码模板：构建时由 vite.pwa.ts 把文件里的预缓存清单与版本号
// 两个占位符替换成当次产物清单与源码哈希后，产物到 dist-web/sw.js。
// 本文件不进打包、不进 publicDir（publicDir 的文件会被原样拷贝，占位符不会被替换），
// 只使用无依赖的经典脚本语法（ES2017），兼容稍旧的移动端浏览器。
const VERSION = '__TZ_SW_VERSION__'
const PRECACHE = __TZ_PRECACHE__

const CACHE_NAME = `tz-precache-${VERSION}`
// scope 是站点根或子目录根（如 https://host/ 或 https://host/app/），所有清单地址都相对它解析
const SCOPE = self.registration.scope
/** 预缓存清单的路径集合：命中清单才接管，其余请求一律不处理 */
const PRECACHE_PATHS = new Set(PRECACHE.map((entry) => new URL(entry, SCOPE).pathname))

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE_NAME)
      // 逐个预缓存，单个失败只告警：离线能力降级好过安装失败让 SW 反复重装
      const results = await Promise.allSettled(
        PRECACHE.map((url) => cache.add(new URL(url, SCOPE).href))
      )
      for (const result of results) {
        if (result.status === 'rejected') console.warn('[tz-sw] 预缓存失败：', result.reason)
      }
      // 不在 install 阶段无条件 skipWaiting：等用户点击更新横幅发送 SKIP_WAITING 再激活新版，
      // 避免答题中途新旧分包混用或触发意外刷新
    })()
  )
})

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting()
  }
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const names = await caches.keys()
      const stale = names.filter((name) => name.startsWith('tz-precache-') && name !== CACHE_NAME)
      // 保留最近 1 个上一版本的缓存，让点击更新横幅「稍后」继续做题的旧页面仍能命中上一版懒加载分包
      const toDelete = stale.length > 1 ? stale.slice(0, stale.length - 1) : []
      await Promise.all(toDelete.map((name) => caches.delete(name)))
      await self.clients.claim()
    })()
  )
})

/** 导航请求 network-first：优先拿最新页面，网络失败或超时（5 秒）回退缓存里的入口页 */
async function navigateNetworkFirst(request) {
  const cache = await caches.open(CACHE_NAME)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 5000)
  try {
    const response = await fetch(request, { signal: controller.signal })
    if (response.status >= 500) {
      const offline = await cache.match(new URL('./index.html', SCOPE).href)
      if (offline) return offline
    }
    return response
  } catch (error) {
    const offline = await cache.match(new URL('./index.html', SCOPE).href)
    if (offline) return offline
    console.warn('[tz-sw] 导航请求失败且无缓存可回退：', error)
    return new Response('当前离线，且本地没有缓存的页面版本', {
      status: 503,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' }
    })
  } finally {
    clearTimeout(timer)
  }
}

/** 预缓存资源 cache-first：缓存没有时走网络并回填，后续离线可用 */
async function cacheFirst(request) {
  const cache = await caches.open(CACHE_NAME)
  const cached = await cache.match(request)
  if (cached) return cached
  const response = await fetch(request)
  if (response.ok) {
    const contentType = (response.headers.get('content-type') || '').toLowerCase()
    const requestPath = new URL(request.url).pathname.toLowerCase()
    const isHtmlRequest = requestPath.endsWith('.html') || requestPath.endsWith('/')
    // 禁止把服务端 SPA fallback 的 HTML 误缓存到 JS/CSS/字体等静态资源键下
    if (isHtmlRequest || !contentType.includes('text/html')) {
      await cache.put(request, response.clone())
    }
  }
  return response
}

/** 历史版本分包回退：先查保留的上一版预缓存，未命中再走网络（绝不缓存 404 或错误响应） */
async function matchPreviousAssetOrNetwork(request) {
  const cached = await caches.match(request)
  if (cached) return cached
  return fetch(request)
}

self.addEventListener('fetch', (event) => {
  const request = event.request
  // 只接管同源、GET 且落在 scope 内的请求；其余交还给浏览器默认行为
  if (request.method !== 'GET') return
  const url = new URL(request.url)
  if (url.origin !== self.location.origin) return
  if (!request.url.startsWith(SCOPE)) return
  // /api/* 永远走网络：接口与静态产物同源，绝不能被缓存拦下
  const scopePath = new URL(SCOPE).pathname
  if (url.pathname.startsWith(scopePath + 'api/')) return
  if (request.mode === 'navigate') {
    event.respondWith(navigateNetworkFirst(request))
    return
  }
  if (PRECACHE_PATHS.has(url.pathname)) {
    event.respondWith(cacheFirst(request))
    return
  }
  // 仍在运行旧版入口页的标签页懒加载上一版哈希分包时，从保留的上一版缓存兜底
  if (url.pathname.startsWith(scopePath + 'assets/')) {
    event.respondWith(matchPreviousAssetOrNetwork(request))
  }
})
