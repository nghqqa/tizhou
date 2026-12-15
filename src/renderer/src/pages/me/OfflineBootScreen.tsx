// 断网冷启动的兜底屏：工作台数据要连服务器才能拿到，但已下载的离线题包存在本机，
// 所以连不上时不再停在「应用初始化失败」，直接把离线题包摆出来
import { useEffect, useRef } from 'react'
import { ArrowClockwiseIcon } from '@phosphor-icons/react'
import { Button } from '@fluentui/react-components'
import { useOnlineStatus } from '../../services/online-status'
import { OfflinePacksSection } from '../account/OfflinePacksSection'

export function OfflineBootScreen({ onRetry }: { onRetry: () => void }): React.JSX.Element {
  const online = useOnlineStatus()
  const wasOfflineRef = useRef(!online)
  const retryRef = useRef(onRetry)
  retryRef.current = onRetry

  // 断网冷启动后一旦系统网络恢复，自动尝试重连服务器，不必用户手动点按钮
  useEffect(() => {
    if (!online) {
      wasOfflineRef.current = true
      return
    }
    if (wasOfflineRef.current) {
      wasOfflineRef.current = false
      retryRef.current()
    }
  }, [online])

  return (
    <div className="offline-boot" data-testid="offline-boot">
      <header className="offline-boot-head">
        <div className="brand-mark" aria-hidden="true">
          题
        </div>
        <div className="offline-boot-title">
          <strong>题舟</strong>
          <span>当前离线，连不上服务器</span>
        </div>
        <Button appearance="secondary" icon={<ArrowClockwiseIcon />} onClick={onRetry}>
          重试连接
        </Button>
      </header>
      <p className="offline-boot-hint">
        已下载的离线题包可以直接练习。作答会先记在本机，联网后自动重连并同步，不会重复记录。
      </p>
      <OfflinePacksSection />
    </div>
  )
}
