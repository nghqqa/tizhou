import type {
  AgentStreamEvent,
  AiStreamEvent,
  AppSettings,
  AppUpdateStatus,
  PublicBankImportStatus,
  WorkbenchRequest
} from '@shared/contracts'
import type { PlatformCapabilities } from '@shared/platform'
import type {
  AuthIdentity,
  AuthMeResponse,
  AuthSessionResponse,
  OfflinePack,
  QuestionFeedbackRequest,
  QuestionFeedbackResponse,
  RecoveryCodeResponse
} from '@shared/server-protocol'

/** 会话为什么变了：登录失效被切回访客时，界面要提醒用户重新登录 */
export type SessionChangeReason =
  'guest-created' | 'sign-in' | 'sign-out' | 'expired' | 'account-deleted'

export interface SessionChangeEvent {
  identity: AuthIdentity | null
  reason: SessionChangeReason
  /** 变更前的会话身份：离线队列等监听方据此在异步回调里安全迁移旧访客记录或清理旧账号缓存 */
  previousIdentity?: AuthIdentity | null
}

/** 账号与云同步：只在 accountSync 能力为真的端提供（网页端 / App 端），桌面端为 undefined */
export interface AccountClient {
  /** 当前会话信息；还没有会话时先建立访客会话 */
  me(): Promise<AuthMeResponse>
  /** 仅读取本地已缓存的身份（用于断网冷启动时保留离线队列归属，不发网络请求） */
  peekCachedIdentity?(): Promise<AuthIdentity | null>
  login(email: string, password: string): Promise<AuthSessionResponse>
  register(email: string, password: string): Promise<AuthSessionResponse>
  logout(): Promise<void>
  /** 注销：注册账号需要密码确认；访客凭令牌即可 */
  deleteAccount(password?: string): Promise<void>
  /** 已登录正式账号修改密码 */
  changePassword(currentPassword: string, newPassword: string): Promise<AuthSessionResponse>
  /** 忘记密码时用邮箱与恢复码重设密码并直接登录 */
  resetPassword(email: string, code: string, newPassword: string): Promise<AuthSessionResponse>
  /** 生成新的恢复码（同时作废旧的）；明文只返回这一次 */
  createRecoveryCode(): Promise<RecoveryCodeResponse>
  /** 在新设备上认领恢复码，之后本设备就是恢复码所属的那个人 */
  claimRecoveryCode(code: string): Promise<AuthSessionResponse>
  onSessionChanged(listener: (event: SessionChangeEvent) => void): () => void
}

/** 网页端/App 端只读题库的错题反馈通道 */
export interface QuestionFeedbackClient {
  submitQuestionFeedback(input: QuestionFeedbackRequest): Promise<QuestionFeedbackResponse>
}

/** 离线题包下载：只在 offlinePacks 能力为真的端提供 */
export interface OfflinePackClient {
  fetchPack(params: {
    subject?: 'xingce' | 'shenlun'
    category?: string
    count?: number
  }): Promise<OfflinePack>
}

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
  onPublicBankStatus(listener: (status: PublicBankImportStatus) => void): () => void
  /** 题库图片等附件的可访问地址；仅在 capabilities.assetUrlMode 为 http-url 时调用 */
  resolveAssetUrl(sourceFilePath: string, assetPath: string): string
  readonly account?: AccountClient
  readonly offlinePacks?: OfflinePackClient
  readonly feedback?: QuestionFeedbackClient
}
