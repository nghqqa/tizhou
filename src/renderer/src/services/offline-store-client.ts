import { ensureNativeNetworkBridgeStarted } from '../platform/capacitor-bridge'
import { getCapabilities, getTransport } from '../transport'
import { OfflineStore, openIndexedDbStorage } from './offline-store'

/** 网页端的离线存储单例：账号状态仓库启动应用时初始化一次 */
let instance: OfflineStore | undefined
let starting: Promise<OfflineStore | undefined> | undefined

/**
 * 启动离线存储（只在支持离线题包的端上）。浏览器不支持 IndexedDB 或存储被禁用时返回 undefined：
 * 在线功能不受影响，只是不能缓存题包
 */
export function startOfflineStore(): Promise<OfflineStore | undefined> {
  const transport = getTransport()
  if (!getCapabilities().offlinePacks) return Promise.resolve(undefined)
  if (instance) return Promise.resolve(instance)
  if (!starting) {
    starting = (async () => {
      try {
        const network = ensureNativeNetworkBridgeStarted()
        const created = new OfflineStore({
          storage: openIndexedDbStorage(),
          // 回传走传输层本身：它抛出的错误带 kind，离线存储据此决定重试还是放弃
          send: (request) => getTransport().invoke(request),
          // 联网状态必须接上：Web 走 navigator.onLine，Capacitor 走 @capacitor/network
          isOnline: () => network.isOnline()
        })
        const stop = created.start(transport, network.target)
        try {
          // 先碰一次存储：IndexedDB 打不开（被禁用、隐私模式）会在这里暴露
          await created.listPacks()
        } catch (error) {
          stop()
          throw error
        }
        instance = created
        return created
      } catch {
        return undefined
      } finally {
        starting = undefined
      }
    })()
  }
  return starting
}

/** 已启动的离线存储；尚未启动或当前环境不支持时为 undefined */
export function getOfflineStore(): OfflineStore | undefined {
  return instance
}
