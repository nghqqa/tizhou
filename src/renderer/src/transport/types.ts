import type {
  AgentStreamEvent,
  AiStreamEvent,
  AppSettings,
  AppUpdateStatus,
  WorkbenchRequest
} from '@shared/contracts'
import type { PlatformCapabilities } from '@shared/platform'

/** 渲染进程与后端（桌面主进程或服务端）通信的唯一通道：
 *  业务代码只依赖本接口，不再直接访问桌面桥接对象或 fetch。
 *  所有订阅方法返回取消函数，取消后不再触发监听器。 */
export interface WorkbenchTransport {
  /** 运行平台标识：桌面端为 process.platform（win32 / darwin / linux），网页端为 web */
  readonly platform: string
  readonly capabilities: PlatformCapabilities
  invoke<T = unknown>(request: WorkbenchRequest): Promise<T>
  onSettingsUpdated(listener: (settings: AppSettings) => void): () => void
  onAiStream(listener: (event: AiStreamEvent) => void): () => void
  onAgentEvent(listener: (event: AgentStreamEvent) => void): () => void
  onFullscreenChanged(listener: (fullscreen: boolean) => void): () => void
  onUpdateStatus(listener: (status: AppUpdateStatus) => void): () => void
  /** 题库图片等附件的可访问地址；仅在 capabilities.assetUrlMode 为 http-url 时调用 */
  resolveAssetUrl(sourceFilePath: string, assetPath: string): string
}
