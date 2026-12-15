import type { PlatformCapabilities } from '@shared/platform'
import {
  createCapacitorAuthStorage,
  getCapacitorPlatform,
  isCapacitorNative
} from '../platform/capacitor-bridge'
import { ElectronTransport } from './electron-transport'
import { createHttpTransport } from './http-transport'
import type { WorkbenchTransport } from './types'

let transportSingleton: WorkbenchTransport | undefined

export function hasElectronBridge(): boolean {
  return typeof window !== 'undefined' && Boolean(window.workbench)
}

/** 渲染层唯一决定传输通道的入口：有桌面桥接走 IPC，Capacitor 原生壳走持久化凭据 HTTP，其余走网页 HTTP，会话内仅创建一次 */
export function getTransport(): WorkbenchTransport {
  if (transportSingleton === undefined) {
    if (hasElectronBridge()) {
      transportSingleton = new ElectronTransport()
    } else if (isCapacitorNative()) {
      transportSingleton = createHttpTransport({
        target: 'capacitor',
        platform: getCapacitorPlatform(),
        ...createCapacitorAuthStorage()
      })
    } else {
      transportSingleton = createHttpTransport()
    }
  }
  return transportSingleton
}

export function setTransport(transport: WorkbenchTransport | undefined): void {
  transportSingleton = transport
}

export function getCapabilities(): PlatformCapabilities {
  return getTransport().capabilities
}
