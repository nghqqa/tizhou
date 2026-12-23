import type {
  AgentStreamEvent,
  AiStreamEvent,
  AppSettings,
  AppUpdateStatus,
  PublicBankImportStatus,
  WorkbenchRequest
} from '@shared/contracts'
import { getDefaultCapabilities, type PlatformCapabilities } from '@shared/platform'
import type {
  AccountClient,
  OfflinePackClient,
  QuestionFeedbackClient,
  SessionChangeEvent,
  SessionChangeReason,
  WorkbenchTransport
} from './types'
import type {
  AuthIdentity,
  AuthMeResponse,
  AuthSessionResponse,
  OfflinePack,
  QuestionFeedbackResponse,
  RecoveryCodeResponse
} from '@shared/server-protocol'
import {
  ASSETS_PATH,
  AUTH_IDENTITY_STORAGE_KEY,
  AUTH_PATH,
  AUTH_TOKEN_STORAGE_KEY,
  CLIENT_ID_HEADER,
  CLIENT_ID_QUERY,
  EVENTS_PATH,
  EVENTS_TICKET_PATH,
  OFFLINE_PACKS_PATH,
  QUESTION_FEEDBACK_PATH,
  RPC_PATH,
  SSE_TICKET_QUERY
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
/** SSE 断线后的重连退避：票据是一次性的，浏览器自动重连只会被拒，重建连接得由传输层换新票据 */
const RECONNECT_BASE_DELAY_MS = 1000
const RECONNECT_MAX_DELAY_MS = 15_000

/** 传输层失败的种类：离线补传要靠它区分「网络没通，该重试」与「服务端明确拒绝，不该重试」 */
export type TransportErrorKind = 'network' | 'protocol' | 'business' | 'unauthorized'

export class TransportError extends Error {
  constructor(
    message: string,
    readonly kind: TransportErrorKind,
    readonly status?: number,
    readonly code?: string
  ) {
    super(message)
    this.name = 'TransportError'
  }
}

/** 浏览器 EventSource 的最小结构描述，便于单测注入替身 */
export interface EventSourceLike {
  readyState: number
  close(): void
  addEventListener(type: string, listener: (event: { data?: string }) => void): void
  removeEventListener(type: string, listener: (event: { data?: string }) => void): void
}

export type EventSourceFactory = (url: string, init?: EventSourceInit) => EventSourceLike

export interface HttpTransportOptions {
  /** 运行目标：默认 web，Capacitor 原生壳下传入 capacitor */
  target?: 'web' | 'capacitor'
  /** 平台名称：默认 web，Capacitor 原生壳下为 android / ios */
  platform?: string
  /** 服务端地址；缺省读 VITE_API_BASE_URL，空串表示同源 */
  apiBaseUrl?: string
  /** 读取令牌；缺省读 localStorage（部分浏览器隐私模式会抛错，须吞掉） */
  getToken?: () => string | null | undefined | Promise<string | null | undefined>
  /** 保存或清除令牌；缺省写 localStorage */
  setToken?: (token: string | null | undefined) => void
  /** 读取上次记住的会话身份（只用于界面展示与判断「登录是否失效」，不是凭据） */
  getIdentity?: () => AuthIdentity | null | Promise<AuthIdentity | null>
  /** 记住或清除会话身份 */
  setIdentity?: (identity: AuthIdentity | null) => void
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

import { defaultApiBaseUrl, normalizeApiBaseUrl } from '../services/api-base'

function defaultReadToken(): Token {
  if (typeof localStorage === 'undefined') return null
  try {
    return localStorage.getItem(AUTH_TOKEN_STORAGE_KEY)
  } catch {
    return null
  }
}

function defaultWriteToken(token: Token): void {
  if (typeof localStorage === 'undefined') return
  try {
    if (token) localStorage.setItem(AUTH_TOKEN_STORAGE_KEY, token)
    else localStorage.removeItem(AUTH_TOKEN_STORAGE_KEY)
  } catch {
    // 隐私模式下存储不可写：本次会话仍可用，刷新后需要重新建立会话
  }
}

function isAuthIdentity(value: unknown): value is AuthIdentity {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as Record<string, unknown>
  return (
    typeof candidate.userId === 'string' &&
    (candidate.kind === 'guest' || candidate.kind === 'user')
  )
}

function defaultReadIdentity(): AuthIdentity | null {
  if (typeof localStorage === 'undefined') return null
  try {
    const raw = localStorage.getItem(AUTH_IDENTITY_STORAGE_KEY)
    const parsed: unknown = raw ? JSON.parse(raw) : null
    return isAuthIdentity(parsed) ? parsed : null
  } catch {
    return null
  }
}

function defaultWriteIdentity(identity: AuthIdentity | null): void {
  if (typeof localStorage === 'undefined') return
  try {
    if (identity) localStorage.setItem(AUTH_IDENTITY_STORAGE_KEY, JSON.stringify(identity))
    else localStorage.removeItem(AUTH_IDENTITY_STORAGE_KEY)
  } catch {
    // 存不下不影响使用，只是刷新后不知道上次是不是登录用户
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

/** 断网时用本地缓存的图片顶替服务端附件地址；联网时不介入，仍走可被浏览器缓存的 HTTP 地址 */
type AssetUrlOverride = (remoteUrl: string) => string | undefined
let assetUrlOverride: AssetUrlOverride | undefined
let assetUrlOverrideBypassed = 0

export function setAssetUrlOverride(override: AssetUrlOverride | undefined): void {
  assetUrlOverride = override
}

/** 在回调执行期间绕过离线 blob: 地址覆盖，确保题单导出始终拿到稳定的服务端地址 */
export function withoutAssetUrlOverride<T>(fn: () => T): T {
  assetUrlOverrideBypassed += 1
  try {
    return fn()
  } finally {
    assetUrlOverrideBypassed = Math.max(0, assetUrlOverrideBypassed - 1)
  }
}

/** 网页端传输通道：RPC 走 POST /api/rpc，流式与设置变更事件走共享 SSE 连接，账号与会话走 /api/auth/* */
export class HttpTransport implements WorkbenchTransport {
  readonly platform: string
  readonly capabilities: PlatformCapabilities
  readonly account: AccountClient
  readonly offlinePacks: OfflinePackClient
  readonly feedback: QuestionFeedbackClient

  private readonly baseUrl: string
  private readonly clientId: string
  private readonly fetchImpl: typeof fetch
  private readonly eventSourceFactory: EventSourceFactory
  private readonly getToken: () => Token | Promise<Token>
  private readonly setToken: (token: Token) => void
  private readonly getIdentity: () => AuthIdentity | null | Promise<AuthIdentity | null>
  private readonly setIdentity: (identity: AuthIdentity | null) => void
  private readonly usesDefaultStorage: boolean
  private readonly onWindowStorage?: (event: StorageEvent) => void

  /** undefined 表示还没从存储读取，null 表示确认没有令牌 */
  private token: Token = undefined
  private identity: AuthIdentity | null = null
  private sessionLoaded: Promise<void> | null = null
  /** 正在进行的访客会话创建：并发请求共用同一个，不会建出一堆访客 */
  private guestCreation: Promise<string> | null = null
  /** 正在进行的会话续期（单飞锁）：同一失效令牌的并发 401 共用一次续期流程 */
  private renewingSession: { staleToken: string; promise: Promise<string> } | null = null
  /** 已在本标签页确认失效或主动退出的旧令牌：避免在只读存储/滞后读取时把旧令牌当成新会话重新采纳 */
  private readonly rejectedTokens = new Set<string>()

  private source: EventSourceLike | null = null
  private channelOpen = false
  private connecting = false
  /** 建连进行中时又有人需要连接（多半是会话刚被更换）：等这一次收场后重新发起 */
  private reopenRequested = false
  /** 每次关闭或重建连接加一：迟到的异步步骤据此发现自己已经过期 */
  private channelGeneration = 0
  private reconnectAttempt = 0
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined
  private readonly openWaiters = new Set<() => void>()
  private readonly aiStreamListeners: Array<Listener<AiStreamEvent>> = []
  private readonly agentEventListeners: Array<Listener<AgentStreamEvent>> = []
  private readonly settingsListeners: Array<Listener<AppSettings>> = []
  private readonly fullscreenListeners: Array<Listener<boolean>> = []
  private readonly updateStatusListeners: Array<Listener<AppUpdateStatus>> = []
  private readonly publicBankStatusListeners: Array<Listener<PublicBankImportStatus>> = []
  private readonly sessionListeners: Array<Listener<SessionChangeEvent>> = []

  constructor(options: HttpTransportOptions = {}) {
    const target = options.target ?? 'web'
    this.platform = options.platform ?? (target === 'capacitor' ? 'capacitor' : 'web')
    this.capabilities = getDefaultCapabilities(target)
    this.baseUrl =
      options.apiBaseUrl !== undefined
        ? normalizeApiBaseUrl(options.apiBaseUrl)
        : defaultApiBaseUrl()
    this.clientId = options.clientId ?? makeClientId()
    // 原生 fetch 必须以全局对象为 this 调用：直接存成字段再以 this.fetchImpl(…) 调用时，
    // this 变成了传输层实例，浏览器按 Web IDL 规则抛出 Illegal invocation（Node 的 fetch 不校验，单测发现不了）
    this.fetchImpl =
      options.fetchImpl ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init))
    this.eventSourceFactory = options.eventSourceFactory ?? defaultEventSourceFactory
    this.getToken = options.getToken ?? defaultReadToken
    this.setToken = options.setToken ?? defaultWriteToken
    this.getIdentity = options.getIdentity ?? defaultReadIdentity
    this.setIdentity = options.setIdentity ?? defaultWriteIdentity
    this.usesDefaultStorage = options.getToken === undefined && options.setToken === undefined
    if (
      this.usesDefaultStorage &&
      typeof window !== 'undefined' &&
      typeof window.addEventListener === 'function'
    ) {
      this.onWindowStorage = (event: StorageEvent) => {
        if (
          event.key !== null &&
          event.key !== AUTH_TOKEN_STORAGE_KEY &&
          event.key !== AUTH_IDENTITY_STORAGE_KEY
        ) {
          return
        }
        void this.syncFromStorage()
      }
      window.addEventListener('storage', this.onWindowStorage)
    }

    this.account = {
      me: async () => {
        const me = await this.requestJson(AUTH_PATH.me, {
          method: 'GET',
          token: await this.ensureToken()
        })
        this.rememberIdentity(me.identity)
        return me as unknown as AuthMeResponse
      },
      peekCachedIdentity: async () => {
        const stored = await this.readStoredSession()
        return stored.token ? stored.identity : null
      },
      login: (email, password) => this.signIn(AUTH_PATH.login, email, password),
      register: (email, password) => this.signIn(AUTH_PATH.register, email, password),
      logout: async () => {
        const token = await this.ensureToken()
        try {
          await this.requestJson(AUTH_PATH.logout, { method: 'POST', token, body: {} })
        } catch (error) {
          // 令牌本来就已失效：会话早没了，退出照样算成功
          if (!(error instanceof TransportError) || error.kind !== 'unauthorized') throw error
        }
        const previousIdentity = this.identity
        await this.forgetSession()
        this.emitSession('sign-out', previousIdentity)
        // 退出后界面仍需要一个可用会话：紧接着就是一个全新的访客身份
        await this.ensureToken()
      },
      deleteAccount: async (password) => {
        const token = await this.ensureToken()
        await this.requestJson(AUTH_PATH.account, {
          method: 'DELETE',
          token,
          body: password ? { password } : {}
        })
        const previousIdentity = this.identity
        await this.forgetSession()
        this.emitSession('account-deleted', previousIdentity)
        await this.ensureToken()
      },
      createRecoveryCode: async () => {
        const created = await this.requestJson(AUTH_PATH.recoveryCreate, {
          method: 'POST',
          token: await this.ensureToken(),
          body: {}
        })
        return created as unknown as RecoveryCodeResponse
      },
      changePassword: async (currentPassword, newPassword) => {
        const updated = (await this.requestJson(AUTH_PATH.changePassword, {
          method: 'POST',
          token: await this.ensureToken(),
          body: { currentPassword, newPassword }
        })) as unknown as AuthSessionResponse
        this.adoptSession(updated, 'sign-in')
        return updated
      },
      resetPassword: async (email, code, newPassword) => {
        const token = await this.currentToken()
        const reset = (await this.requestJson(AUTH_PATH.resetPassword, {
          method: 'POST',
          token,
          body: { email, code, newPassword }
        })) as unknown as AuthSessionResponse
        this.adoptSession(reset, 'sign-in')
        return reset
      },
      claimRecoveryCode: async (code) => {
        // 带上当前会话（多半是访客）：服务端会把它的学习数据并入恢复码所属的账号
        const token = await this.currentToken()
        const claimed = (await this.requestJson(AUTH_PATH.recoveryClaim, {
          method: 'POST',
          token,
          body: { code }
        })) as unknown as AuthSessionResponse
        this.adoptSession(claimed, 'sign-in')
        return claimed
      },
      onSessionChanged: (listener) => this.subscribe(this.sessionListeners, listener, false)
    }

    this.offlinePacks = {
      fetchPack: async (params) => {
        const query = new URLSearchParams()
        if (params.subject) query.set('subject', params.subject)
        if (params.category) query.set('category', params.category)
        if (params.count !== undefined) query.set('count', String(params.count))
        const token = await this.ensureToken()
        const response = await this.requestJson(`${OFFLINE_PACKS_PATH}?${query}`, {
          method: 'GET',
          token
        })
        return response.pack as OfflinePack
      }
    }

    this.feedback = {
      submitQuestionFeedback: async (input) => {
        const token = await this.ensureToken()
        const response = await this.requestJson(QUESTION_FEEDBACK_PATH, {
          method: 'POST',
          token,
          body: input
        })
        return {
          id: String(response.id ?? ''),
          createdAt: String(response.createdAt ?? '')
        } as QuestionFeedbackResponse
      }
    }
  }

  async invoke<T>(request: WorkbenchRequest): Promise<T> {
    const token = await this.ensureToken()
    const streaming = isStreamingRequest(request)
    if (streaming) {
      this.ensureChannel()
      await this.waitForChannelOpen()
    }
    try {
      try {
        return await this.postRpc<T>(request, token)
      } catch (error) {
        // 令牌失效（过期、被撤销、服务端重启后账号被删）：
        // 若原身份是登录用户，禁止静默切到新匿名访客并重放请求（避免把已登录用户的写操作误记到访客名下）；
        // 仅在原身份本身就是访客或另一标签页已切到新的正式账号时才自动重放一次
        if (!(error instanceof TransportError) || error.kind !== 'unauthorized') throw error
        const wasSignedIn = this.identity?.kind === 'user'
        const previousUserId = this.identity?.userId ?? null
        const renewedToken = await this.renewSession(token)
        const nowRefreshedSameUser =
          this.identity?.kind === 'user' &&
          renewedToken !== token &&
          this.identity.userId === previousUserId
        if (wasSignedIn && !nowRefreshedSameUser) throw error
        return this.postRpc<T>(request, renewedToken)
      }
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

  onPublicBankStatus(listener: (status: PublicBankImportStatus) => void): () => void {
    return this.subscribe(this.publicBankStatusListeners, listener, false)
  }

  resolveAssetUrl(sourceFilePath: string, assetPath: string): string {
    const remoteUrl = `${this.baseUrl}${ASSETS_PATH}?sourceFilePath=${encodeURIComponent(
      sourceFilePath
    )}&assetPath=${encodeURIComponent(assetPath)}`
    return assetUrlOverrideBypassed > 0 ? remoteUrl : (assetUrlOverride?.(remoteUrl) ?? remoteUrl)
  }

  // ---- 会话 ----

  /** 当前令牌；还没有会话时返回 null，不主动创建 */
  private async currentToken(): Promise<Token> {
    await this.loadStoredSession()
    return this.token
  }

  /** 当前令牌；没有时先建立一个访客会话（免登录即用）。skipChannelReopen 仅在 SSE 401 续期内部传入 */
  private async ensureToken(skipChannelReopen = false): Promise<string> {
    const existing = await this.currentToken()
    if (existing) return existing
    if (!this.guestCreation) {
      this.guestCreation = this.createGuestSession(skipChannelReopen).finally(() => {
        this.guestCreation = null
      })
    }
    return this.guestCreation
  }

  private async readStoredSession(): Promise<{ token: Token; identity: AuthIdentity | null }> {
    try {
      const [token, identity] = await Promise.all([
        this.getToken(),
        Promise.resolve().then(() => this.getIdentity())
      ])
      return { token: token ?? null, identity: isAuthIdentity(identity) ? identity : null }
    } catch {
      return { token: null, identity: null }
    }
  }

  /** 与共享存储同步（多标签页场景）：若其他标签页已切换登录/退出，采纳最新令牌并通知界面 */
  private async syncFromStorage(): Promise<boolean> {
    await this.loadStoredSession()
    const stored = await this.readStoredSession()
    const tokenChanged = stored.token !== this.token
    const identityChanged =
      (stored.identity?.userId ?? null) !== (this.identity?.userId ?? null) ||
      (stored.identity?.kind ?? null) !== (this.identity?.kind ?? null)
    if (!tokenChanged && !identityChanged) return false
    const previousIdentity = this.identity
    this.token = stored.token
    this.identity = stored.identity
    if (tokenChanged) this.closeChannel()
    const reason: SessionChangeReason = !stored.token
      ? previousIdentity?.kind === 'user'
        ? 'sign-out'
        : 'guest-created'
      : stored.identity?.kind === 'user'
        ? 'sign-in'
        : 'guest-created'
    this.emitSession(reason, previousIdentity)
    return true
  }

  /** 第一次用到会话时从存储读取令牌与身份；读取失败按「没有会话」处理 */
  private async loadStoredSession(): Promise<void> {
    if (this.sessionLoaded) return this.sessionLoaded
    this.sessionLoaded = (async () => {
      const stored = await this.readStoredSession()
      this.token = stored.token
      this.identity = stored.identity
    })()
    return this.sessionLoaded
  }

  private async createGuestSession(skipChannelReopen = false): Promise<string> {
    const beforeStored = await this.readStoredSession()
    const session = (await this.requestJson(AUTH_PATH.guest, {
      method: 'POST',
      body: {}
    })) as unknown as AuthSessionResponse
    if (typeof session.token !== 'string' || !session.token)
      throw new TransportError('服务端没有返回访客会话', 'protocol')
    // 等待期间本标签页或其他标签页已经换好了会话（注册、登录或恢复码认领的响应先到）：
    // 以最新会话为准，晚到的访客会话绝不能把刚拿到的账号令牌覆盖掉
    if (this.token) return this.token
    const afterStored = await this.readStoredSession()
    if (
      afterStored.token &&
      afterStored.token !== beforeStored.token &&
      !this.rejectedTokens.has(afterStored.token)
    ) {
      const previousIdentity = this.identity
      this.token = afterStored.token
      this.identity = afterStored.identity
      this.closeChannel(!skipChannelReopen)
      this.emitSession(
        afterStored.identity?.kind === 'user' ? 'sign-in' : 'guest-created',
        previousIdentity
      )
      return afterStored.token
    }
    this.adoptSession(session, 'guest-created', !skipChannelReopen)
    return session.token
  }

  private async signIn(
    path: string,
    email: string,
    password: string
  ): Promise<AuthSessionResponse> {
    // 带上当前会话（多半是访客）：服务端会把它的学习数据并入登录的账号
    const token = await this.currentToken()
    const session = (await this.requestJson(path, {
      method: 'POST',
      token,
      body: { email, password }
    })) as unknown as AuthSessionResponse
    this.adoptSession(session, 'sign-in')
    return session
  }

  /** 换用一个新的会话：保存令牌与身份，断开绑定在旧会话上的 SSE 连接，通知界面 */
  private adoptSession(
    session: AuthSessionResponse,
    reason: SessionChangeReason,
    reopenChannel = true
  ): void {
    const previousIdentity = this.identity
    this.rejectedTokens.delete(session.token)
    this.token = session.token
    this.setToken(session.token)
    this.rememberIdentity(session.identity)
    this.closeChannel(reopenChannel)
    this.emitSession(reason, previousIdentity)
  }

  private rememberIdentity(identity: unknown): void {
    this.identity = isAuthIdentity(identity) ? identity : null
    this.setIdentity(this.identity)
  }

  /** 丢掉当前会话（退出、注销、令牌失效）：清掉本机保存的令牌与身份，断开绑定在它上面的连接。
   *  若传入 expectedToken，则只在共享存储里的令牌仍等于它时才删，防止多标签页下误删另一标签页刚写入的登录令牌。
   *  skipReopen=true 用于 401 续期流程内部：避免触发 0ms 立即重连形成死循环，由调用方负责重试或退避 */
  private async forgetSession(expectedToken?: string, skipReopen = false): Promise<boolean> {
    if (expectedToken !== undefined) {
      this.rejectedTokens.add(expectedToken)
      const stored = await this.readStoredSession()
      if (
        stored.token &&
        stored.token !== expectedToken &&
        !this.rejectedTokens.has(stored.token)
      ) {
        // 另一标签页已经写入了新令牌：采纳新会话，不抹掉共享存储
        const previousIdentity = this.identity
        this.token = stored.token
        this.identity = stored.identity
        this.closeChannel(!skipReopen)
        this.emitSession(
          stored.identity?.kind === 'user' ? 'sign-in' : 'guest-created',
          previousIdentity
        )
        return false
      }
    } else if (this.token) {
      this.rejectedTokens.add(this.token)
    }
    this.token = null
    this.setToken(null)
    this.rememberIdentity(null)
    this.closeChannel(!skipReopen)
    return true
  }

  /** 令牌已失效：加单飞锁避免并发 401 反复建访客。先检查本标签页与共享存储是否已换新会话；
   *  确认确实失效才清理并换新会话。之前是登录用户时提醒界面「登录已失效，请重新登录」 */
  private renewSession(staleToken: string, skipChannelReopen = false): Promise<string> {
    if (this.renewingSession?.staleToken === staleToken) {
      return this.renewingSession.promise
    }
    const promise = this.performRenewSession(staleToken, skipChannelReopen).finally(() => {
      if (this.renewingSession?.promise === promise) this.renewingSession = null
    })
    this.renewingSession = { staleToken, promise }
    return promise
  }

  private async performRenewSession(
    staleToken: string,
    skipChannelReopen = false
  ): Promise<string> {
    this.rejectedTokens.add(staleToken)
    // 1. 本标签页内已有并发请求换过会话，直接用它
    if (this.token !== staleToken) return this.ensureToken()
    // 2. 重读共享存储：另一标签页可能已完成登录/注册或续期，直接采纳新令牌
    const stored = await this.readStoredSession()
    if (stored.token && stored.token !== staleToken && !this.rejectedTokens.has(stored.token)) {
      const previousIdentity = this.identity
      this.token = stored.token
      this.identity = stored.identity
      this.closeChannel(!skipChannelReopen)
      this.emitSession(
        stored.identity?.kind === 'user' ? 'sign-in' : 'guest-created',
        previousIdentity
      )
      return stored.token
    }
    const previousIdentity = this.identity
    const wasSignedIn = previousIdentity?.kind === 'user'
    const cleared = await this.forgetSession(staleToken, skipChannelReopen)
    if (!cleared && this.token) return this.token
    const fresh = await this.ensureToken(skipChannelReopen)
    if (wasSignedIn) this.emitSession('expired', previousIdentity)
    return fresh
  }

  private emitSession(reason: SessionChangeReason, previousIdentity?: AuthIdentity | null): void {
    const event: SessionChangeEvent = {
      identity: this.identity,
      reason,
      ...(previousIdentity !== undefined ? { previousIdentity } : {})
    }
    for (const listener of [...this.sessionListeners]) listener(event)
  }

  // ---- HTTP ----

  /** 发 JSON 请求并取出 { ok: true, ... } 信封。失败一律抛 TransportError，带上学区分种的 kind */
  private async requestJson(
    path: string,
    init: { method?: string; token?: Token; body?: unknown; headers?: Record<string, string> } = {}
  ): Promise<Record<string, unknown>> {
    const headers: Record<string, string> = {
      ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...init.headers
    }
    if (init.token) headers.Authorization = `Bearer ${init.token}`
    let response: Response
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method: init.method ?? 'POST',
        headers,
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
        credentials: 'include'
      })
    } catch {
      throw new TransportError('无法连接服务器，请检查网络或服务地址', 'network')
    }
    let payload: unknown
    try {
      payload = await response.json()
    } catch {
      throw new TransportError(`请求失败（HTTP ${response.status}）`, 'protocol', response.status)
    }
    return this.unwrap(payload, response.status)
  }

  private unwrap(payload: unknown, status: number): Record<string, unknown> {
    const generic = `请求失败（HTTP ${status}）`
    if (!isRecord(payload)) throw new TransportError(generic, 'protocol', status)
    if (payload.ok === true) return payload
    if (payload.ok === false) {
      const message = typeof payload.error === 'string' && payload.error ? payload.error : generic
      const code = typeof payload.code === 'string' ? payload.code : undefined
      const unauthorized = status === 401 || code === 'unauthorized'
      throw new TransportError(message, unauthorized ? 'unauthorized' : 'business', status, code)
    }
    throw new TransportError(generic, 'protocol', status)
  }

  private async postRpc<T>(request: WorkbenchRequest, token: Token): Promise<T> {
    const payload = await this.requestJson(RPC_PATH, {
      method: 'POST',
      token,
      body: request,
      headers: { [CLIENT_ID_HEADER]: this.clientId }
    })
    return payload.result as T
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

  // ---- SSE 通道 ----

  private channelListenerCount(): number {
    return (
      this.aiStreamListeners.length +
      this.agentEventListeners.length +
      this.settingsListeners.length
    )
  }

  private hasChannelListeners(): boolean {
    return this.channelListenerCount() > 0
  }

  /** 需要一条连接（有订阅者，或有流式请求在等 open）时调用。
   *  浏览器的 EventSource 发不出 Authorization 头，而长期登录令牌不能放进地址栏，
   *  所以先用令牌换一张 30 秒内有效的一次性票据，再带票据建连 */
  private ensureChannel(): void {
    if (this.source) return
    // 已有一次建连在进行：如果它已经过期（会话换了），等它收场后按当前的需要重新发起
    if (this.connecting) {
      this.reopenRequested = true
      return
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = undefined
    }
    this.connecting = true
    const generation = ++this.channelGeneration
    void this.openChannel(generation).then(
      () => this.settledConnect(generation, false),
      () => this.settledConnect(generation, true)
    )
  }

  private async openChannel(generation: number): Promise<void> {
    let token = await this.ensureToken()
    let ticket: string
    try {
      ticket = await this.requestTicket(token)
    } catch (error) {
      // 换票据时才发现令牌失效：跳过 0ms 重连排队，在当前建连周期内最多续期重试一次；
      // 若期间连接已被外部会话变更替代（reopenRequested）则让出，若续期后仍 401 则抛错交由退避重连处理
      if (!(error instanceof TransportError) || error.kind !== 'unauthorized') throw error
      token = await this.renewSession(token, true)
      if (this.reopenRequested || this.source) return
      if (!this.hasChannelListeners() && this.openWaiters.size === 0) return
      generation = this.channelGeneration
      ticket = await this.requestTicket(token)
    }
    // 等待期间连接被关闭：这一次的结果已经过期，由排队的重建接手
    if (generation !== this.channelGeneration) return
    // 没有订阅者也要建：流式请求要等这条连接 open 之后才发出
    const source = this.eventSourceFactory(
      `${this.baseUrl}${EVENTS_PATH}?${CLIENT_ID_QUERY}=${encodeURIComponent(
        this.clientId
      )}&${SSE_TICKET_QUERY}=${encodeURIComponent(ticket)}`,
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

  /** 一次建连尝试的收尾：先把「正在连接」清掉，之后才允许排队的重建或退避重连排上 */
  private settledConnect(generation: number, failed: boolean): void {
    this.connecting = false
    if (generation !== this.channelGeneration) {
      // 等待期间连接被关闭（会话换了）：有人在等着重新建连的话现在发起
      if (this.reopenRequested && !this.source) {
        this.reopenRequested = false
        this.ensureChannel()
      }
      return
    }
    this.reopenRequested = false
    if (failed) this.channelFailed(generation)
  }

  private async requestTicket(token: string): Promise<string> {
    const payload = await this.requestJson(EVENTS_TICKET_PATH, {
      method: 'POST',
      token,
      headers: { [CLIENT_ID_HEADER]: this.clientId }
    })
    if (typeof payload.ticket !== 'string' || !payload.ticket)
      throw new TransportError('服务端没有返回 SSE 票据', 'protocol')
    return payload.ticket
  }

  private closeChannel(reopenIfSubscribed = true): void {
    this.channelGeneration += 1
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = undefined
    }
    this.reconnectAttempt = 0
    const source = this.source
    this.source = null
    this.channelOpen = false
    source?.close()
    // 连接已断：等待方不再耗到超时，立即放行，由请求本身给出结果或报错
    this.flushOpenWaiters()
    // 还有订阅者（会话刚被更换）：立刻用新会话重建（401 续期内部由调用方控制重试/退避）
    if (reopenIfSubscribed && this.hasChannelListeners()) this.ensureChannel()
  }

  /** 建连失败或连接被断开：只要还有订阅者就退避后换一张新票据重建 */
  private channelFailed(generation: number): void {
    if (generation !== this.channelGeneration) return
    this.flushOpenWaiters()
    if (this.hasChannelListeners()) this.scheduleReconnect()
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer || this.source || this.connecting) return
    const delay = Math.min(
      RECONNECT_MAX_DELAY_MS,
      RECONNECT_BASE_DELAY_MS * 2 ** this.reconnectAttempt
    )
    this.reconnectAttempt = Math.min(this.reconnectAttempt + 1, 6)
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined
      if (this.hasChannelListeners()) this.ensureChannel()
    }, delay)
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
    this.reconnectAttempt = 0
    this.flushOpenWaiters()
  }

  private handleError = (): void => {
    // 票据是一次性的：浏览器自己的重连只会拿用过的票据被拒。这里直接丢弃连接，
    // 由传输层退避后换新票据重建；订阅者都走光了就不再重连
    const stale = this.source
    this.source = null
    this.channelOpen = false
    stale?.close()
    this.flushOpenWaiters()
    if (this.hasChannelListeners()) this.scheduleReconnect()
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
