import type { RpcRequestBody } from '../shared/server-protocol'
import { WEB_ALLOWED_RPC_METHODS, isWebRpcAllowed } from '../shared/rpc-policy'
import { createExamHandlers } from '../main/ipc/exam-handlers'
import { createInsightsAiHandlers } from '../main/ipc/insights-ai-handlers'
import { createSettingsHandlers } from '../main/ipc/settings-handlers'
import { createStudyHandlers } from '../main/ipc/study-handlers'
import type { BusinessContext } from '../main/ipc/types'
import { createVaultHandlers } from '../main/ipc/vault-handlers'

type AnyHandler = (params: never) => unknown

/** RPC 层可控的请求错误：status 是回给客户端的 HTTP 状态码，code 让客户端区分失败种类（未登录、超配额等） */
export class RpcError extends Error {
  constructor(
    readonly status: 400 | 401 | 403 | 404 | 405 | 409 | 413 | 415 | 429 | 500,
    message: string,
    readonly code?: string
  ) {
    super(message)
    this.name = 'RpcError'
  }
}

/** 校验请求体形状：必须是 { method: string, params?: object }。各处理器的参数校验仍由业务层负责 */
export function parseRpcRequest(body: RpcRequestBody): { method: string; params: unknown } {
  if (typeof body !== 'object' || body === null || Array.isArray(body))
    throw new RpcError(400, '请求体必须是 JSON 对象')
  const method = body.method
  if (typeof method !== 'string' || method.length === 0 || method.length > 128)
    throw new RpcError(400, '缺少有效的 method 字段')
  const params = body.params
  if (
    params !== undefined &&
    (params === null || typeof params !== 'object' || Array.isArray(params))
  )
    throw new RpcError(400, 'params 必须是对象')
  return { method, params }
}

/** 服务端可分发的处理器表：键恰好是 Web 白名单。桌面专属方法（对话框、本地路径、备份、更新等）
 *  从一开始就不在表里，即使分发层出错也找不到可调用的处理器 */
export type WebHandlerTable = Record<string, AnyHandler>

/**
 * 用一份 BusinessContext 建出全部白名单处理器。五个纯业务工厂与桌面端共用同一份代码；
 * overrides 用于替换个别方法（服务端的 bootstrap 不重新解析题库）。
 */
export function createWebHandlerTable(
  ctx: BusinessContext,
  overrides: WebHandlerTable = {}
): WebHandlerTable {
  const business: Record<string, AnyHandler> = {
    ...createSettingsHandlers(ctx),
    ...createVaultHandlers(ctx),
    ...createStudyHandlers(ctx),
    ...createExamHandlers(ctx),
    ...createInsightsAiHandlers(ctx)
  }
  const table: WebHandlerTable = {}
  for (const method of WEB_ALLOWED_RPC_METHODS) {
    const handler = business[method]
    // 白名单里有而纯业务工厂没覆盖的方法属于编程错误（它只可能落在桌面宿主工厂里），启动即暴露
    if (!handler) throw new Error(`Web 白名单方法 ${method} 没有对应的纯业务处理器`)
    table[method] = handler
  }
  for (const [method, handler] of Object.entries(overrides)) {
    if (!isWebRpcAllowed(method)) throw new Error(`不能为桌面专属方法 ${method} 注册服务端处理器`)
    table[method] = handler
  }
  return table
}
