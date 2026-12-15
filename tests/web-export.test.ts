// 网页端导出的纯逻辑边界：地址补全、导出通道与产物形态决策。
// 涉及 Blob / window.open 的下载与打印视图部分依赖浏览器环境，不在 node 单测范围内
import { describe, expect, it } from 'vitest'
import { getDefaultCapabilities } from '../src/shared/platform'
import {
  libraryExportChannel,
  toAbsoluteHttpUrl,
  webExportOutcomeKind
} from '../src/renderer/src/services/web-export'

describe('toAbsoluteHttpUrl', () => {
  it('相对地址按 base 补全为绝对地址', () => {
    expect(
      toAbsoluteHttpUrl(
        '/api/assets?sourceFilePath=a.md&assetPath=img.png',
        'http://127.0.0.1:8788/'
      )
    ).toBe('http://127.0.0.1:8788/api/assets?sourceFilePath=a.md&assetPath=img.png')
  })

  it('base 为空无法解析时原样返回，交由共享导出层退化为附图占位', () => {
    expect(toAbsoluteHttpUrl('/api/assets?assetPath=img.png', '')).toBe(
      '/api/assets?assetPath=img.png'
    )
  })

  it('非法 base 同样原样返回而不是抛错', () => {
    expect(toAbsoluteHttpUrl('/api/assets?assetPath=img.png', 'not-a-url')).toBe(
      '/api/assets?assetPath=img.png'
    )
  })

  it('已是绝对地址时原样保留', () => {
    const url = 'https://example.com/api/assets?assetPath=img.png'
    expect(toAbsoluteHttpUrl(url, 'http://127.0.0.1:8788/')).toBe(url)
  })

  it('data URL 不受 base 影响，原样透传', () => {
    const url = 'data:image/png;base64,iVBORw0KGgo='
    expect(toAbsoluteHttpUrl(url, 'http://127.0.0.1:8788/')).toBe(url)
  })
})

describe('导出通道随能力位分流', () => {
  it('桌面端有原生存盘对话框，走主进程 RPC 导出', () => {
    expect(libraryExportChannel(getDefaultCapabilities('desktop'))).toBe('desktop-rpc')
  })

  it('网页端没有原生存盘对话框，走浏览器下载或打印视图', () => {
    expect(libraryExportChannel(getDefaultCapabilities('web'))).toBe('web-browser')
  })

  it('App 端走 Capacitor 原生分享面板', () => {
    expect(libraryExportChannel(getDefaultCapabilities('capacitor'))).toBe('capacitor-share')
  })
})

describe('网页端导出产物形态', () => {
  it('md 与 html 产物是浏览器下载', () => {
    expect(webExportOutcomeKind('markdown')).toBe('download')
    expect(webExportOutcomeKind('html')).toBe('download')
  })

  it('pdf 产物是打印视图，由用户在打印对话框里另存为 PDF', () => {
    expect(webExportOutcomeKind('pdf')).toBe('print-view')
  })
})
