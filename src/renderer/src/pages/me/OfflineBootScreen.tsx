// 断网冷启动的兜底屏：工作台数据要连服务器才能拿到，但已下载的离线题包存在本机，
// 所以连不上时不再停在「应用初始化失败」，直接把离线题包摆出来
import { ArrowClockwiseIcon } from '@phosphor-icons/react'
import { Button } from '@fluentui/react-components'
import { OfflinePacksSection } from '../account/OfflinePacksSection'

export function OfflineBootScreen({ onRetry }: { onRetry: () => void }): React.JSX.Element {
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
        已下载的离线题包可以直接练习。作答会先记在本机，联网后自动同步，不会重复记录。
      </p>
      <OfflinePacksSection />
    </div>
  )
}
