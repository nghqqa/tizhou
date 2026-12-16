import type { Question } from './contracts'

/** 网页端与 Node 服务端之间的 HTTP 协议约定：路径、请求头与 SSE 事件名。
 *  渲染层 HttpTransport 与服务端共同引用这一份常量，避免两侧拼写漂移；
 *  本文件不依赖任何运行环境，桌面端不会用到。 */

export const API_PREFIX = '/api'
export const HEALTH_PATH = '/api/health'
export const RPC_PATH = '/api/rpc'
export const EVENTS_PATH = '/api/events'
/** SSE 一次性票据：先用 Bearer 令牌换一张 30 秒内有效的单次票据，再用它建立 SSE 连接 */
export const EVENTS_TICKET_PATH = '/api/events/ticket'
export const ASSETS_PATH = '/api/assets'
export const OFFLINE_PACKS_PATH = '/api/offline-packs'
export const QUESTION_FEEDBACK_PATH = '/api/feedback/question'
export const ANDROID_RELEASE_PATH = '/api/android-release'

/** 账号与同步接口。guest / register / login / recovery-code/claim / reset-password 无需登录，其余需要 Bearer 令牌 */
export const AUTH_PATH = {
  guest: '/api/auth/guest',
  register: '/api/auth/register',
  login: '/api/auth/login',
  logout: '/api/auth/logout',
  me: '/api/auth/me',
  account: '/api/auth/account',
  changePassword: '/api/auth/change-password',
  resetPassword: '/api/auth/reset-password',
  recoveryCreate: '/api/auth/recovery-code/create',
  recoveryClaim: '/api/auth/recovery-code/claim'
} as const

/** RPC 请求头：本标签页标识，服务端据此把流式事件路由回发起请求的标签页 */
export const CLIENT_ID_HEADER = 'X-Tizhou-Client-Id'
/** SSE 连接的查询参数名，语义同 CLIENT_ID_HEADER */
export const CLIENT_ID_QUERY = 'clientId'
/** SSE 一次性票据的查询参数名。票据短时单次有效；长期登录令牌只走 Authorization 头，绝不出现在地址里 */
export const SSE_TICKET_QUERY = 'ticket'
/** 登录令牌在浏览器本地存储里的键 */
export const AUTH_TOKEN_STORAGE_KEY = 'tizhou.authToken'
/** 会话身份（访客 / 注册用户与邮箱）在浏览器本地存储里的键：只用于界面展示与判断「登录是否失效」，不作为凭据 */
export const AUTH_IDENTITY_STORAGE_KEY = 'tizhou.authIdentity'

/** SSE 具名事件：ai-stream 与 agent-event 承载流式结果，settings-updated 同步同一用户其他标签页的设置变更 */
export const SSE_EVENT = {
  aiStream: 'ai-stream',
  agentEvent: 'agent-event',
  settingsUpdated: 'settings-updated'
} as const
export type SseEventName = (typeof SSE_EVENT)[keyof typeof SSE_EVENT]

/** RPC 请求体：{ method, params } */
export interface RpcRequestBody {
  method?: unknown
  params?: unknown
}

/** RPC 响应信封：成功 { ok: true, result }，失败 { ok: false, error, code? }。
 *  code 让客户端区分「未登录（令牌失效，需要重新建立会话）」与其他失败 */
export type RpcEnvelope<T = unknown> =
  { ok: true; result: T } | { ok: false; error: string; code?: string }

/** 当前请求所属的身份：注册用户或访客。userId 同时是学习库文件的所有者标识 */
export interface AuthIdentity {
  userId: string
  kind: 'guest' | 'user'
  email?: string
  createdAt: string
}

/** 服务端 AI 策略：
 *  - byok：用户自带 Key，服务端只代发请求
 *  - managed：统一使用平台配置的模型 Key，按日限额
 *  - hybrid：优先用户自带 Key，没有则回落平台 Key 与限额 */
export type AiMode = 'byok' | 'managed' | 'hybrid'

/** 当前身份的 AI 使用情况，随 bootstrap.runtime.ai 与 GET /api/auth/me 返回 */
export interface AiPolicyView {
  mode: AiMode
  /** 当前实际使用谁的 Key：user 自带，platform 平台，none 两边都没有（AI 功能不可用） */
  keySource: 'user' | 'platform' | 'none'
  /** 使用平台 Key 时的每日调用上限；自带 Key 或不限量时为 null */
  dailyLimit: number | null
  usedToday: number
}

export interface AuthSessionResponse {
  token: string
  expiresAt: string
  identity: AuthIdentity
  /** 本次请求是否把当前访客的学习数据并入了目标账号 */
  merged: boolean
}

export interface AuthMeResponse {
  identity: AuthIdentity
  expiresAt: string
  ai: AiPolicyView
  /** 是否已有一个未使用的恢复码 */
  hasRecoveryCode: boolean
}

export interface RecoveryCodeResponse {
  /** 恢复码明文：只在生成时返回这一次，服务端只保存哈希 */
  code: string
  expiresAt: string
}

/** 离线题包里的图片附件：url 是服务端附件地址，客户端断网前预取缓存 */
/** 移动端版本发布信息：由服务端 /api/android-release 返回，供 Capacitor App 检查更新与跳转浏览器下载 APK */
export interface AndroidReleaseInfo {
  version: string
  fileName: string
  downloadUrl: string
  minAndroid?: string
  sizeHint?: string
  sha256?: string
  releaseNotes?: string
  publishedAt?: string
}

export interface AndroidReleaseResponse {
  ok: true
  available: boolean
  release?: AndroidReleaseInfo
}

/** 离线题包里的图片附件：url 是服务端附件地址，客户端断网前预取缓存 */
export interface OfflinePackAsset {
  sourceFilePath: string
  assetPath: string
  url: string
}

export interface OfflinePack {
  /** 本次生成的题包标识：题目是按条件随机抽取的，每次拉取都是一个新的题包 */
  packId: string
  bankFingerprint: string
  subject: 'xingce' | 'shenlun'
  category?: string
  generatedAt: string
  questions: Question[]
  assets: OfflinePackAsset[]
}

export type QuestionFeedbackReason = 'wrong_answer' | 'typo_or_blank' | 'image_issue' | 'other'

export interface QuestionFeedbackRequest {
  questionId: string
  reason: QuestionFeedbackReason
  detail?: string
}

export interface QuestionFeedbackResponse {
  id: string
  createdAt: string
}
