import type {
  AgentStreamEvent,
  AiStreamEvent,
  AppSettings,
  AppUpdateStatus,
  PublicBankImportStatus,
  WorkbenchAPI,
  WorkbenchRequest
} from '@shared/contracts'
import { getDefaultCapabilities } from '@shared/platform'
import type { WorkbenchTransport } from './types'

/** 桥接缺少对应订阅通道时返回的空取消函数，对齐旧代码 off?.() 的容忍语义 */
const noopUnsubscribe = (): void => {}

/** 桌面端传输通道：经预加载桥接访问主进程。
 *  每次调用都通过取值器重新读取 window.workbench，保持旧代码逐调用取桥接的时机（预加载可能晚于渲染层启动）。 */
export class ElectronTransport implements WorkbenchTransport {
  readonly capabilities = getDefaultCapabilities('desktop')

  constructor(private readonly getApi: () => WorkbenchAPI = () => window.workbench) {}

  get platform(): string {
    return this.getApi().platform
  }

  invoke<T>(request: WorkbenchRequest): Promise<T> {
    return this.getApi().invoke<T>(request)
  }

  onSettingsUpdated(listener: (settings: AppSettings) => void): () => void {
    return this.getApi().onSettingsUpdated?.(listener) ?? noopUnsubscribe
  }

  onAiStream(listener: (event: AiStreamEvent) => void): () => void {
    return this.getApi().onAiStream?.(listener) ?? noopUnsubscribe
  }

  onAgentEvent(listener: (event: AgentStreamEvent) => void): () => void {
    return this.getApi().onAgentEvent?.(listener) ?? noopUnsubscribe
  }

  onFullscreenChanged(listener: (fullscreen: boolean) => void): () => void {
    return this.getApi().onFullscreenChanged?.(listener) ?? noopUnsubscribe
  }

  onUpdateStatus(listener: (status: AppUpdateStatus) => void): () => void {
    return this.getApi().onUpdateStatus?.(listener) ?? noopUnsubscribe
  }

  onPublicBankStatus(listener: (status: PublicBankImportStatus) => void): () => void {
    return this.getApi().onPublicBankStatus?.(listener) ?? noopUnsubscribe
  }

  /** 桌面端题库图片经 vault.asset 以 data URL 返回，不会走到 HTTP 图片地址 */
  resolveAssetUrl(): string {
    throw new Error('桌面端图片经 vault.asset 读取，不支持 HTTP 图片地址')
  }
}
