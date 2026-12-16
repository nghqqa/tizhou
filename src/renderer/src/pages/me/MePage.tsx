// 「我的」页：底部 Tab 形态下桌面侧栏的聚合入口。页顶是身份卡与离线题包，
// 下面按导航原有的分组收纳其余页面；深浅色切换放在最后
import { Link } from 'react-router-dom'
import {
  CaretRightIcon,
  CloudCheckIcon,
  CloudSlashIcon,
  InfoIcon,
  MoonIcon,
  SunIcon,
  UserCircleIcon
} from '@phosphor-icons/react'
import { PageHeader, Section } from '../../components/ui'
import { useOfflineSnapshotState, type OfflineSnapshotState } from '../../hooks/useOfflineSnapshot'
import { useResolvedTheme } from '../../hooks/useResolvedTheme'
import { getAppVersion } from '../../platform/capacitor-bridge'
import { useAuthStore } from '../../services/auth-store'
import { normalizeVersionTag } from '@shared/version'
import { useOnlineStatus } from '../../services/online-status'
import { buildMeGroups } from '../../services/shell-mode'
import { useAppStore } from '../../store'
import { getCapabilities } from '../../transport'

function describeOffline(state: OfflineSnapshotState, online: boolean): string {
  if (state.status === 'unavailable') return '本机离线存储不可用（在线功能不受影响）'
  if (state.status === 'loading' || !state.snapshot) return '正在读取本机缓存…'
  const pending = state.snapshot.pendingCount
  if (pending > 0) return `${pending} 条作答等待同步`
  return online ? '已缓存的题包在断网时也能练' : '当前离线，可直接练习'
}

export function MePage(): React.JSX.Element {
  const capabilities = getCapabilities()
  const identity = useAuthStore((state) => state.identity)
  const isGuest = !identity || identity.kind === 'guest'
  const online = useOnlineStatus()
  const offline = useOfflineSnapshotState()
  const { isDark, toggleTheme } = useResolvedTheme()
  const appData = useAppStore((state) => state.data)
  const mobileUpdate = useAppStore((state) => state.mobileUpdate)
  const docBuckets = appData?.runtime ? appData.vault.documentBuckets : undefined
  const hasMobileUpdate =
    capabilities.mobileUpdate &&
    mobileUpdate?.status === 'available' &&
    Boolean(mobileUpdate.latest) &&
    normalizeVersionTag(mobileUpdate.skippedVersion) !==
      normalizeVersionTag(mobileUpdate.latest?.version)

  return (
    <div className="page me-page" data-testid="me-page">
      <PageHeader eyebrow="个人中心" title="我的" description="账号、学习入口与设置都收在这里。" />

      {capabilities.accountSync && (
        <Section className="me-account">
          <Link to="/account" className="me-account-card" data-testid="me-account">
            <span className="me-account-icon" aria-hidden="true">
              <UserCircleIcon weight={isGuest ? 'regular' : 'fill'} size={26} />
            </span>
            <span className="me-account-body">
              <strong>{isGuest ? '访客身份' : (identity.email ?? '已登录')}</strong>
              <span>{isGuest ? '登录后学习记录可同步到其他设备' : '学习记录已同步到这个账号'}</span>
            </span>
            <CaretRightIcon size={16} className="me-chevron" aria-hidden />
          </Link>
          {capabilities.offlinePacks && (
            <Link to="/account?section=offline" className="me-item" data-testid="me-offline-packs">
              {online ? (
                <CloudCheckIcon size={20} aria-hidden />
              ) : (
                <CloudSlashIcon size={20} aria-hidden className="negative" />
              )}
              <span className="me-item-text">
                <strong>离线题包</strong>
                <small>{describeOffline(offline, online)}</small>
              </span>
              <CaretRightIcon size={16} className="me-chevron" aria-hidden />
            </Link>
          )}
        </Section>
      )}

      {buildMeGroups(capabilities, docBuckets).map((group) => (
        <Section key={group.id} title={group.label} className="me-group">
          <nav className="me-list" aria-label={group.label}>
            {group.items.map((item) => {
              const Icon = item.icon
              return (
                <Link key={item.path} to={item.path} className="me-item">
                  <Icon size={20} aria-hidden />
                  <span className="me-item-text">
                    <strong>{item.label}</strong>
                  </span>
                  <CaretRightIcon size={16} className="me-chevron" aria-hidden />
                </Link>
              )
            })}
          </nav>
        </Section>
      ))}

      <Section title="外观" className="me-group">
        <button type="button" className="me-item" onClick={toggleTheme}>
          {isDark ? <SunIcon size={20} aria-hidden /> : <MoonIcon size={20} aria-hidden />}
          <span className="me-item-text">
            <strong>{isDark ? '切换到浅色模式' : '切换到深色模式'}</strong>
          </span>
        </button>
      </Section>

      <Section title="关于与隐私" className="me-group">
        <Link to="/about" className="me-item" data-testid="me-about-privacy">
          <InfoIcon size={20} aria-hidden />
          <span className="me-item-text">
            <strong>关于与隐私</strong>
            <small>
              版本 v{getAppVersion()} ·{' '}
              {hasMobileUpdate && mobileUpdate?.latest
                ? `发现新版本 v${normalizeVersionTag(mobileUpdate.latest.version)}`
                : '隐私政策与账号说明'}
            </small>
          </span>
          {hasMobileUpdate && (
            <span className="pill is-warning" style={{ marginRight: 4 }}>
              有新版
            </span>
          )}
          <CaretRightIcon size={16} className="me-chevron" aria-hidden />
        </Link>
      </Section>
    </div>
  )
}
