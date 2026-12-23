import { afterEach, describe, expect, it, vi } from 'vitest'
import { resolveExternalDownloadUrl } from '../src/renderer/src/services/api-base'
import {
  checkAndroidRelease,
  getMobileUpdateBannerState,
  MOBILE_SKIPPED_VERSION_KEY,
  readSkippedMobileVersion,
  writeSkippedMobileVersion
} from '../src/renderer/src/services/mobile-update'
import { compareNumericSemver, isNewerVersion } from '../src/shared/version'

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  })
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('version 语义化比较与移动端 APK 地址校验', () => {
  it('遵循标准 SemVer 预发布优先级正确对比版本（preview < preview.2 < 正式版）', () => {
    expect(compareNumericSemver('1.0.63-preview', '1.0.63')).toBe(-1)
    expect(compareNumericSemver('1.0.63', '1.0.63-preview')).toBe(1)
    expect(compareNumericSemver('1.0.63-preview', '1.0.63-preview.2')).toBe(-1)
    expect(compareNumericSemver('1.0.63-preview.2', '1.0.63-preview.10')).toBe(-1)
    expect(compareNumericSemver('1.0.63-1', '1.0.63-alpha')).toBe(-1)
    expect(compareNumericSemver('1.0.63-alpha', '1.0.63-beta')).toBe(-1)
    expect(compareNumericSemver('v1.0.63-preview+build.1', '1.0.63-preview+build.2')).toBe(0)
    expect(compareNumericSemver('v1.0.64-preview', '1.0.63')).toBe(1)
    expect(compareNumericSemver('1.0.62-preview', '1.0.63')).toBe(-1)
    expect(compareNumericSemver('1.0.63-', '1.0.63')).toBeUndefined()
    expect(compareNumericSemver('1..2', '1.0.2')).toBeUndefined()
    expect(isNewerVersion('1.0.63', '1.0.63-preview')).toBe(true)
    expect(isNewerVersion('1.0.63-preview.2', '1.0.63-preview')).toBe(true)
    expect(isNewerVersion('1.0.64-preview', '1.0.63')).toBe(true)
    expect(isNewerVersion('1.0.63-preview', '1.0.63')).toBe(false)
  })

  it('相对路径基于服务端 apiBaseUrl 的 origin 解析，拒绝跨协议或畸形地址', () => {
    expect(
      resolveExternalDownloadUrl(
        '/downloads/tizhou-v1.0.64-android-preview.apk',
        'https://tizhou.nghqqa.cn/app'
      )
    ).toBe('https://tizhou.nghqqa.cn/downloads/tizhou-v1.0.64-android-preview.apk')
    expect(
      resolveExternalDownloadUrl(
        'https://tizhou.nghqqa.cn/downloads/tizhou-v1.0.64-android-preview.apk'
      )
    ).toBe('https://tizhou.nghqqa.cn/downloads/tizhou-v1.0.64-android-preview.apk')
    expect(
      resolveExternalDownloadUrl('javascript:alert(1)', 'https://tizhou.nghqqa.cn/app')
    ).toBeUndefined()
    expect(resolveExternalDownloadUrl('http://evil.example.com/app.apk')).toBeUndefined()
    expect(resolveExternalDownloadUrl('/downloads/a.apk', '')).toBeUndefined()
  })
})

describe('checkAndroidRelease & getMobileUpdateBannerState', () => {
  it('发现新版本时返回 available 与安全下载链接，否则返回 up-to-date', async () => {
    const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
      expect(String(url)).toBe('https://tizhou.nghqqa.cn/app/api/android-release')
      // 不能携带 Cache-Control 等非简单请求头，避免触发 CORS 预检
      expect(new Headers(init?.headers).has('cache-control')).toBe(false)
      return jsonResponse({
        ok: true,
        available: true,
        release: {
          version: '1.0.64-preview',
          fileName: 'tizhou-v1.0.64-android-preview.apk',
          downloadUrl: '/downloads/tizhou-v1.0.64-android-preview.apk',
          sizeHint: '5.1 MB',
          minAndroid: 'Android 8.0+'
        }
      })
    }) as unknown as typeof fetch

    const hasUpdate = await checkAndroidRelease({
      apiBaseUrl: 'https://tizhou.nghqqa.cn/app/',
      currentVersion: '1.0.63',
      fetchImpl: fetchMock
    })
    expect(hasUpdate.status).toBe('available')
    expect(hasUpdate.resolvedDownloadUrl).toBe(
      'https://tizhou.nghqqa.cn/downloads/tizhou-v1.0.64-android-preview.apk'
    )

    const sameVersion = await checkAndroidRelease({
      apiBaseUrl: 'https://tizhou.nghqqa.cn/app',
      currentVersion: '1.0.64',
      fetchImpl: fetchMock
    })
    expect(sameVersion.status).toBe('up-to-date')
  })

  it('服务端未配置清单或网络错误时分别降级为 up-to-date 与 error', async () => {
    const emptyFetch = (async () =>
      jsonResponse({ ok: true, available: false })) as unknown as typeof fetch
    const noManifest = await checkAndroidRelease({
      apiBaseUrl: 'https://tizhou.nghqqa.cn/app',
      currentVersion: '1.0.63',
      fetchImpl: emptyFetch
    })
    expect(noManifest.status).toBe('up-to-date')

    const errFetch = (async () => {
      throw new Error('network down')
    }) as unknown as typeof fetch
    const failed = await checkAndroidRelease({
      apiBaseUrl: 'https://tizhou.nghqqa.cn/app',
      currentVersion: '1.0.63',
      fetchImpl: errFetch
    })
    expect(failed.status).toBe('error')
    expect(failed.error).toContain('network down')
  })

  it('跳过版本持久化后隐藏顶部提醒条与红点，考试页静默隐藏', () => {
    const store = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
      removeItem: (k: string) => store.delete(k)
    })

    expect(writeSkippedMobileVersion('v1.0.64-preview')).toBe('1.0.64-preview')
    expect(store.get(MOBILE_SKIPPED_VERSION_KEY)).toBe('1.0.64-preview')
    expect(readSkippedMobileVersion()).toBe('1.0.64-preview')

    const baseState = {
      status: 'available' as const,
      currentVersion: '1.0.63',
      latest: {
        version: '1.0.64-preview',
        fileName: 'tizhou-v1.0.64-android-preview.apk',
        downloadUrl: 'https://tizhou.nghqqa.cn/downloads/tizhou-v1.0.64-android-preview.apk'
      },
      resolvedDownloadUrl: 'https://tizhou.nghqqa.cn/downloads/tizhou-v1.0.64-android-preview.apk'
    }

    expect(
      getMobileUpdateBannerState(baseState, { dialogOpen: false, pathname: '/' })
    ).toMatchObject({ showBanner: true, version: '1.0.64-preview' })

    expect(
      getMobileUpdateBannerState(baseState, { dialogOpen: false, pathname: '/exam/run' })
    ).toMatchObject({ showBanner: false })

    expect(
      getMobileUpdateBannerState(
        { ...baseState, skippedVersion: '1.0.64-preview' },
        { dialogOpen: false, pathname: '/' }
      )
    ).toEqual({ showBanner: false })
  })
})
