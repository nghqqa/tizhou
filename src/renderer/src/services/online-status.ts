import { useSyncExternalStore } from 'react'

function subscribeOnline(onStoreChange: () => void): () => void {
  window.addEventListener('online', onStoreChange)
  window.addEventListener('offline', onStoreChange)
  return () => {
    window.removeEventListener('online', onStoreChange)
    window.removeEventListener('offline', onStoreChange)
  }
}

/** 浏览器报告的联网状态。路由器连着但没有外网时它仍为 true，只用来做界面提示，不决定数据是否回传 */
export function useOnlineStatus(): boolean {
  return useSyncExternalStore(
    subscribeOnline,
    () => navigator.onLine,
    () => true
  )
}
