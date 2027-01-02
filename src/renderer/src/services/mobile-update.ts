import {
  ANDROID_RELEASE_PATH,
  type AndroidReleaseInfo,
  type AndroidReleaseResponse
} from '@shared/server-protocol'
import { isNewerVersion, normalizeVersionTag } from '@shared/version'
import { getAppVersion } from './app-info'
import { defaultApiBaseUrl, normalizeApiBaseUrl, resolveExternalDownloadUrl } from './api-base'
import { STORAGE_KEYS } from './storage-keys'

export const MOBILE_SKIPPED_VERSION_KEY = STORAGE_KEYS.mobileUpdateSkippedVersion
const MOBILE_CHECK_TIMEOUT_MS = 6000

export interface MobileUpdateState {
  status: 'idle' | 'checking' | 'available' | 'up-to-date' | 'error'
  currentVersion: string
  latest?: AndroidReleaseInfo
  resolvedDownloadUrl?: string
  skippedVersion?: string
  error?: string
  checkedAt?: string
}

export function readSkippedMobileVersion(): string {
  if (typeof localStorage === 'undefined') return ''
  try {
    return normalizeVersionTag(localStorage.getItem(MOBILE_SKIPPED_VERSION_KEY) ?? '')
  } catch {
    return ''
  }
}

export function writeSkippedMobileVersion(version: string): string {
  const normalized = normalizeVersionTag(version)
  if (typeof localStorage === 'undefined') return normalized
  try {
    if (normalized) localStorage.setItem(MOBILE_SKIPPED_VERSION_KEY, normalized)
    else localStorage.removeItem(MOBILE_SKIPPED_VERSION_KEY)
  } catch {
    /* 隐私模式写存储失败时仅当前会话生效 */
  }
  return normalized
}

export interface MobileUpdateBannerState {
  showBanner: boolean
  version?: string
  dismissKey?: string
}

/** 计算移动端顶部提醒条显隐：检查中、无新版、已跳过或正在考试时保持静默 */
export function getMobileUpdateBannerState(
  state: MobileUpdateState | undefined,
  options: { dialogOpen: boolean; pathname: string; dismissedKey?: string }
): MobileUpdateBannerState {
  if (!state || state.status !== 'available' || !state.latest || !state.resolvedDownloadUrl) {
    return { showBanner: false }
  }
  const version = normalizeVersionTag(state.latest.version)
  if (!version) return { showBanner: false }
  if (state.skippedVersion && normalizeVersionTag(state.skippedVersion) === version) {
    return { showBanner: false }
  }
  const suppressed = options.dialogOpen || options.pathname === '/exam/run'
  const dismissKey = `mobile:${version}`
  return {
    showBanner: !suppressed && options.dismissedKey !== dismissKey,
    version,
    dismissKey
  }
}

export async function checkAndroidRelease(options?: {
  apiBaseUrl?: string
  currentVersion?: string
  fetchImpl?: typeof fetch
  timeoutMs?: number
}): Promise<MobileUpdateState> {
  const currentVersion = normalizeVersionTag(options?.currentVersion ?? getAppVersion()) || '0.0.0'
  const skippedVersion = readSkippedMobileVersion() || undefined
  const base =
    options?.apiBaseUrl !== undefined
      ? normalizeApiBaseUrl(options.apiBaseUrl)
      : defaultApiBaseUrl()
  const fetchFn =
    options?.fetchImpl ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init))
  const timeoutMs = options?.timeoutMs ?? MOBILE_CHECK_TIMEOUT_MS
  const checkedAt = new Date().toISOString()

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetchFn(`${base}${ANDROID_RELEASE_PATH}`, {
      method: 'GET',
      // 服务端已下发 Cache-Control: no-store；避免携带非简单请求头触发 Capacitor WebView 预检拦截
      headers: { Accept: 'application/json' },
      signal: controller.signal
    })
    if (!response.ok) {
      return {
        status: 'error',
        currentVersion,
        skippedVersion,
        checkedAt,
        error: `检查新版本失败（HTTP ${response.status}）`
      }
    }
    const payload = (await response.json()) as Partial<AndroidReleaseResponse>
    if (!payload?.ok || !payload.available || !payload.release) {
      return {
        status: 'up-to-date',
        currentVersion,
        skippedVersion,
        checkedAt
      }
    }
    const resolvedDownloadUrl = resolveExternalDownloadUrl(payload.release.downloadUrl, base)
    if (!resolvedDownloadUrl) {
      return {
        status: 'error',
        currentVersion,
        skippedVersion,
        checkedAt,
        error: '线上版本下载地址无效，请稍后前往官网获取'
      }
    }
    const available = isNewerVersion(payload.release.version, currentVersion)
    return {
      status: available ? 'available' : 'up-to-date',
      currentVersion,
      latest: payload.release,
      resolvedDownloadUrl,
      skippedVersion,
      checkedAt
    }
  } catch (cause) {
    return {
      status: 'error',
      currentVersion,
      skippedVersion,
      checkedAt,
      error: cause instanceof Error && cause.message ? cause.message : '无法连接更新服务器'
    }
  } finally {
    clearTimeout(timer)
  }
}
