/** 网页端与 Node 服务端之间的 HTTP 协议约定：路径、请求头与 SSE 事件名。
 *  渲染层 HttpTransport 与服务端共同引用这一份常量，避免两侧拼写漂移；
 *  本文件不依赖任何运行环境，桌面端不会用到。 */

export const API_PREFIX = '/api'
export const HEALTH_PATH = '/api/health'
export const RPC_PATH = '/api/rpc'
export const EVENTS_PATH = '/api/events'
export const ASSETS_PATH = '/api/assets'

/** RPC 请求头：本标签页标识，服务端据此把流式事件路由回发起请求的标签页 */
export const CLIENT_ID_HEADER = 'X-Tizhou-Client-Id'
/** SSE 连接的查询参数名，语义同 CLIENT_ID_HEADER */
export const CLIENT_ID_QUERY = 'clientId'
/** 登录令牌在浏览器本地存储里的键（Phase 3 引入账号后启用） */
export const AUTH_TOKEN_STORAGE_KEY = 'tizhou.authToken'

/** SSE 具名事件：ai-stream 与 agent-event 承载流式结果，settings-updated 同步其他标签页的设置变更 */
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

/** RPC 响应信封：成功 { ok: true, result }，失败 { ok: false, error } */
export type RpcEnvelope<T = unknown> = { ok: true; result: T } | { ok: false; error: string }
