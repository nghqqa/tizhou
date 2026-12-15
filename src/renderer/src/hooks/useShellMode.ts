import { useLayoutEffect } from 'react'
import { MOBILE_SHELL_QUERY, resolveShellMode, type ShellMode } from '../services/shell-mode'
import { getCapabilities } from '../transport'
import { useMediaQuery } from './useMediaQuery'

/** 当前端的应用壳形态：桌面端恒为 desktop；网页端与 App 端窄于 900px 时为 mobile */
export function useShellMode(): ShellMode {
  const isNarrow = useMediaQuery(MOBILE_SHELL_QUERY)
  return resolveShellMode(isNarrow, getCapabilities().target)
}

/** 是否处于底部 Tab 的移动壳 */
export function useMobileShell(): boolean {
  return useShellMode() === 'mobile'
}

/** 把壳形态写到 <html data-shell>，移动端的样式一律挂在它上面，与 JSX 的判断保持同一个事实来源 */
export function useSyncShellMode(): ShellMode {
  const mode = useShellMode()
  useLayoutEffect(() => {
    document.documentElement.dataset.shell = mode
  }, [mode])
  return mode
}
