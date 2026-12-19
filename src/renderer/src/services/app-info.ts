/** 读取构建期注入的应用版本号（兜底返回 0.0.0） */
export function getAppVersion(): string {
  return typeof __TIZHOU_APP_VERSION__ === 'string' && __TIZHOU_APP_VERSION__.trim()
    ? __TIZHOU_APP_VERSION__.trim()
    : '0.0.0'
}
