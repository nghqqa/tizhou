import { describe, expect, it } from 'vitest'
import type { AppUpdateStatus } from '../src/shared/contracts'
import {
  getUpdateReminderState,
  normalizeVersionTag
} from '../src/renderer/src/services/update-reminder'

const baseStatus = (patch: Partial<AppUpdateStatus> = {}): AppUpdateStatus => ({
  checking: false,
  available: false,
  downloading: false,
  downloaded: false,
  currentVersion: '1.0.58',
  ...patch
})

describe('normalizeVersionTag', () => {
  it('规范化版本号前导 v 与首尾空白', () => {
    expect(normalizeVersionTag(' v1.0.59 ')).toBe('1.0.59')
    expect(normalizeVersionTag('V1.0.59')).toBe('1.0.59')
    expect(normalizeVersionTag('1.0.59')).toBe('1.0.59')
    expect(normalizeVersionTag(undefined)).toBe('')
  })
})

describe('getUpdateReminderState', () => {
  it('无状态、检查中或无更新时不展示提醒条和角标', () => {
    expect(getUpdateReminderState(null, undefined, { dialogOpen: false, pathname: '/' })).toEqual({
      mode: 'none',
      showBanner: false,
      showSidebarDot: false
    })

    expect(
      getUpdateReminderState(
        baseStatus({ checking: true, available: true, version: '1.0.59' }),
        undefined,
        {
          dialogOpen: false,
          pathname: '/'
        }
      )
    ).toEqual({ mode: 'none', showBanner: false, showSidebarDot: false })

    expect(
      getUpdateReminderState(baseStatus(), undefined, { dialogOpen: false, pathname: '/' })
    ).toEqual({ mode: 'none', showBanner: false, showSidebarDot: false })
  })

  it('后台检查失败时静默隐藏提醒条与角标', () => {
    expect(
      getUpdateReminderState(
        baseStatus({ available: true, version: '1.0.59', error: 'timeout' }),
        undefined,
        { dialogOpen: false, pathname: '/' }
      )
    ).toEqual({ mode: 'none', showBanner: false, showSidebarDot: false })
  })

  it('发现新版本时同时展示顶部提醒条与侧栏角标', () => {
    expect(
      getUpdateReminderState(
        baseStatus({ available: true, version: 'v1.0.59' }),
        { skippedUpdateVersion: '' },
        { dialogOpen: false, pathname: '/' }
      )
    ).toEqual({
      mode: 'available',
      version: '1.0.59',
      dismissKey: '1.0.59:available',
      showBanner: true,
      showSidebarDot: true
    })
  })

  it('跳过当前新版本后隐藏提醒与角标，但发布更高版本后重新提醒', () => {
    const skippedSame = getUpdateReminderState(
      baseStatus({ available: true, version: '1.0.59' }),
      { skippedUpdateVersion: 'v1.0.59' },
      { dialogOpen: false, pathname: '/' }
    )
    expect(skippedSame).toEqual({ mode: 'none', showBanner: false, showSidebarDot: false })

    const newerVersion = getUpdateReminderState(
      baseStatus({ available: true, version: '1.0.60' }),
      { skippedUpdateVersion: '1.0.59' },
      { dialogOpen: false, pathname: '/' }
    )
    expect(newerVersion.showBanner).toBe(true)
    expect(newerVersion.showSidebarDot).toBe(true)
    expect(newerVersion.version).toBe('1.0.60')
  })

  it('点稍后提醒关闭当次提醒条但保留侧栏角标；弹窗打开或模考中不展示顶部条', () => {
    const dismissed = getUpdateReminderState(
      baseStatus({ available: true, version: '1.0.59' }),
      undefined,
      { dialogOpen: false, pathname: '/', dismissedKey: '1.0.59:available' }
    )
    expect(dismissed.showBanner).toBe(false)
    expect(dismissed.showSidebarDot).toBe(true)

    const inDialog = getUpdateReminderState(
      baseStatus({ available: true, version: '1.0.59' }),
      undefined,
      { dialogOpen: true, pathname: '/' }
    )
    expect(inDialog.showBanner).toBe(false)
    expect(inDialog.showSidebarDot).toBe(true)

    const inExam = getUpdateReminderState(
      baseStatus({ available: true, version: '1.0.59' }),
      undefined,
      { dialogOpen: false, pathname: '/exam/run' }
    )
    expect(inExam.showBanner).toBe(false)
    expect(inExam.showSidebarDot).toBe(true)
  })

  it('安装包下载完成后切换为 downloaded 模式，即使曾跳过该版本仍提示安装', () => {
    const ready = getUpdateReminderState(
      baseStatus({ available: true, downloaded: true, version: '1.0.59' }),
      { skippedUpdateVersion: '1.0.59' },
      { dialogOpen: false, pathname: '/', dismissedKey: '1.0.59:available' }
    )
    expect(ready).toEqual({
      mode: 'downloaded',
      version: '1.0.59',
      dismissKey: '1.0.59:downloaded',
      showBanner: true,
      showSidebarDot: true
    })
  })
})
