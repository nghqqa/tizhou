import { useCallback, useSyncExternalStore } from 'react'

/** 订阅一条媒体查询的当前结果，跨过断点时自动重渲染 */
export function useMediaQuery(query: string): boolean {
  const subscribeQuery = useCallback(
    (onStoreChange: () => void) => {
      const media = window.matchMedia(query)
      media.addEventListener('change', onStoreChange)
      return () => media.removeEventListener('change', onStoreChange)
    },
    [query]
  )
  return useSyncExternalStore(
    subscribeQuery,
    () => window.matchMedia(query).matches,
    () => false
  )
}
