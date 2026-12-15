import { useCallback, useEffect, useState } from 'react'
import { useAppStore } from '../store'

/** 当前生效的深浅色（跟随设置里的「浅色 / 深色 / 跟随系统」）与切换函数。
 *  应用壳、「我的」页与状态栏主题色共用这一处判断 */
export function useResolvedTheme(): { isDark: boolean; toggleTheme: () => void } {
  const settings = useAppStore((state) => state.data?.settings)
  const updateSettings = useAppStore((state) => state.updateSettings)
  const [systemDark, setSystemDark] = useState(
    () => window.matchMedia('(prefers-color-scheme: dark)').matches
  )
  useEffect(() => {
    const media = window.matchMedia('(prefers-color-scheme: dark)')
    const update = (event: MediaQueryListEvent): void => setSystemDark(event.matches)
    media.addEventListener('change', update)
    return () => media.removeEventListener('change', update)
  }, [])
  // 还没有拿到设置时（启动中、断网兜底屏）跟随系统：界面的深浅色不该在没数据时默认落到深色
  const isDark =
    settings?.theme === 'light'
      ? false
      : settings === undefined || settings.theme === 'system'
        ? systemDark
        : true
  const toggleTheme = useCallback((): void => {
    void updateSettings({ theme: isDark ? 'light' : 'dark' })
  }, [updateSettings, isDark])
  return { isDark, toggleTheme }
}
