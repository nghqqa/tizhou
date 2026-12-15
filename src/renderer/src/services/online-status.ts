import { useSyncExternalStore } from 'react'
import { ensureNativeNetworkBridgeStarted } from '../platform/capacitor-bridge'

function subscribeOnline(onStoreChange: () => void): () => void {
  const { target } = ensureNativeNetworkBridgeStarted()
  target.addEventListener('online', onStoreChange)
  target.addEventListener('offline', onStoreChange)
  return () => {
    target.removeEventListener('online', onStoreChange)
    target.removeEventListener('offline', onStoreChange)
  }
}

/** 运行环境报告的联网状态（Web 走 navigator.onLine，Capacitor 走 @capacitor/network）。
 *  路由器连着但没有外网时它仍可能为 true，只用来做界面提示，不决定数据是否回传 */
export function useOnlineStatus(): boolean {
  return useSyncExternalStore(
    subscribeOnline,
    () => ensureNativeNetworkBridgeStarted().isOnline(),
    () => true
  )
}
