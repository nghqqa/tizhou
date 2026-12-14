import type { PlatformCapabilities } from '@shared/platform'
import { ElectronTransport } from './electron-transport'
import { createHttpTransport } from './http-transport'
import type { WorkbenchTransport } from './types'

let transportSingleton: WorkbenchTransport | undefined

export function hasElectronBridge(): boolean {
  return typeof window !== 'undefined' && Boolean(window.workbench)
}

/** 渲染层唯一决定传输通道的入口：有桌面桥接走 IPC，否则走 HTTP 服务端，会话内仅创建一次 */
export function getTransport(): WorkbenchTransport {
  if (transportSingleton === undefined) {
    transportSingleton = hasElectronBridge() ? new ElectronTransport() : createHttpTransport()
  }
  return transportSingleton
}

export function setTransport(transport: WorkbenchTransport | undefined): void {
  transportSingleton = transport
}

export function getCapabilities(): PlatformCapabilities {
  return getTransport().capabilities
}
