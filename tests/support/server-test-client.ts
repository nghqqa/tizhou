// Node 服务端集成测试共用的 HTTP 客户端：建立访客会话、带令牌调用 RPC、用一次性票据建立 SSE 连接。
// 刻意不依赖渲染层的 HttpTransport，从协议层面独立验证服务端行为
import type { AuthIdentity } from '../../src/shared/server-protocol'
import {
  AUTH_PATH,
  CLIENT_ID_HEADER,
  EVENTS_PATH,
  EVENTS_TICKET_PATH,
  RPC_PATH,
  SSE_TICKET_QUERY
} from '../../src/shared/server-protocol'

export interface ApiResponse {
  status: number
  headers: Headers
  body: Record<string, any>
}

export interface RpcResponse {
  status: number
  body: Record<string, any>
}

interface Session {
  token: string
  identity: AuthIdentity
}

/** 直接调用一个接口；token 存在时带 Authorization: Bearer */
export async function api(
  origin: string,
  path: string,
  init: { method?: string; token?: string; body?: unknown; headers?: Record<string, string> } = {}
): Promise<ApiResponse> {
  const headers: Record<string, string> = { ...init.headers }
  if (init.body !== undefined) headers['Content-Type'] = 'application/json'
  if (init.token) headers.Authorization = `Bearer ${init.token}`
  const response = await fetch(`${origin}${path}`, {
    method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body)
  })
  const text = await response.text()
  let body: Record<string, any> = {}
  try {
    body = text ? (JSON.parse(text) as Record<string, any>) : {}
  } catch {
    body = { raw: text }
  }
  return { status: response.status, headers: response.headers, body }
}

/** 申请一个全新的访客会话 */
export async function createGuest(origin: string): Promise<Session> {
  const response = await api(origin, AUTH_PATH.guest, { method: 'POST', body: {} })
  if (
    response.status !== 200 ||
    response.body.ok !== true ||
    typeof response.body.token !== 'string'
  )
    throw new Error(`创建访客失败：${response.status} ${JSON.stringify(response.body)}`)
  return { token: response.body.token, identity: response.body.identity as AuthIdentity }
}

export function rpc(
  origin: string,
  token: string | undefined,
  method: string,
  params?: unknown,
  headers: Record<string, string> = {}
): Promise<RpcResponse> {
  return api(origin, RPC_PATH, {
    method: 'POST',
    token,
    body: params === undefined ? { method } : { method, params },
    headers
  }).then((response) => ({ status: response.status, body: response.body }))
}

/** 取出成功信封里的 result；状态码不是 200 或 ok 不为 true 时直接让用例失败并带上响应体 */
export function resultOf<T = Record<string, any>>(response: RpcResponse): T {
  if (response.status !== 200 || response.body.ok !== true)
    throw new Error(`RPC 未成功：HTTP ${response.status} ${JSON.stringify(response.body)}`)
  return response.body.result as T
}

/** 注册：可带一个现有的访客令牌（其学习数据会并入新账号） */
export function register(
  origin: string,
  email: string,
  password: string,
  guestToken?: string
): Promise<ApiResponse> {
  return api(origin, AUTH_PATH.register, {
    method: 'POST',
    token: guestToken,
    body: { email, password }
  })
}

export function login(
  origin: string,
  email: string,
  password: string,
  guestToken?: string
): Promise<ApiResponse> {
  return api(origin, AUTH_PATH.login, {
    method: 'POST',
    token: guestToken,
    body: { email, password }
  })
}

export function me(origin: string, token: string): Promise<ApiResponse> {
  return api(origin, AUTH_PATH.me, { token })
}

/** 用 Bearer 令牌换一张 SSE 票据 */
export async function requestTicket(
  origin: string,
  token: string,
  clientId: string
): Promise<ApiResponse> {
  return api(origin, EVENTS_TICKET_PATH, {
    method: 'POST',
    token,
    headers: { [CLIENT_ID_HEADER]: clientId }
  })
}

export interface SseFrame {
  event?: string
  data?: string
  comment?: string
}

export function parseSseFrame(raw: string): SseFrame {
  const frame: SseFrame = {}
  for (const line of raw.split('\n')) {
    if (line.startsWith(':')) frame.comment = line.slice(1).trim()
    else if (line.startsWith('event:')) frame.event = line.slice(6).trim()
    else if (line.startsWith('data:')) frame.data = line.slice(5).trim()
  }
  return frame
}

export interface SseConnection {
  frames: SseFrame[]
  opened: Promise<void>
  /** 连接读完的时候（服务端主动断开，或我方 close() 之后） */
  ended: Promise<void>
  close: () => Promise<void>
}

/** 持续读取 SSE 流并按帧拆开。controller 就是发给 fetch 的中止信号：close() 靠它真正断开连接 */
function pumpSse(response: Response, controller: AbortController): SseConnection {
  const frames: SseFrame[] = []
  let markOpened: () => void = () => {}
  const opened = new Promise<void>((resolve) => {
    markOpened = resolve
  })
  const reader = response.body!.getReader()
  const decoder = new TextDecoder()
  const pump = (async (): Promise<void> => {
    let buffer = ''
    try {
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        let index = buffer.indexOf('\n\n')
        while (index >= 0) {
          frames.push(parseSseFrame(buffer.slice(0, index)))
          buffer = buffer.slice(index + 2)
          markOpened()
          index = buffer.indexOf('\n\n')
        }
      }
    } catch {
      // 调用方 abort 时读取中断，属正常结束
    }
  })()
  return {
    frames,
    opened,
    ended: pump,
    close: async () => {
      controller.abort()
      await pump
    }
  }
}

/** 凭一张已换到的票据建立 SSE 连接（验证票据的绑定与一次性时需要反复使用同一张票据） */
export async function connectEventsWithTicket(
  origin: string,
  clientId: string,
  ticket: string
): Promise<{ status: number; connection?: SseConnection; body?: Record<string, any> }> {
  const controller = new AbortController()
  const response = await fetch(
    `${origin}${EVENTS_PATH}?clientId=${encodeURIComponent(clientId)}&${SSE_TICKET_QUERY}=${encodeURIComponent(ticket)}`,
    { headers: { Accept: 'text/event-stream' }, signal: controller.signal }
  )
  if (response.status !== 200) {
    const body = (await response.json()) as Record<string, any>
    return { status: response.status, body }
  }
  return { status: 200, connection: pumpSse(response, controller) }
}

/** 按传输层的真实流程建立 SSE：先换票据，再带票据连接 */
export async function openEvents(
  origin: string,
  token: string,
  clientId: string
): Promise<SseConnection> {
  const ticket = await requestTicket(origin, token, clientId)
  if (ticket.status !== 200 || typeof ticket.body.ticket !== 'string')
    throw new Error(`换取 SSE 票据失败：${ticket.status} ${JSON.stringify(ticket.body)}`)
  const connected = await connectEventsWithTicket(origin, clientId, ticket.body.ticket)
  if (!connected.connection)
    throw new Error(`SSE 连接被拒绝：${connected.status} ${JSON.stringify(connected.body)}`)
  return connected.connection
}

/** 直接带任意查询参数连接 SSE（验证拒绝路径用），返回状态码与响应体 */
export async function connectEventsRaw(origin: string, query: string): Promise<ApiResponse> {
  return api(origin, `${EVENTS_PATH}${query}`)
}

export async function waitFor<T>(
  probe: () => T | undefined | false | Promise<T | undefined | false>,
  timeoutMs = 4000
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await probe()
    if (value) return value
    if (Date.now() > deadline) throw new Error('等待条件超时')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}
