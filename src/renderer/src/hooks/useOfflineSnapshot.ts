import { useEffect, useState } from 'react'
import { useAuthStore } from '../services/auth-store'
import type { OfflineSnapshot } from '../services/offline-store'
import { startOfflineStore } from '../services/offline-store-client'
import { getCapabilities } from '../transport'

export type OfflineSnapshotStatus = 'loading' | 'ready' | 'unavailable'

export interface OfflineSnapshotState {
  status: OfflineSnapshotStatus
  snapshot: OfflineSnapshot | null
}

/** 订阅本机离线缓存状态与待同步计数，仅在账号可用且支持离线题包的端上启用 */
export function useOfflineSnapshotState(): OfflineSnapshotState {
  const accountAvailable = useAuthStore((state) => state.available)
  const supported = accountAvailable && getCapabilities().offlinePacks
  const [state, setState] = useState<OfflineSnapshotState>(() => ({
    status: supported ? 'loading' : 'unavailable',
    snapshot: null
  }))
  useEffect(() => {
    if (!supported) {
      setState({ status: 'unavailable', snapshot: null })
      return
    }
    let cancelled = false
    let unsubscribe: (() => void) | undefined
    setState((prev) => (prev.status === 'ready' ? prev : { status: 'loading', snapshot: null }))
    void startOfflineStore().then(
      (store) => {
        if (cancelled) return
        if (!store) {
          setState({ status: 'unavailable', snapshot: null })
          return
        }
        setState({ status: 'ready', snapshot: store.snapshot })
        unsubscribe = store.subscribe((snapshot) => setState({ status: 'ready', snapshot }))
      },
      () => {
        if (!cancelled) setState({ status: 'unavailable', snapshot: null })
      }
    )
    return () => {
      cancelled = true
      unsubscribe?.()
    }
  }, [supported])
  return state
}

/** 订阅本机离线缓存与待同步计数，仅在账号可用且支持离线题包的端上启用 */
export function useOfflineSnapshot(): OfflineSnapshot | null {
  return useOfflineSnapshotState().snapshot
}

/** 根据联网与离线待同步计数生成侧边栏账号卡状态文案 */
export function formatSignedInSyncStatus(online: boolean, pendingCount: number | null = 0): string {
  if (pendingCount === null) {
    return online ? '已登录 · 检查本地队列中' : '已登录 · 当前离线'
  }
  if (pendingCount > 0) {
    return online ? `已登录 · 待同步 ${pendingCount} 条` : `已登录 · 离线待同步 ${pendingCount} 条`
  }
  return online ? '已登录 · 云端已同步' : '已登录 · 当前离线'
}
