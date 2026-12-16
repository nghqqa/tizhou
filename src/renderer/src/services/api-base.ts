export function normalizeApiBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, '')
}

export function defaultApiBaseUrl(): string {
  const fromEnv = import.meta.env?.VITE_API_BASE_URL
  return typeof fromEnv === 'string' ? normalizeApiBaseUrl(fromEnv) : ''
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

function isAllowedRemoteOriginUrl(parsed: URL): boolean {
  if (parsed.protocol === 'https:') return true
  return parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname)
}

/**
 * 解析服务端返回给移动端浏览器的 APK 下载地址：
 * - 完整 URL 仅允许 https:// 或本地回环 http://
 * - 相对路径（如 /downloads/tizhou-v1.0.63-android-preview.apk）必须拼接到服务端 origin，
 *   绝不能拼接到 Capacitor WebView 自身的 https://localhost 源上
 */
export function resolveExternalDownloadUrl(
  rawUrl: string | undefined,
  apiBaseUrl?: string
): string | undefined {
  const trimmed = rawUrl?.trim()
  if (!trimmed || /[\u0000-\u001f]/.test(trimmed)) return undefined
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) {
    const candidateBase =
      normalizeApiBaseUrl(apiBaseUrl ?? defaultApiBaseUrl()) ||
      (typeof window !== 'undefined' &&
      window.location?.origin &&
      !isLoopbackHost(window.location.hostname)
        ? window.location.origin
        : '')
    if (!candidateBase) return undefined
    try {
      const origin = new URL(candidateBase).origin
      const resolved = new URL(trimmed, origin)
      return isAllowedRemoteOriginUrl(resolved) ? resolved.toString() : undefined
    } catch {
      return undefined
    }
  }
  try {
    const parsed = new URL(trimmed)
    return isAllowedRemoteOriginUrl(parsed) ? parsed.toString() : undefined
  } catch {
    return undefined
  }
}
