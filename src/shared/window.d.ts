import type { WorkbenchAPI } from './contracts'

declare global {
  /** 构建期注入的应用版本号（来自 package.json），桌面端 / Web 端 / App 端共用 */
  const __TIZHOU_APP_VERSION__: string | undefined

  interface Window {
    workbench: WorkbenchAPI
  }
}

export {}
