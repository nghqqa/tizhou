// 「我的」页：底部 Tab 形态下桌面侧栏的聚合入口。页顶是身份卡与离线题包，
// 下面按导航原有的分组收纳其余页面；深浅色切换放在最后
import { useEffect, useState } from 'react'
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
import { useResolvedTheme } from '../../hooks/useResolvedTheme'
import { getAppVersion } from '../../platform/capacitor-bridge'
import { useAuthStore } from '../../services/auth-store'
import type { OfflineSnapshot } from '../../services/offline-store'
import { getOfflineStore, startOfflineStore } from '../../services/offline-store-client'
import { useOnlineStatus } from '../../services/online-status'
import { buildMeGroups } from '../../services/shell-mode'
import { useAppStore } from '../../store'
import { getCapabilities } from '../../transport'

/** 离线存储的状态：题包与待同步条数。只在支持离线题包的端上订阅 */
function useOfflineSnapshot(): OfflineSnapshot | null {
  const accountAvailable = useAuthStore((state) => state.available)
  const supported = accountAvailable && getCapabilities().offlinePacks
  const [snapshot, setSnapshot] = useState<OfflineSnapshot | null>(null)
  useEffect(() => {
    if (!supported) return
    let cancelled = false
    let unsubscribe: (() => void) | undefined
    void startOfflineStore().then((store) => {
      if (cancelled || !store) return
      setSnapshot(store.snapshot)
      unsubscribe = store.subscribe(setSnapshot)
    })
    return () => {
      cancelled = true
      unsubscribe?.()
    }
  }, [supported])
  return snapshot
}

function describeOffline(snapshot: OfflineSnapshot | null, online: boolean): string {
  if (!snapshot) return '正在读取本机缓存…'
  const pending = snapshot.pendingCount
  if (pending > 0) return `${pending} 条作答等待同步`
  return online ? '已缓存的题包在断网时也能练' : '当前离线，可直接练习'
}

export function MePage(): React.JSX.Element {
  const capabilities = getCapabilities()
  const identity = useAuthStore((state) => state.identity)
  const isGuest = !identity || identity.kind === 'guest'
  const online = useOnlineStatus()
  const offline = useOfflineSnapshot()
  const { isDark, toggleTheme } = useResolvedTheme()
  const appData = useAppStore((state) => state.data)
  const docBuckets = appData?.runtime ? appData.vault.documentBuckets : undefined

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

      {buildMeGroups(capabilities).map((group) => (
        <Section key={group.id} title={group.label} className="me-group">
          <nav className="me-list" aria-label={group.label}>
            {group.items.map((item) => {
              const Icon = item.icon
              const isEmptyBucket = Boolean(
                docBuckets && docBuckets[item.path as keyof typeof docBuckets] === 0
              )
              return (
                <Link
                  key={item.path}
                  to={item.path}
                  className={`me-item${isEmptyBucket ? ' is-empty-bucket' : ''}`}
                  title={isEmptyBucket ? '当前在线题库暂未收录此类文档' : undefined}
                >
                  <Icon size={20} aria-hidden />
                  <span className="me-item-text">
                    <strong>{item.label}</strong>
                  </span>
                  {isEmptyBucket && (
                    <em className="nav-empty-tag" aria-hidden="true">
                      暂无
                    </em>
                  )}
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
            <small>版本 v{getAppVersion()} · 隐私政策与账号说明</small>
          </span>
          <CaretRightIcon size={16} className="me-chevron" aria-hidden />
        </Link>
      </Section>
    </div>
  )
}
