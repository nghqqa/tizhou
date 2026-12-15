// 联网中断时的全局提示条（仅网页端与 App 端）：告诉用户还能用离线题包继续练
import { Link } from 'react-router-dom'
import { WifiSlashIcon } from '@phosphor-icons/react'
import { useOnlineStatus } from '../services/online-status'
import { getCapabilities } from '../transport'

export function OfflineBanner(): React.JSX.Element | null {
  const online = useOnlineStatus()
  // 桌面端的数据在本机，不存在断网；没有离线题包的端也没有可去的离线入口
  if (online || getCapabilities().target === 'desktop') return null
  return (
    <div className="offline-banner" role="status" data-testid="offline-banner">
      <WifiSlashIcon size={16} aria-hidden />
      <span>当前离线：可以打开离线题包继续练习，作答会在联网后同步。</span>
      {getCapabilities().offlinePacks && (
        <Link to="/account?section=offline" className="offline-banner-link">
          离线题包
        </Link>
      )}
    </div>
  )
}
