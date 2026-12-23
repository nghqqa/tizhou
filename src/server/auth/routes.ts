import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AiPolicyView, AuthIdentity } from '../../shared/server-protocol'
import { AUTH_PATH } from '../../shared/server-protocol'
import { clientAddressOf, readBearerToken, readJsonBody, sendJson } from '../http-utils'
import { RpcError } from '../rpc'
import type { RateLimiter } from './rate-limit'
import { AuthError, type AuthService, type AuthSession } from './service'

export interface AuthRouteDeps {
  auth: AuthService
  /** 取某身份的 AI 使用视图（要读它的学习库，由服务端装配后注入） */
  aiView: (identity: AuthIdentity) => AiPolicyView
  guestLimiter: RateLimiter
  attemptLimiter: RateLimiter
  trustProxy: boolean
  log: (line: string) => void
}

export interface AuthRequestContext {
  req: IncomingMessage
  res: ServerResponse
  cors: Record<string, string>
  maxBodyBytes: number
}

/** 认证路由请求体上限：只接收账号凭据与恢复码，绝不需要 4MB 缓冲 */
const AUTH_MAX_BODY_BYTES = 16 * 1024

function methodNotAllowed(res: ServerResponse, cors: Record<string, string>, allow: string): void {
  sendJson(res, 405, { ok: false, error: '不支持的请求方法' }, { ...cors, Allow: allow })
}

/** 处理 /api/auth/* 下的请求。路径不属于账号接口时返回 false，交给调用方继续路由 */
export async function handleAuthRequest(
  deps: AuthRouteDeps,
  ctx: AuthRequestContext,
  pathname: string,
  method: string
): Promise<boolean> {
  const { req, res, cors } = ctx
  const authBodyLimit = Math.min(ctx.maxBodyBytes, AUTH_MAX_BODY_BYTES)
  const json = async (): Promise<Record<string, unknown>> => {
    const parsed = await readJsonBody(req, authBodyLimit)
    if (!parsed.ok) throw parsed.error
    // 没有请求体或不是对象时当作空参数，由各接口自行给出「请输入邮箱」之类的提示
    return parsed.body !== null && typeof parsed.body === 'object' && !Array.isArray(parsed.body)
      ? (parsed.body as Record<string, unknown>)
      : {}
  }
  /** 可选的当前会话：注册、登录、认领恢复码时用来判断「是否带着未并入的访客数据」。令牌无效不报错，当作没带 */
  const optionalSession = (): AuthSession | undefined => {
    const token = readBearerToken(req)
    return token ? deps.auth.authenticate(token) : undefined
  }
  const requireSession = (): AuthSession => {
    const token = readBearerToken(req)
    const session = token ? deps.auth.authenticate(token) : undefined
    if (!session) throw new RpcError(401, '未登录或登录已过期', 'unauthorized')
    return session
  }
  const limit = (limiter: RateLimiter, kind: 'guest' | 'attempt'): void => {
    if (limiter.allow(`${kind}:${clientAddressOf(req, deps.trustProxy)}`)) return
    throw new RpcError(429, '请求过于频繁，请稍后再试', 'rate-limited')
  }

  const routes: Record<
    string,
    { method: 'GET' | 'POST' | 'DELETE'; allow: string; handle: () => Promise<void> | void }
  > = {
    [AUTH_PATH.guest]: {
      method: 'POST',
      allow: 'POST',
      handle: async () => {
        limit(deps.guestLimiter, 'guest')
        await json()
        sendJson(res, 200, { ok: true, ...deps.auth.createGuest() }, cors)
      }
    },
    [AUTH_PATH.register]: {
      method: 'POST',
      allow: 'POST',
      handle: async () => {
        limit(deps.attemptLimiter, 'attempt')
        const body = await json()
        sendJson(
          res,
          200,
          { ok: true, ...(await deps.auth.register(body, optionalSession())) },
          cors
        )
      }
    },
    [AUTH_PATH.login]: {
      method: 'POST',
      allow: 'POST',
      handle: async () => {
        limit(deps.attemptLimiter, 'attempt')
        const body = await json()
        sendJson(res, 200, { ok: true, ...(await deps.auth.login(body, optionalSession())) }, cors)
      }
    },
    [AUTH_PATH.logout]: {
      method: 'POST',
      allow: 'POST',
      handle: () => {
        const token = readBearerToken(req)!
        requireSession()
        deps.auth.logout(token)
        sendJson(res, 200, { ok: true }, cors)
      }
    },
    [AUTH_PATH.me]: {
      method: 'GET',
      allow: 'GET',
      handle: () => {
        const session = requireSession()
        const me = deps.auth.me(session)
        sendJson(res, 200, { ok: true, ...me, ai: deps.aiView(session.identity) }, cors)
      }
    },
    [AUTH_PATH.account]: {
      method: 'DELETE',
      allow: 'DELETE',
      handle: async () => {
        requireSession()
        // 注销同样按尝试次数限流：它要校验密码，不能成为绕过登录限流的撞库入口
        limit(deps.attemptLimiter, 'attempt')
        const body = await json()
        // 读请求体期间身份可能已经失效（另一处刚注销，或访客并入了账号）：以使用前的那一刻为准
        await deps.auth.deleteAccount(
          requireSession(),
          typeof body.password === 'string' ? body.password : undefined
        )
        sendJson(res, 200, { ok: true }, cors)
      }
    },
    [AUTH_PATH.changePassword]: {
      method: 'POST',
      allow: 'POST',
      handle: async () => {
        requireSession()
        limit(deps.attemptLimiter, 'attempt')
        const body = await json()
        sendJson(
          res,
          200,
          { ok: true, ...(await deps.auth.changePassword(requireSession(), body)) },
          cors
        )
      }
    },
    [AUTH_PATH.resetPassword]: {
      method: 'POST',
      allow: 'POST',
      handle: async () => {
        limit(deps.attemptLimiter, 'attempt')
        const body = await json()
        sendJson(
          res,
          200,
          {
            ok: true,
            ...(await deps.auth.resetPasswordWithRecoveryCode(body, optionalSession()))
          },
          cors
        )
      }
    },
    [AUTH_PATH.recoveryCreate]: {
      method: 'POST',
      allow: 'POST',
      handle: async () => {
        requireSession()
        limit(deps.attemptLimiter, 'attempt')
        await json()
        sendJson(res, 200, { ok: true, ...deps.auth.createRecoveryCode(requireSession()) }, cors)
      }
    },
    [AUTH_PATH.recoveryClaim]: {
      method: 'POST',
      allow: 'POST',
      handle: async () => {
        limit(deps.attemptLimiter, 'attempt')
        const body = await json()
        sendJson(
          res,
          200,
          { ok: true, ...(await deps.auth.claimRecoveryCode(body.code, optionalSession())) },
          cors
        )
      }
    }
  }

  const route = Object.hasOwn(routes, pathname) ? routes[pathname] : undefined
  if (!route) return false
  if (method !== route.method) {
    methodNotAllowed(res, cors, route.allow)
    return true
  }
  try {
    await route.handle()
  } catch (error) {
    if (error instanceof AuthError) {
      sendJson(res, error.status, { ok: false, error: error.message, code: error.code }, cors)
      return true
    }
    throw error
  }
  return true
}
