// 应用壳形态判定、底部 Tab 归属与「我的」页收纳清单：纯函数单测
import { describe, expect, it } from 'vitest'
import { getDefaultCapabilities } from '../src/shared/platform'
import {
  SHELL_TABS,
  buildMeGroups,
  resolveActiveTab,
  resolveShellMode
} from '../src/renderer/src/services/shell-mode'
import { computeKeyboardInset } from '../src/renderer/src/services/viewport'

describe('resolveShellMode', () => {
  it('桌面端无论视口多窄都是侧栏形态：界面放大不能把桌面端切成底部 Tab', () => {
    expect(resolveShellMode(true, 'desktop')).toBe('desktop')
    expect(resolveShellMode(false, 'desktop')).toBe('desktop')
  })

  it('网页端与 App 端窄于断点时切换为移动壳', () => {
    expect(resolveShellMode(true, 'web')).toBe('mobile')
    expect(resolveShellMode(false, 'web')).toBe('desktop')
    expect(resolveShellMode(true, 'capacitor')).toBe('mobile')
    expect(resolveShellMode(false, 'capacitor')).toBe('desktop')
  })
})

describe('底部 Tab', () => {
  it('固定 5 个：今日 / 刷题 / 错题 / 模考 / 我的', () => {
    expect(SHELL_TABS.map((tab) => tab.label)).toEqual(['今日', '刷题', '错题', '模考', '我的'])
    expect(SHELL_TABS.map((tab) => tab.path)).toEqual(['/', '/practice', '/review', '/exam', '/me'])
  })

  it('一级入口各归各的 Tab，模考的作答与结果页仍归「模考」', () => {
    expect(resolveActiveTab('/')).toBe('today')
    expect(resolveActiveTab('/practice')).toBe('practice')
    expect(resolveActiveTab('/review')).toBe('review')
    expect(resolveActiveTab('/exam')).toBe('exam')
    expect(resolveActiveTab('/exam/run')).toBe('exam')
    expect(resolveActiveTab('/exam/result/abc')).toBe('exam')
  })

  it('其余页面一律归「我的」', () => {
    for (const pathname of [
      '/me',
      '/settings',
      '/account',
      '/ai',
      '/knowledge/xingce',
      '/shenlun-solution',
      '/reports'
    ]) {
      expect(resolveActiveTab(pathname), pathname).toBe('me')
    }
  })
})

describe('buildMeGroups', () => {
  const pathsOf = (target: 'desktop' | 'web'): string[] =>
    buildMeGroups(getDefaultCapabilities(target)).flatMap((group) =>
      group.items.map((item) => item.path)
    )

  it('网页端：不收底部 Tab 的四个页面，账号页单独做成身份卡也不进列表', () => {
    const paths = pathsOf('web')
    for (const path of ['/', '/practice', '/review', '/exam', '/account']) {
      expect(paths, path).not.toContain(path)
    }
  })

  it('网页端：规格清单里点到与没点到的入口都在，移动端不丢页面', () => {
    const paths = pathsOf('web')
    for (const path of [
      '/shenlun-solution',
      '/knowledge/xingce',
      '/thinking/xingce',
      '/knowledge/shenlun',
      '/thinking/shenlun',
      '/patterns',
      '/ai',
      '/ai-training',
      '/reports',
      '/diagnosis',
      '/model-settings',
      '/settings'
    ]) {
      expect(paths, path).toContain(path)
    }
    expect(new Set(paths).size).toBe(paths.length)
  })

  it('桌面能力下桌面专属入口也在清单里：清单按能力位生成，而不是写死网页端的那几项', () => {
    const paths = pathsOf('desktop')
    expect(paths).toContain('/knowledge-builder')
    expect(paths).toContain('/environment')
  })

  it('沿用导航原有的分组标题与顺序', () => {
    expect(buildMeGroups(getDefaultCapabilities('web')).map((group) => group.label)).toEqual([
      '知识',
      '提升',
      '系统'
    ])
  })

  it('网页端传入 documentBuckets 时仅保留有文档的知识分类', () => {
    const groupsWithShenlunOnly = buildMeGroups(getDefaultCapabilities('web'), {
      '/knowledge/xingce': 0,
      '/thinking/xingce': 0,
      '/knowledge/shenlun': 12,
      '/thinking/shenlun': 3,
      '/patterns': 0
    })
    const knowledge = groupsWithShenlunOnly.find((group) => group.id === '知识')
    expect(knowledge?.items.map((item) => item.path)).toEqual([
      '/knowledge/shenlun',
      '/thinking/shenlun'
    ])
  })
})

describe('computeKeyboardInset', () => {
  it('没有键盘时为 0', () => {
    expect(computeKeyboardInset(844, 844, 1)).toBe(0)
  })

  it('软键盘占用的高度照实返回', () => {
    expect(computeKeyboardInset(844, 544, 1)).toBe(300)
  })

  it('浏览器工具栏伸缩造成的小差值不算键盘', () => {
    expect(computeKeyboardInset(844, 790, 1)).toBe(0)
  })

  it('放大手势同样会让 visualViewport 变小，那种情况不算键盘', () => {
    expect(computeKeyboardInset(844, 422, 2)).toBe(0)
  })
})
