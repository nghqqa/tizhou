import type { AppSettings, AppUpdateStatus } from '@shared/contracts'

export interface UpdateReminderState {
  mode: 'none' | 'available' | 'downloaded'
  version?: string
  dismissKey?: string
  showBanner: boolean
  showSidebarDot: boolean
}

export function normalizeVersionTag(version?: string): string {
  return (version ?? '').trim().replace(/^v/i, '')
}

/** 计算工作区顶部更新提醒条与侧栏角标的显隐状态：
 *  - 检查中、无更新、静默报错时不打扰
 *  - 新版本若等于已跳过版本则完全隐藏（手动点击侧栏仍可查看）
 *  - 安装包下载完成后无论之前是否跳过均提示重启安装 */
export function getUpdateReminderState(
  status: AppUpdateStatus | null | undefined,
  settings: Pick<AppSettings, 'skippedUpdateVersion'> | undefined,
  options: { dialogOpen: boolean; pathname: string; dismissedKey?: string | null }
): UpdateReminderState {
  if (!status || status.checking) {
    return { mode: 'none', showBanner: false, showSidebarDot: false }
  }
  const version = normalizeVersionTag(status.version)
  const suppressed = options.dialogOpen || options.pathname === '/exam/run'

  if (status.downloaded && version) {
    const dismissKey = `${version}:downloaded`
    return {
      mode: 'downloaded',
      version,
      dismissKey,
      showSidebarDot: true,
      showBanner: !suppressed && options.dismissedKey !== dismissKey
    }
  }

  if (status.error || !status.available || !version) {
    return { mode: 'none', showBanner: false, showSidebarDot: false }
  }

  const skipped = normalizeVersionTag(settings?.skippedUpdateVersion)
  if (skipped && skipped === version) {
    return { mode: 'none', showBanner: false, showSidebarDot: false }
  }

  const dismissKey = `${version}:available`
  return {
    mode: 'available',
    version,
    dismissKey,
    showSidebarDot: true,
    showBanner: !suppressed && options.dismissedKey !== dismissKey
  }
}
