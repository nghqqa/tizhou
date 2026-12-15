import { useEffect, useState } from 'react'
import { useAuthStore } from '../services/auth-store'
import type { OfflineSnapshot } from '../services/offline-store'
import { startOfflineStore } from '../services/offline-store-client'
import { getCapabilities } from '../transport'

/** 订阅本机离线缓存与待同步计数，仅在账号可用且支持离线题包的端上启用 */
export function useOfflineSnapshot(): OfflineSnapshot | null {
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

/** 根据联网与离线待同步计数生成侧边栏账号卡状态文案 */
export function formatSignedInSyncStatus(online: boolean, pendingCount = 0): string {
  if (pendingCount > 0) {
    return online ? `已登录 · 待同步 ${pendingCount} 条` : `已登录 · 离线待同步 ${pendingCount} 条`
  }
  return online ? '已登录 · 云端已同步' : '已登录 · 当前离线'
}
