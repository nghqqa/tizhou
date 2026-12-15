// 地址栏与状态栏的主题色：与主题里的应用背景 colorNeutralBackground1 同色（浅 #f5f1e8，深 #151412），
// 移动端浏览器工具栏与 iOS 主屏幕应用的状态栏据此着色
const THEME_COLOR_LIGHT = '#f5f1e8'
const THEME_COLOR_DARK = '#151412'

/** 把当前主题色同步到页面里全部 <meta name="theme-color">（构建期可能注入了带 media 的一深一浅两条） */
export function applyThemeColor(isDark: boolean): void {
  const color = isDark ? THEME_COLOR_DARK : THEME_COLOR_LIGHT
  document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]').forEach((meta) => {
    // 应用主题可能与系统主题不同：两条都写成当前生效的颜色，media 不再参与选择
    meta.removeAttribute('media')
    if (meta.content !== color) meta.content = color
  })
}
