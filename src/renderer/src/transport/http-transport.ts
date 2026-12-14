import type {
  AgentStreamEvent,
  AiStreamEvent,
  AppSettings,
  AppUpdateStatus,
  WorkbenchRequest
} from '@shared/contracts'
import { getDefaultCapabilities } from '@shared/platform'
import type { WorkbenchTransport } from './types'
import {
  ASSETS_PATH,
  AUTH_TOKEN_STORAGE_KEY,
  CLIENT_ID_HEADER,
  CLIENT_ID_QUERY,
  EVENTS_PATH,
  RPC_PATH
} from '@shared/server-protocol'

// 服务端协议常量（路径、请求头、令牌存储键）定义在 src/shared/server-protocol.ts，由渲染层与服务端共同引用；
// 这里原样转出，既有导入与单测不受影响
export {
  ASSETS_PATH,
  AUTH_TOKEN_STORAGE_KEY,
  CLIENT_ID_HEADER,
  CLIENT_ID_QUERY,
  EVENTS_PATH,
  RPC_PATH
} from '@shared/server-protocol'

/** 流式请求发出前等待 SSE 通道 open 的上限；超时后照常发送，宁可丢分片也不卡住请求 */
const STREAM_OPEN_WAIT_MS = 8000

/** 浏览器 EventSource 的最小结构描述，便于单测注入替身 */
export interface EventSourceLike {
  readyState: number
  close(): void
  addEventListener(type: string, listener: (event: { data?: string }) => void): void
  removeEventListener(type: string, listener: (event: { data?: string }) => void): void
}

export type EventSourceFactory = (url: string, init?: EventSourceInit) => EventSourceLike

export interface HttpTransportOptions {
  /** 服务端地址；缺省读 VITE_API_BASE_URL，空串表示同源 */
  apiBaseUrl?: string
  /** 请求令牌；缺省读 localStorage（部分浏览器隐私模式会抛错，须吞掉） */
  getToken?: () => string | null | undefined | Promise<string | null | undefined>
  /** 本标签页标识，服务端据此把流式事件路由回发起请求的标签页 */
  clientId?: string
  fetchImpl?: typeof fetch
  eventSourceFactory?: EventSourceFactory
}

type Listener<T> = (payload: T) => void
type Token = string | null | undefined

/** 撤销最近一次登记：同一监听器重复订阅时逐次抵消，与桌面端逐次登记的语义一致 */
function removeListener<T>(listeners: Array<Listener<T>>, listener: Listener<T>): void {
  const index = listeners.lastIndexOf(listener)
  if (index >= 0) listeners.splice(index, 1)
}

function normalizeBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, '')
}

function defaultBaseUrl(): string {
  const fromEnv = import.meta.env?.VITE_API_BASE_URL
  return typeof fromEnv === 'string' ? normalizeBaseUrl(fromEnv) : ''
}

function defaultReadToken(): Token {
  if (typeof localStorage === 'undefined') return null
  try {
    return localStorage.getItem(AUTH_TOKEN_STORAGE_KEY)
  } catch {
    return null
  }
}

function makeClientId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `client-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}

function defaultEventSourceFactory(url: string, init?: EventSourceInit): EventSourceLike {
  const source = new EventSource(url, { withCredentials: true, ...init })
  return {
    get readyState(): number {
      return source.readyState
    },
    close: () => {
      source.close()
    },
    addEventListener: (type, listener) => {
      source.addEventListener(type, listener as EventListener)
    },
    removeEventListener: (type, listener) => {
      source.removeEventListener(type, listener as EventListener)
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

/** 结果分片经 SSE 通道推送的请求：先等通道 open，服务端才能把流推回本标签页 */
function isStreamingRequest(request: WorkbenchRequest): boolean {
  if (request.method === 'ai.askStream' || request.method === 'agent.run') return true
  return (
    request.method === 'constructed.evaluate' &&
    typeof request.params?.requestId === 'string' &&
    request.params.requestId !== ''
  )
}

/** 网页端传输通道：RPC 走 POST /api/rpc，流式与设置变更事件走共享 SSE 连接 */
export class HttpTransport implements WorkbenchTransport {
  readonly platform = 'web'
  readonly capabilities = getDefaultCapabilities('web')

  private readonly baseUrl: string
  private readonly clientId: string
  private readonly fetchImpl: typeof fetch
  private readonly eventSourceFactory: EventSourceFactory
  private readonly getToken: () => Token | Promise<Token>

  private source: EventSourceLike | null = null
  private channelOpen = false
  private readonly openWaiters = new Set<() => void>()
  private readonly aiStreamListeners: Array<Listener<AiStreamEvent>> = []
  private readonly agentEventListeners: Array<Listener<AgentStreamEvent>> = []
  private readonly settingsListeners: Array<Listener<AppSettings>> = []
  private readonly fullscreenListeners: Array<Listener<boolean>> = []
  private readonly updateStatusListeners: Array<Listener<AppUpdateStatus>> = []

  constructor(options: HttpTransportOptions = {}) {
    this.baseUrl =
      options.apiBaseUrl !== undefined ? normalizeBaseUrl(options.apiBaseUrl) : defaultBaseUrl()
    this.clientId = options.clientId ?? makeClientId()
    // 原生 fetch 必须以全局对象为 this 调用：直接存成字段再以 this.fetchImpl(…) 调用时，
    // this 变成了传输层实例，浏览器按 Web IDL 规则抛出 Illegal invocation（Node 的 fetch 不校验，单测发现不了）
    this.fetchImpl =
      options.fetchImpl ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init))
    this.eventSourceFactory = options.eventSourceFactory ?? defaultEventSourceFactory
    this.getToken = options.getToken ?? defaultReadToken
  }

  async invoke<T>(request: WorkbenchRequest): Promise<T> {
    const token = await this.getToken()
    const streaming = isStreamingRequest(request)
    if (streaming) await this.waitForChannelOpen()
    try {
      return await this.post(request, token)
    } finally {
      // 没有任何订阅者的流式请求不留空连接（订阅者在请求期间提前离开的情况也在此收口）
      if (streaming && this.channelListenerCount() === 0) this.closeChannel()
    }
  }

  onSettingsUpdated(listener: (settings: AppSettings) => void): () => void {
    return this.subscribe(this.settingsListeners, listener, true)
  }

  onAiStream(listener: (event: AiStreamEvent) => void): () => void {
    return this.subscribe(this.aiStreamListeners, listener, true)
  }

  onAgentEvent(listener: (event: AgentStreamEvent) => void): () => void {
    return this.subscribe(this.agentEventListeners, listener, true)
  }

  /** 服务端不推送这两类事件：仅登记监听器保持接口一致，不为此建立 SSE 连接 */
  onFullscreenChanged(listener: (fullscreen: boolean) => void): () => void {
    return this.subscribe(this.fullscreenListeners, listener, false)
  }

  onUpdateStatus(listener: (status: AppUpdateStatus) => void): () => void {
    return this.subscribe(this.updateStatusListeners, listener, false)
  }

  resolveAssetUrl(sourceFilePath: string, assetPath: string): string {
    return `${this.baseUrl}${ASSETS_PATH}?sourceFilePath=${encodeURIComponent(
      sourceFilePath
    )}&assetPath=${encodeURIComponent(assetPath)}`
  }

  private async post<T>(request: WorkbenchRequest, token: Token): Promise<T> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      [CLIENT_ID_HEADER]: this.clientId
    }
    if (token) headers.Authorization = `Bearer ${token}`
    let response: Response
    try {
      response = await this.fetchImpl(`${this.baseUrl}${RPC_PATH}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(request),
        credentials: 'include'
      })
    } catch {
      throw new Error('无法连接服务器，请检查网络或服务地址')
    }
    let payload: unknown
    try {
      payload = await response.json()
    } catch {
      throw new Error(`请求失败（HTTP ${response.status}）`)
    }
    const generic = `请求失败（HTTP ${response.status}）`
    if (isRecord(payload) && payload.ok === true) return payload.result as T
    if (isRecord(payload) && payload.ok === false) {
      throw new Error(typeof payload.error === 'string' && payload.error ? payload.error : generic)
    }
    throw new Error(generic)
  }

  private subscribe<T>(
    listeners: Array<Listener<T>>,
    listener: Listener<T>,
    needsChannel: boolean
  ): () => void {
    listeners.push(listener)
    if (needsChannel) this.ensureChannel()
    return () => {
      removeListener(listeners, listener)
      // 三类流事件共享同一条连接：只有全部订阅者都离开时才关闭
      if (needsChannel && this.channelListenerCount() === 0) this.closeChannel()
    }
  }

  private channelListenerCount(): number {
    return (
      this.aiStreamListeners.length +
      this.agentEventListeners.length +
      this.settingsListeners.length
    )
  }

  /** 共享 SSE 连接：首个订阅者到达时懒建，最后一个订阅者离开时关闭 */
  private ensureChannel(): void {
    if (this.source) return
    const source = this.eventSourceFactory(
      `${this.baseUrl}${EVENTS_PATH}?${CLIENT_ID_QUERY}=${encodeURIComponent(this.clientId)}`,
      { withCredentials: true }
    )
    this.source = source
    this.channelOpen = false
    // 只接受当前连接的事件：已被替换的旧连接迟到的回调不得改写新连接的状态
    const fromCurrentSource =
      (handler: (event: { data?: string }) => void) =>
      (event: { data?: string }): void => {
        if (this.source === source) handler(event)
      }
    source.addEventListener('open', fromCurrentSource(this.handleOpen))
    source.addEventListener('error', fromCurrentSource(this.handleError))
    source.addEventListener('ai-stream', fromCurrentSource(this.handleAiStream))
    source.addEventListener('agent-event', fromCurrentSource(this.handleAgentEvent))
    source.addEventListener('settings-updated', fromCurrentSource(this.handleSettingsUpdated))
  }

  private closeChannel(): void {
    const source = this.source
    if (!source) return
    this.source = null
    this.channelOpen = false
    source.close()
    // 连接已断：等待方不再耗到超时，立即放行，由请求本身给出结果或报错
    this.flushOpenWaiters()
  }

  private waitForChannelOpen(): Promise<void> {
    this.ensureChannel()
    if (this.channelOpen) return Promise.resolve()
    return new Promise<void>((resolve) => {
      const waiter = (): void => {
        this.openWaiters.delete(waiter)
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(waiter, STREAM_OPEN_WAIT_MS)
      this.openWaiters.add(waiter)
    })
  }

  private flushOpenWaiters(): void {
    const waiters = [...this.openWaiters]
    this.openWaiters.clear()
    for (const waiter of waiters) waiter()
  }

  private handleOpen = (): void => {
    this.channelOpen = true
    this.flushOpenWaiters()
  }

  private handleError = (): void => {
    this.channelOpen = false
    // readyState 2（CLOSED）表示浏览器已放弃重连（如鉴权失败），丢弃连接让后续订阅重建；其余错误 EventSource 会自行重连
    if (this.source?.readyState === 2) this.closeChannel()
  }

  private handleAiStream = (event: { data?: string }): void => {
    this.dispatch(this.aiStreamListeners, event.data)
  }

  private handleAgentEvent = (event: { data?: string }): void => {
    this.dispatch(this.agentEventListeners, event.data)
  }

  private handleSettingsUpdated = (event: { data?: string }): void => {
    this.dispatch(this.settingsListeners, event.data)
  }

  private dispatch<T>(listeners: Array<Listener<T>>, raw?: string): void {
    if (raw === undefined) return
    let payload: T
    try {
      payload = JSON.parse(raw) as T
    } catch {
      return
    }
    for (const listener of [...listeners]) listener(payload)
  }
}

export function createHttpTransport(options: HttpTransportOptions = {}): HttpTransport {
  return new HttpTransport(options)
}
