// 应用内是否还有上一屏。手机做题态左上角的「返回」据此决定是后退还是回首页：
// 页面被直接打开、或从主屏幕图标冷启动时没有上一屏，这时直接后退会退出应用或没有反应
let visitedLocations = 0

/** 应用壳在每次路由变化时调用 */
export function noteLocationVisited(): void {
  visitedLocations += 1
}

export function hasPreviousScreen(): boolean {
  return visitedLocations > 1
}
