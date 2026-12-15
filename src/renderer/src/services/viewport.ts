/** 软键盘占住的高度：iOS 上键盘弹出时布局视口（innerHeight 与 100dvh）都不变，
 *  只有 visualViewport 变小，贴底的输入框会被键盘挡住。差值写进 --tz-keyboard-inset，
 *  应用壳的高度相应减去它。放大手势同样会让 visualViewport 变小，那种情况不算键盘 */
export function computeKeyboardInset(
  innerHeight: number,
  visualViewportHeight: number,
  visualViewportScale: number
): number {
  if (visualViewportScale > 1) return 0
  const inset = Math.round(innerHeight - visualViewportHeight)
  // 小于 80px 的差值多半是浏览器工具栏的伸缩，不是键盘
  return inset >= 80 ? inset : 0
}

/** 监听 visualViewport，把键盘占用的高度写到 <html> 的 --tz-keyboard-inset 上。返回停止函数 */
export function installKeyboardInset(): () => void {
  const viewport = window.visualViewport
  if (!viewport) return () => {}
  const update = (): void => {
    const inset = computeKeyboardInset(window.innerHeight, viewport.height, viewport.scale)
    document.documentElement.style.setProperty('--tz-keyboard-inset', `${inset}px`)
  }
  viewport.addEventListener('resize', update)
  viewport.addEventListener('scroll', update)
  window.addEventListener('resize', update)
  update()
  return () => {
    viewport.removeEventListener('resize', update)
    viewport.removeEventListener('scroll', update)
    window.removeEventListener('resize', update)
    document.documentElement.style.removeProperty('--tz-keyboard-inset')
  }
}
