import { describe, expect, it } from 'vitest'
import { getDefaultCapabilities } from '../src/shared/platform'
import type { PlatformTarget } from '../src/shared/platform'

describe('getDefaultCapabilities', () => {
  it('桌面端默认开启全部桌面能力，关闭账号同步与离线题包，图片走 IPC data URL', () => {
    const capabilities = getDefaultCapabilities('desktop')
    expect(capabilities.target).toBe('desktop')
    expect(capabilities.localVault).toBe(true)
    expect(capabilities.knowledgeBuilder).toBe(true)
    expect(capabilities.obsidian).toBe(true)
    expect(capabilities.autoUpdate).toBe(true)
    expect(capabilities.mobileUpdate).toBe(false)
    expect(capabilities.nativeShare).toBe(false)
    expect(capabilities.haptics).toBe(false)
    expect(capabilities.nativeFullscreen).toBe(true)
    expect(capabilities.nativeUiScale).toBe(true)
    expect(capabilities.localFileDialog).toBe(true)
    expect(capabilities.accountSync).toBe(false)
    expect(capabilities.offlinePacks).toBe(false)
    expect(capabilities.assetUrlMode).toBe('ipc-data-url')
  })

  it('网页端与 App 端默认关闭桌面能力，开启账号同步与离线题包，图片走服务端地址', () => {
    for (const target of ['web', 'capacitor'] as const) {
      const capabilities = getDefaultCapabilities(target)
      expect(capabilities.target).toBe(target)
      expect(capabilities.localVault).toBe(false)
      expect(capabilities.knowledgeBuilder).toBe(false)
      expect(capabilities.obsidian).toBe(false)
      expect(capabilities.autoUpdate).toBe(false)
      expect(capabilities.mobileUpdate).toBe(target === 'capacitor')
      expect(capabilities.nativeShare).toBe(target === 'capacitor')
      expect(capabilities.haptics).toBe(true)
      expect(capabilities.nativeFullscreen).toBe(false)
      expect(capabilities.nativeUiScale).toBe(false)
      expect(capabilities.localFileDialog).toBe(false)
      expect(capabilities.accountSync).toBe(true)
      expect(capabilities.offlinePacks).toBe(true)
      expect(capabilities.assetUrlMode).toBe('http-url')
    }
  })

  it('每次调用返回全新对象，修改一份不影响下一次调用', () => {
    const first = getDefaultCapabilities('desktop')
    first.localVault = false
    first.assetUrlMode = 'http-url'
    const second = getDefaultCapabilities('desktop')
    expect(second.localVault).toBe(true)
    expect(second.assetUrlMode).toBe('ipc-data-url')
    expect(second).not.toBe(first)
  })

  it('未知运行目标直接抛错', () => {
    expect(() => getDefaultCapabilities('unknown' as unknown as PlatformTarget)).toThrow()
  })
})
