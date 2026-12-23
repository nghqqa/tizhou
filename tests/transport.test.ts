import { afterEach, describe, expect, it, vi } from 'vitest'
import type { WorkbenchAPI } from '../src/shared/contracts'
import { getDefaultCapabilities } from '../src/shared/platform'
import { ElectronTransport } from '../src/renderer/src/transport/electron-transport'
import {
  CLIENT_ID_HEADER,
  CLIENT_ID_QUERY,
  EVENTS_PATH,
  HttpTransport,
  TransportError,
  createHttpTransport,
  setAssetUrlOverride,
  type EventSourceFactory,
  type EventSourceLike,
  type HttpTransportOptions
} from '../src/renderer/src/transport/http-transport'
import {
  AUTH_PATH,
  EVENTS_TICKET_PATH,
  OFFLINE_PACKS_PATH,
  RPC_PATH,
  SSE_TICKET_QUERY,
  type AuthIdentity
} from '../src/shared/server-protocol'
import { getTransport, hasElectronBridge, setTransport } from '../src/renderer/src/transport'

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const fakeApi = (overrides: Partial<WorkbenchAPI> = {}): WorkbenchAPI =>
  ({ platform: 'win32', invoke: vi.fn(), ...overrides }) as WorkbenchAPI

describe('ElectronTransport', () => {
  it('invoke 透传请求与结果，桥接的拒绝原样穿透', async () => {
    const invoke = vi.fn().mockResolvedValue('pong')
    vi.stubGlobal('window', { workbench: fakeApi({ invoke }) })
    const transport = new ElectronTransport()
    await expect(transport.invoke({ method: 'bootstrap' })).resolves.toBe('pong')
    expect(invoke).toHaveBeenCalledWith({ method: 'bootstrap' })
    expect(invoke).toHaveBeenCalledTimes(1)

    const failing = new ElectronTransport(() =>
      fakeApi({ invoke: vi.fn().mockRejectedValue(new Error('主进程不可用')) })
    )
    await expect(failing.invoke({ method: 'bootstrap' })).rejects.toThrow('主进程不可用')
  })

  it('platform 在每次调用时读取桥接，构造后替换 window.workbench 立即生效', () => {
    const bridge: { workbench: WorkbenchAPI } = { workbench: fakeApi({ platform: 'win32' }) }
    vi.stubGlobal('window', bridge)
    const transport = new ElectronTransport()
    expect(transport.platform).toBe('win32')
    bridge.workbench = fakeApi({ platform: 'darwin' })
    expect(transport.platform).toBe('darwin')
  })

  it('六个订阅通道转发事件给监听器，取消函数透传桥接返回的函数', () => {
    const cases: Array<{
      key:
        | 'onSettingsUpdated'
        | 'onAiStream'
        | 'onAgentEvent'
        | 'onFullscreenChanged'
        | 'onUpdateStatus'
        | 'onPublicBankStatus'
      payload: unknown
    }> = [
      { key: 'onSettingsUpdated', payload: { theme: 'dark' } },
      { key: 'onAiStream', payload: { requestId: 'r1', type: 'chunk', delta: '你' } },
      { key: 'onAgentEvent', payload: { requestId: 'r1', type: 'status', text: '检索题库' } },
      { key: 'onFullscreenChanged', payload: true },
      {
        key: 'onUpdateStatus',
        payload: {
          checking: true,
          available: false,
          downloading: false,
          downloaded: false,
          currentVersion: '1.0.0'
        }
      },
      {
        key: 'onPublicBankStatus',
        payload: {
          phase: 'downloading',
          running: true,
          installed: false,
          updateAvailable: true,
          progress: 25
        }
      }
    ]
    for (const item of cases) {
      let captured: ((payload: unknown) => void) | undefined
      const off = vi.fn()
      const api = {
        ...fakeApi(),
        [item.key]: (listener: (payload: unknown) => void) => {
          captured = listener
          return off
        }
      }
      vi.stubGlobal('window', { workbench: api })
      const transport = new ElectronTransport()
      const methods = transport as unknown as Record<
        typeof item.key,
        (listener: unknown) => () => void
      >
      const listener = vi.fn()
      const unsubscribe = methods[item.key](listener)
      captured?.(item.payload)
      expect(listener).toHaveBeenCalledTimes(1)
      expect(listener).toHaveBeenCalledWith(item.payload)
      unsubscribe()
      expect(off).toHaveBeenCalledTimes(1)
      vi.unstubAllGlobals()
    }
  })

  it('桥接缺少订阅通道时返回无害的空取消函数', () => {
    vi.stubGlobal('window', { workbench: fakeApi() })
    const transport = new ElectronTransport()
    const unsubscribe = transport.onAiStream(() => {})
    expect(typeof unsubscribe).toBe('function')
    expect(() => unsubscribe()).not.toThrow()
  })

  it('capabilities 等于桌面端默认值', () => {
    const transport = new ElectronTransport(() => fakeApi({ platform: 'linux' }))
    expect(transport.platform).toBe('linux')
    expect(transport.capabilities).toEqual(getDefaultCapabilities('desktop'))
  })

  it('resolveAssetUrl 直接抛错（桌面端图片走 vault.asset）', () => {
    const transport = new ElectronTransport(() => fakeApi())
    expect(() => (transport as any).resolveAssetUrl('a.md', 'images/x.png')).toThrow(
      '桌面端图片经 vault.asset 读取，不支持 HTTP 图片地址'
    )
  })
})

interface MinimalResponse {
  status: number
  json(): Promise<unknown>
}

const makeFetch = (body: unknown, status = 200) =>
  vi.fn().mockResolvedValue({ status, json: async () => body } satisfies MinimalResponse)

const GUEST_IDENTITY = {
  userId: 'guest-1',
  kind: 'guest',
  createdAt: '2026-12-14T00:00:00.000Z'
} as const
const USER_IDENTITY = {
  userId: 'user-1',
  kind: 'user',
  email: 'alice@example.com',
  createdAt: '2026-12-14T00:00:00.000Z'
} as const

const guestSession = (token = 'guest-token'): Record<string, unknown> => ({
  ok: true,
  token,
  expiresAt: '2027-01-01T00:00:00.000Z',
  identity: GUEST_IDENTITY,
  merged: false
})

/** 按请求地址分发响应的 fetch 替身：换票据、建访客、RPC 各回各的 */
function makeRoutingFetch(
  overrides: {
    rpc?: (init: RequestInit) => MinimalResponse
    ticket?: () => MinimalResponse
    guest?: () => MinimalResponse
  } = {}
): ReturnType<typeof vi.fn> {
  let tickets = 0
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const respond = (body: unknown, status = 200): MinimalResponse => ({
      status,
      json: async () => body
    })
    if (url.endsWith(EVENTS_TICKET_PATH)) {
      tickets += 1
      return (
        overrides.ticket?.() ??
        respond({ ok: true, ticket: `ticket-${tickets}`, expiresAt: Date.now() + 30_000 })
      )
    }
    if (url.endsWith(AUTH_PATH.guest)) return overrides.guest?.() ?? respond(guestSession())
    if (url.endsWith(RPC_PATH))
      return overrides.rpc?.(init ?? {}) ?? respond({ ok: true, result: { stream: true } })
    return respond({ ok: true })
  })
}

type FetchMock = ReturnType<typeof vi.fn>

/** 默认带着一个已有令牌：这些用例只关心 RPC 本身 */
function makeHttpTransport(
  fetchMock: FetchMock,
  extra: Partial<HttpTransportOptions> = {}
): HttpTransport {
  return createHttpTransport({
    apiBaseUrl: 'http://server.test',
    clientId: 'client-1',
    getToken: () => 'token-1',
    getIdentity: () => null,
    fetchImpl: fetchMock as unknown as typeof fetch,
    ...extra
  })
}

const lastFetchCall = (fetchMock: FetchMock): { url: string; init: RequestInit } => {
  const call = fetchMock.mock.calls.at(-1)!
  return { url: call[0] as string, init: call[1] as RequestInit }
}

const rpcCalls = (fetchMock: FetchMock): Array<{ url: string; init: RequestInit }> =>
  fetchMock.mock.calls
    .filter((call) => String(call[0]).endsWith(RPC_PATH))
    .map((call) => ({ url: call[0] as string, init: call[1] as RequestInit }))

/** 把挂起的微任务跑完：建连是异步的（取令牌 → 换票据 → 建 EventSource） */
async function settle(condition: () => boolean = () => true): Promise<void> {
  for (let round = 0; round < 50 && !condition(); round += 1) await Promise.resolve()
  await Promise.resolve()
}

describe('HttpTransport.invoke', () => {
  it('以 POST JSON 发往 base/api/rpc，带 content-type、client-id 与 Bearer 令牌，params 缺省不写入 body', async () => {
    const result = { dashboard: true }
    const fetchMock = makeFetch({ ok: true, result })
    const transport = makeHttpTransport(fetchMock)
    await expect(transport.invoke({ method: 'bootstrap' })).resolves.toBe(result)
    const { url, init } = lastFetchCall(fetchMock)
    expect(url).toBe('http://server.test/api/rpc')
    expect(init.method).toBe('POST')
    expect(init.credentials).toBe('include')
    expect(init.headers).toMatchObject({
      'Content-Type': 'application/json',
      [CLIENT_ID_HEADER]: 'client-1',
      Authorization: 'Bearer token-1'
    })
    expect(JSON.parse(init.body as string)).toEqual({ method: 'bootstrap' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('未注入 fetchImpl 时以全局对象为 this 调用原生 fetch（以实例为 this 调用会被浏览器拒绝：Illegal invocation）', async () => {
    // 普通函数替身记录调用时的 this：走传输层的默认取值路径，而不是测试注入的 fetchImpl
    const receivers: unknown[] = []
    const globalFetch = vi.fn(function (this: unknown) {
      receivers.push(this)
      return Promise.resolve(
        new Response(JSON.stringify({ ok: true, result: { dashboard: true } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        })
      )
    })
    vi.stubGlobal('fetch', globalFetch)
    const transport = new HttpTransport({
      apiBaseUrl: 'http://server.test',
      clientId: 'client-1',
      getToken: () => 'token-1',
      getIdentity: () => null
    })
    await expect(transport.invoke({ method: 'bootstrap' })).resolves.toEqual({ dashboard: true })
    expect(receivers).toHaveLength(1)
    // 严格模式下以普通函数形式调用时 this 为 undefined，浏览器会把它视作全局对象；绝不能是传输层实例
    expect(receivers[0] === undefined || receivers[0] === globalThis).toBe(true)
  })

  it('没有令牌时先申请访客会话，再用新令牌发请求；申请访客的请求本身不带 Authorization', async () => {
    const fetchMock = makeRoutingFetch()
    const transport = makeHttpTransport(fetchMock, { getToken: () => null })
    const changed = vi.fn()
    transport.account!.onSessionChanged(changed)
    await expect(transport.invoke({ method: 'bootstrap' })).resolves.toEqual({ stream: true })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    const guestCall = fetchMock.mock.calls[0]!
    expect(String(guestCall[0])).toBe('http://server.test/api/auth/guest')
    expect((guestCall[1] as RequestInit).headers).not.toHaveProperty('Authorization')
    expect(JSON.parse(String((guestCall[1] as RequestInit).body))).toEqual({})
    expect(lastFetchCall(fetchMock).init.headers).toMatchObject({
      Authorization: 'Bearer guest-token'
    })
    expect(changed).toHaveBeenCalledWith({
      identity: GUEST_IDENTITY,
      reason: 'guest-created',
      previousIdentity: null
    })
    // 之后的请求复用这个会话
    await transport.invoke({ method: 'dashboard.get' })
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('并发的首批请求只申请一个访客会话', async () => {
    const fetchMock = makeRoutingFetch()
    const transport = makeHttpTransport(fetchMock, { getToken: () => null })
    await Promise.all([
      transport.invoke({ method: 'bootstrap' }),
      transport.invoke({ method: 'dashboard.get' }),
      transport.invoke({ method: 'settings.get' })
    ])
    expect(
      fetchMock.mock.calls.filter((call) => String(call[0]).endsWith(AUTH_PATH.guest))
    ).toHaveLength(1)
    expect(rpcCalls(fetchMock)).toHaveLength(3)
    expect(
      new Set(
        rpcCalls(fetchMock).map(
          (call) => (call.init.headers as Record<string, string>).Authorization
        )
      )
    ).toEqual(new Set(['Bearer guest-token']))
  })

  it('令牌失效（401）时换一个新的访客会话并重试一次，原请求只重发一次', async () => {
    let rpcCount = 0
    const fetchMock = makeRoutingFetch({
      rpc: (init) => {
        rpcCount += 1
        const authorized = new Headers(init.headers).get('Authorization') === 'Bearer fresh-token'
        return authorized || rpcCount > 1
          ? { status: 200, json: async () => ({ ok: true, result: { recovered: true } }) }
          : {
              status: 401,
              json: async () => ({ ok: false, error: '未登录或登录已过期', code: 'unauthorized' })
            }
      },
      guest: () => ({ status: 200, json: async () => guestSession('fresh-token') })
    })
    const transport = makeHttpTransport(fetchMock, { getToken: () => 'stale-token' })
    await expect(transport.invoke({ method: 'bootstrap' })).resolves.toEqual({ recovered: true })
    expect(rpcCount).toBe(2)
    expect(rpcCalls(fetchMock)[0]!.init.headers).toMatchObject({
      Authorization: 'Bearer stale-token'
    })
    expect(rpcCalls(fetchMock)[1]!.init.headers).toMatchObject({
      Authorization: 'Bearer fresh-token'
    })
    // 重试仍然失败就把错误交给调用方，不会无限换会话
    const stillDenied = makeRoutingFetch({
      rpc: () => ({
        status: 401,
        json: async () => ({ ok: false, error: '未登录或登录已过期', code: 'unauthorized' })
      })
    })
    const hopeless = makeHttpTransport(stillDenied, { getToken: () => 'stale-token' })
    await expect(hopeless.invoke({ method: 'bootstrap' })).rejects.toThrow('未登录或登录已过期')
    expect(
      stillDenied.mock.calls.filter((call) => String(call[0]).endsWith(AUTH_PATH.guest))
    ).toHaveLength(1)
  })

  it('登录用户的令牌失效时切回访客并提醒「登录已失效」；访客失效只是静默换新', async () => {
    const denied = {
      rpc: () => ({
        status: 401,
        json: async () => ({ ok: false, error: '未登录或登录已过期', code: 'unauthorized' })
      })
    }
    const userFetch = makeRoutingFetch(denied)
    const signedIn = makeHttpTransport(userFetch, {
      getToken: () => 'user-token',
      getIdentity: () => USER_IDENTITY
    })
    const events: Array<string> = []
    signedIn.account!.onSessionChanged((event) => events.push(event.reason))
    await expect(signedIn.invoke({ method: 'bootstrap' })).rejects.toThrow('未登录或登录已过期')
    expect(events).toEqual(['guest-created', 'expired'])

    const guestFetch = makeRoutingFetch(denied)
    const anonymous = makeHttpTransport(guestFetch, {
      getToken: () => 'guest-token',
      getIdentity: () => GUEST_IDENTITY
    })
    const guestEvents: Array<string> = []
    anonymous.account!.onSessionChanged((event) => guestEvents.push(event.reason))
    await expect(anonymous.invoke({ method: 'bootstrap' })).rejects.toThrow()
    expect(guestEvents).toEqual(['guest-created'])
  })

  it('新令牌会被记住（持久化），下次直接使用', async () => {
    const fetchMock = makeRoutingFetch()
    const saved: Array<string | null | undefined> = []
    const transport = makeHttpTransport(fetchMock, {
      getToken: () => null,
      setToken: (token) => saved.push(token)
    })
    await transport.invoke({ method: 'bootstrap' })
    expect(saved).toEqual(['guest-token'])
  })

  it('同步与异步令牌都附加 Authorization Bearer', async () => {
    const fetchMock = makeFetch({ ok: true, result: 1 })
    await makeHttpTransport(fetchMock, { getToken: () => 'tok-sync' }).invoke({
      method: 'bootstrap'
    })
    expect(lastFetchCall(fetchMock).init.headers).toMatchObject({
      Authorization: 'Bearer tok-sync'
    })

    await makeHttpTransport(fetchMock, { getToken: async () => 'tok-async' }).invoke({
      method: 'bootstrap'
    })
    expect(lastFetchCall(fetchMock).init.headers).toMatchObject({
      Authorization: 'Bearer tok-async'
    })
  })

  it('ok:false 信封以 error 文本拒绝；error 非字符串时回退通用 HTTP 错误', async () => {
    const failed = makeFetch({ ok: false, error: '题库未连接' })
    await expect(makeHttpTransport(failed).invoke({ method: 'bootstrap' })).rejects.toThrow(
      '题库未连接'
    )

    const malformed = makeFetch({ ok: false, error: 42 })
    await expect(makeHttpTransport(malformed).invoke({ method: 'bootstrap' })).rejects.toThrow(
      '请求失败（HTTP 200）'
    )
  })

  it('非 JSON 502 与无信封 403 都按状态码给出通用错误', async () => {
    const html = vi.fn().mockResolvedValue({
      status: 502,
      json: async () => {
        throw new SyntaxError('Unexpected token < in JSON at position 0')
      }
    } satisfies MinimalResponse)
    await expect(makeHttpTransport(html).invoke({ method: 'bootstrap' })).rejects.toThrow(
      '请求失败（HTTP 502）'
    )

    const forbidden = makeFetch({ message: 'forbidden' }, 403)
    await expect(makeHttpTransport(forbidden).invoke({ method: 'bootstrap' })).rejects.toThrow(
      '请求失败（HTTP 403）'
    )
  })

  it('fetch 自身失败时拒绝并提示无法连接服务器', async () => {
    const fetchMock = vi.fn().mockRejectedValue(new TypeError('fetch failed'))
    await expect(makeHttpTransport(fetchMock).invoke({ method: 'bootstrap' })).rejects.toThrow(
      '无法连接服务器，请检查网络或服务地址'
    )
  })

  it('错误带上学区分种的 kind：离线补传据此决定重试还是放弃', async () => {
    const offline = makeHttpTransport(vi.fn().mockRejectedValue(new TypeError('fetch failed')))
    await offline.invoke({ method: 'dashboard.get' }).catch((error: unknown) => {
      expect(error).toBeInstanceOf(TransportError)
      expect((error as TransportError).kind).toBe('network')
    })
    const rejected = makeHttpTransport(makeFetch({ ok: false, error: '题目不存在' }))
    await rejected.invoke({ method: 'attempt.submit' } as any).catch((error: unknown) => {
      expect((error as TransportError).kind).toBe('business')
    })
    const expired = makeHttpTransport(
      makeFetch({ ok: false, error: '未登录或登录已过期', code: 'unauthorized' }, 401)
    )
    await expired.invoke({ method: 'bootstrap' }).catch((error: unknown) => {
      expect((error as TransportError).kind).toBe('unauthorized')
    })
  })

  it('去掉 base URL 尾部斜杠；空 base 时使用相对路径 /api/rpc', async () => {
    const trailing = makeFetch({ ok: true, result: 1 })
    await makeHttpTransport(trailing, { apiBaseUrl: 'http://server.test///' }).invoke({
      method: 'bootstrap'
    })
    expect(lastFetchCall(trailing).url).toBe('http://server.test/api/rpc')

    const sameOrigin = makeFetch({ ok: true, result: 1 })
    await makeHttpTransport(sameOrigin, { apiBaseUrl: '  ' }).invoke({ method: 'bootstrap' })
    expect(lastFetchCall(sameOrigin).url).toBe('/api/rpc')
  })

  it('resolveAssetUrl 对 sourceFilePath 与 assetPath 分别做 URL 编码；离线时可被本地缓存顶替', () => {
    const transport = makeHttpTransport(makeFetch({ ok: true, result: 1 }))
    const remote =
      'http://server.test/api/assets?sourceFilePath=src%20folder%2Fa.md&assetPath=images%2F%E5%9B%BE.png'
    expect(transport.resolveAssetUrl('src folder/a.md', 'images/图.png')).toBe(remote)
    setAssetUrlOverride((url) => (url === remote ? 'blob:offline-copy' : undefined))
    expect(transport.resolveAssetUrl('src folder/a.md', 'images/图.png')).toBe('blob:offline-copy')
    // 没有缓存的图片仍回服务端地址
    expect(transport.resolveAssetUrl('other.md', 'images/图.png')).toContain('/api/assets?')
    setAssetUrlOverride(undefined)
  })

  it('平台为 web，能力等于网页端默认值，并提供账号与离线题包客户端', () => {
    const transport = makeHttpTransport(makeFetch({ ok: true, result: 1 }))
    expect(transport.platform).toBe('web')
    expect(transport.capabilities).toEqual(getDefaultCapabilities('web'))
    expect(typeof transport.account?.login).toBe('function')
    expect(typeof transport.offlinePacks?.fetchPack).toBe('function')
    // 桌面端没有账号体系
    vi.stubGlobal('window', { workbench: fakeApi() })
    expect((new ElectronTransport() as any).account).toBeUndefined()
    vi.unstubAllGlobals()
  })
})

describe('HttpTransport.account（账号与云同步）', () => {
  function sessionResponse(identity: Record<string, unknown>, token: string, merged = false) {
    return {
      status: 200,
      json: async () => ({
        ok: true,
        token,
        expiresAt: '2027-01-01T00:00:00.000Z',
        identity,
        merged
      })
    }
  }

  it('登录：带上当前的访客令牌（服务端据此并入访客数据），之后换用账号令牌并重建 SSE 连接', async () => {
    const fetchMock = makeRoutingFetch()
    const saved: Array<string | null | undefined> = []
    const remembered: unknown[] = []
    const transport = makeHttpTransport(fetchMock, {
      getToken: () => 'guest-token',
      getIdentity: () => GUEST_IDENTITY,
      setToken: (token) => saved.push(token),
      setIdentity: (identity) => remembered.push(identity)
    })
    const events: Array<{ reason: string; identity: unknown }> = []
    transport.account!.onSessionChanged((event) => events.push(event))

    // 先有一条绑定在访客会话上的 SSE 连接
    const off = transport.onAiStream(() => {})
    await settle()
    const login = vi.fn(async () => sessionResponse(USER_IDENTITY, 'user-token', true))
    fetchMock.mockImplementation(async (input: RequestInfo | URL) =>
      String(input).endsWith(AUTH_PATH.login) ? login() : (makeRoutingFetch() as any)(input)
    )
    const result = await transport.account!.login('alice@example.com', 'correct-horse-battery')
    expect(result).toMatchObject({ token: 'user-token', merged: true })
    const loginCall = fetchMock.mock.calls.find((call) =>
      String(call[0]).endsWith(AUTH_PATH.login)
    )!
    expect(loginCall[1]!.headers).toMatchObject({ Authorization: 'Bearer guest-token' })
    expect(JSON.parse(String(loginCall[1]!.body))).toEqual({
      email: 'alice@example.com',
      password: 'correct-horse-battery'
    })
    expect(saved).toEqual(['user-token'])
    expect(remembered).toEqual([USER_IDENTITY])
    expect(events.map((event) => event.reason)).toEqual(['sign-in'])
    // 后续请求带账号令牌
    await transport.invoke({ method: 'dashboard.get' })
    expect(lastFetchCall(fetchMock).init.headers).toMatchObject({
      Authorization: 'Bearer user-token'
    })
    off()
  })

  it('注册的响应先于「换新访客」到达时以账号会话为准：晚到的访客会话不会覆盖刚拿到的账号令牌', async () => {
    // 场景：某个在途请求带着旧访客令牌，而服务端恰在注册完成的那一刻作废了它。这个请求收到 401
    // 后去申请新访客，期间注册的响应先到。此时用户已经是账号身份，不能再被换成一个新访客
    const saved: Array<string | null | undefined> = []
    const events: Array<{ reason: string; identity: unknown }> = []
    const fetchMock = vi.fn()
    const transport = makeHttpTransport(fetchMock, {
      getToken: () => 'guest-token',
      getIdentity: () => GUEST_IDENTITY,
      setToken: (token) => saved.push(token)
    })
    transport.account!.onSessionChanged((event) => events.push(event))

    let releaseGuest!: () => void
    const guestGate = new Promise<void>((resolve) => {
      releaseGuest = resolve
    })
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const respond = (body: unknown): MinimalResponse => ({ status: 200, json: async () => body })
      if (url.endsWith(AUTH_PATH.guest)) {
        await guestGate
        return respond(guestSession('late-guest-token'))
      }
      if (url.endsWith(AUTH_PATH.register))
        return respond({
          ok: true,
          token: 'user-token',
          expiresAt: '2027-01-01T00:00:00.000Z',
          identity: USER_IDENTITY,
          merged: true
        })
      // 旧访客令牌已被作废；账号令牌可用
      return new Headers(init?.headers).get('Authorization') === 'Bearer user-token'
        ? respond({ ok: true, result: { recovered: true } })
        : {
            status: 401,
            json: async () => ({ ok: false, error: '未登录或登录已过期', code: 'unauthorized' })
          }
    })

    const inFlight = transport.invoke<{ recovered: boolean }>({ method: 'dashboard.get' })
    await settle(() =>
      fetchMock.mock.calls.some((call) => String(call[0]).endsWith(AUTH_PATH.guest))
    )
    await transport.account!.register('alice@example.com', 'correct-horse-battery')
    releaseGuest()

    // 那个在途请求重试时用的已经是账号令牌
    await expect(inFlight).resolves.toEqual({ recovered: true })
    const retried = rpcCalls(fetchMock).at(-1)!
    expect((retried.init.headers as Record<string, string>).Authorization).toBe('Bearer user-token')
    // 晚到的访客会话被丢弃：既不保存，也不通知界面（丢掉旧令牌时那次清空不算）
    expect(saved).not.toContain('late-guest-token')
    expect(saved.at(-1)).toBe('user-token')
    expect(events.map((event) => event.reason)).toEqual(['sign-in'])
    await transport.invoke({ method: 'settings.get' })
    expect(lastFetchCall(fetchMock).init.headers).toMatchObject({
      Authorization: 'Bearer user-token'
    })
  })

  it('多标签页下另一标签页已登录时：旧标签页收到 401 会采纳共享存储中的账号令牌，绝不删令牌或重建孤立访客', async () => {
    let sharedToken: string | null = 'guest-token'
    let sharedIdentity: AuthIdentity | null = GUEST_IDENTITY
    let guestCreatedCount = 0

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const respond = (body: unknown): MinimalResponse => ({ status: 200, json: async () => body })
      if (url.endsWith(AUTH_PATH.guest)) {
        guestCreatedCount += 1
        return respond(guestSession(`new-guest-${guestCreatedCount}`))
      }
      if (url.endsWith(AUTH_PATH.login)) {
        return respond({
          ok: true,
          token: 'user-token',
          expiresAt: '2027-01-01T00:00:00.000Z',
          identity: USER_IDENTITY,
          merged: true
        })
      }
      const authHeader = new Headers(init?.headers).get('Authorization')
      if (authHeader === 'Bearer user-token') {
        return respond({ ok: true, result: { ok: true } })
      }
      return {
        status: 401,
        json: async () => ({ ok: false, error: '未登录或登录已过期', code: 'unauthorized' })
      }
    })

    const sharedStorageOpts = {
      getToken: () => sharedToken,
      setToken: (token: string | null | undefined) => {
        sharedToken = token ?? null
      },
      getIdentity: () => sharedIdentity,
      setIdentity: (identity: AuthIdentity | null) => {
        sharedIdentity = identity
      }
    }

    const tabA = makeHttpTransport(fetchMock, sharedStorageOpts)
    await tabA.account!.login('alice@example.com', 'correct-horse-battery')
    expect(sharedToken).toBe('user-token')

    // 模拟 Tab B 在 Tab A 登录前就已缓存旧 guest-token，发请求拿 401 后走 renewSession
    let firstRead = true
    const tabB = makeHttpTransport(fetchMock, {
      ...sharedStorageOpts,
      getToken: () => {
        if (firstRead) {
          firstRead = false
          return 'guest-token'
        }
        return sharedToken
      }
    })
    const events: Array<{ reason: string; identity: AuthIdentity | null }> = []
    tabB.account!.onSessionChanged((event) => events.push(event))

    const result = await tabB.invoke<{ ok: boolean }>({ method: 'dashboard.get' })
    expect(result).toEqual({ ok: true })
    expect(sharedToken).toBe('user-token')
    expect(sharedIdentity).toEqual(USER_IDENTITY)
    expect(guestCreatedCount).toBe(0)
    expect(events.at(-1)).toMatchObject({ reason: 'sign-in', identity: USER_IDENTITY })
  })

  it('长期登录令牌绝不放进地址栏：换票据走 Bearer 头，SSE 地址里只有 clientId 与一次性票据', async () => {
    const fetchMock = makeRoutingFetch()
    const sources: FakeEventSource[] = []
    const transport = createHttpTransport({
      apiBaseUrl: 'http://server.test',
      clientId: 'client-9',
      getToken: () => 'long-lived-secret-token',
      getIdentity: () => USER_IDENTITY,
      fetchImpl: fetchMock as unknown as typeof fetch,
      eventSourceFactory: (url) => {
        const source = new FakeEventSource(url)
        sources.push(source)
        return source
      }
    })
    const off = transport.onAiStream(() => {})
    await settle(() => sources.length > 0)
    const ticketCall = fetchMock.mock.calls.find((call) =>
      String(call[0]).endsWith(EVENTS_TICKET_PATH)
    )!
    expect(String(ticketCall[0])).toBe('http://server.test/api/events/ticket')
    expect(ticketCall[1]!.method).toBe('POST')
    expect((ticketCall[1]!.headers as Record<string, string>)[CLIENT_ID_HEADER]).toBe('client-9')
    expect(ticketCall[1]!.headers).toMatchObject({
      Authorization: 'Bearer long-lived-secret-token'
    })
    expect(sources[0]!.url).toBe('http://server.test/api/events?clientId=client-9&ticket=ticket-1')
    expect(sources[0]!.url).not.toContain('long-lived-secret-token')
    off()
  })

  it('me 返回会话信息；退出登录清除令牌并换一个新的访客身份', async () => {
    const fetchMock = makeRoutingFetch()
    const saved: Array<string | null | undefined> = []
    const transport = makeHttpTransport(fetchMock, {
      getToken: () => 'user-token',
      getIdentity: () => USER_IDENTITY,
      setToken: (token) => saved.push(token)
    })
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith(AUTH_PATH.me))
        return {
          status: 200,
          json: async () => ({
            ok: true,
            identity: USER_IDENTITY,
            expiresAt: '2027-01-01T00:00:00.000Z',
            hasRecoveryCode: false,
            ai: { mode: 'byok', keySource: 'none', dailyLimit: null, usedToday: 0 }
          })
        }
      if (url.endsWith(AUTH_PATH.logout)) return { status: 200, json: async () => ({ ok: true }) }
      return (makeRoutingFetch() as any)(input, init)
    })
    const events: string[] = []
    transport.account!.onSessionChanged((event) => events.push(event.reason))
    await expect(transport.account!.me()).resolves.toMatchObject({
      identity: USER_IDENTITY,
      hasRecoveryCode: false
    })
    await transport.account!.logout()
    // 退出：令牌被清除；紧接着建立的新访客有自己的令牌
    expect(saved).toEqual([null, 'guest-token'])
    expect(events).toEqual(['sign-out', 'guest-created'])
  })

  it('注销账号清空本机会话；恢复码认领后换用返回的会话', async () => {
    const fetchMock = makeRoutingFetch()
    const saved: Array<string | null | undefined> = []
    const transport = makeHttpTransport(fetchMock, {
      getToken: () => 'user-token',
      getIdentity: () => USER_IDENTITY,
      setToken: (token) => saved.push(token)
    })
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith(AUTH_PATH.account)) return { status: 200, json: async () => ({ ok: true }) }
      if (url.endsWith(AUTH_PATH.recoveryClaim))
        return sessionResponse(USER_IDENTITY, 'claimed-token', true)
      if (url.endsWith(AUTH_PATH.recoveryCreate))
        return {
          status: 200,
          json: async () => ({
            ok: true,
            code: 'ABCD-EFGH-JKMN',
            expiresAt: '2027-01-01T00:00:00.000Z'
          })
        }
      return (makeRoutingFetch() as any)(input, init)
    })
    const events: string[] = []
    transport.account!.onSessionChanged((event) => events.push(event.reason))

    const code = await transport.account!.createRecoveryCode()
    expect(code.code).toBe('ABCD-EFGH-JKMN')
    await expect(transport.account!.claimRecoveryCode('abcd efgh jkmn')).resolves.toMatchObject({
      token: 'claimed-token',
      merged: true
    })
    expect(saved.at(-1)).toBe('claimed-token')
    expect(events).toEqual(['sign-in'])

    await transport.account!.deleteAccount('correct-horse-battery')
    const deleteCall = fetchMock.mock.calls.find((call) =>
      String(call[0]).endsWith(AUTH_PATH.account)
    )!
    expect(deleteCall[1]!.method).toBe('DELETE')
    expect(JSON.parse(String(deleteCall[1]!.body))).toEqual({ password: 'correct-horse-battery' })
    expect(saved.slice(-2)).toEqual([null, 'guest-token'])
    expect(events.slice(-2)).toEqual(['account-deleted', 'guest-created'])
  })

  it('账号接口的失败（密码错误、限流）原样把服务端提示交给调用方', async () => {
    const transport = makeHttpTransport(makeFetch({ ok: false, error: '邮箱或密码不正确' }, 401))
    await expect(transport.account!.login('a@b.com', 'wrong-password')).rejects.toThrow(
      '邮箱或密码不正确'
    )
    const limited = makeHttpTransport(
      makeFetch({ ok: false, error: '请求过于频繁，请稍后再试' }, 429)
    )
    await expect(limited.account!.register('a@b.com', 'correct-horse-battery')).rejects.toThrow(
      '请求过于频繁'
    )
  })

  it('离线题包：按科目、模块与数量拼查询参数，需要登录', async () => {
    const fetchMock = makeRoutingFetch()
    const pack = { packId: 'pack-1', questions: [], assets: [] }
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes(OFFLINE_PACKS_PATH))
        return { status: 200, json: async () => ({ ok: true, pack }) }
      return (makeRoutingFetch() as any)(input, init)
    })
    const transport = makeHttpTransport(fetchMock)
    await expect(
      transport.offlinePacks!.fetchPack({ subject: 'xingce', category: '资料分析', count: 20 })
    ).resolves.toBe(pack)
    const call = fetchMock.mock.calls.find((item) => String(item[0]).includes(OFFLINE_PACKS_PATH))!
    const url = new URL(String(call[0]))
    expect(url.pathname).toBe(OFFLINE_PACKS_PATH)
    expect(url.searchParams.get('subject')).toBe('xingce')
    expect(url.searchParams.get('category')).toBe('资料分析')
    expect(url.searchParams.get('count')).toBe('20')
    expect(call[1]!.method).toBe('GET')
    expect(call[1]!.headers).toMatchObject({ Authorization: 'Bearer token-1' })
  })
})

class FakeEventSource implements EventSourceLike {
  readyState = 0
  closed = false
  private readonly listeners = new Map<string, Set<(event: { data?: string }) => void>>()

  constructor(readonly url: string) {}

  addEventListener(type: string, listener: (event: { data?: string }) => void): void {
    let set = this.listeners.get(type)
    if (!set) {
      set = new Set()
      this.listeners.set(type, set)
    }
    set.add(listener)
  }

  removeEventListener(type: string, listener: (event: { data?: string }) => void): void {
    this.listeners.get(type)?.delete(listener)
  }

  close(): void {
    this.closed = true
    this.readyState = 2
  }

  emit(type: string, event: { data?: string } = {}): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event)
  }

  open(): void {
    this.readyState = 1
    this.emit('open')
  }
}

function makeSseSetup(extra: Partial<HttpTransportOptions> = {}): {
  transport: HttpTransport
  sources: FakeEventSource[]
  fetchMock: FetchMock
} {
  const sources: FakeEventSource[] = []
  const factory: EventSourceFactory = (url) => {
    const source = new FakeEventSource(url)
    sources.push(source)
    return source
  }
  const fetchMock = makeRoutingFetch()
  const transport = createHttpTransport({
    apiBaseUrl: 'http://server.test',
    clientId: 'client-9',
    getToken: () => 'token-9',
    getIdentity: () => null,
    fetchImpl: fetchMock as unknown as typeof fetch,
    eventSourceFactory: factory,
    ...extra
  })
  return { transport, sources, fetchMock }
}

/** 等到第 count 条 EventSource 建出来 */
const settleChannel = (sources: FakeEventSource[], count = 1): Promise<void> =>
  settle(() => sources.length >= count)

describe('HttpTransport SSE 通道', () => {
  it('首个流事件订阅者出现前不建立 EventSource 连接，也不换票据', async () => {
    const { transport, sources, fetchMock } = makeSseSetup()
    await transport.invoke({ method: 'bootstrap' })
    const offFullscreen = transport.onFullscreenChanged(() => {})
    const offUpdate = transport.onUpdateStatus(() => {})
    await settle()
    expect(sources).toHaveLength(0)
    expect(fetchMock.mock.calls.some((call) => String(call[0]).endsWith(EVENTS_TICKET_PATH))).toBe(
      false
    )
    const off = transport.onAiStream(() => {})
    await settleChannel(sources)
    expect(sources).toHaveLength(1)
    off()
    offFullscreen()
    offUpdate()
  })

  it('多个订阅者共享一条连接，URL 携带 clientId 与一次性票据；空 base 时为相对路径', async () => {
    const { transport, sources } = makeSseSetup()
    const offAi = transport.onAiStream(() => {})
    const offAgent = transport.onAgentEvent(() => {})
    await settleChannel(sources)
    expect(sources).toHaveLength(1)
    expect(sources[0]!.url).toBe(
      `http://server.test${EVENTS_PATH}?${CLIENT_ID_QUERY}=client-9&${SSE_TICKET_QUERY}=ticket-1`
    )
    offAgent()
    expect(sources[0]!.closed).toBe(false)
    offAi()
    expect(sources[0]!.closed).toBe(true)

    const sameOrigin = makeSseSetup({ apiBaseUrl: '' })
    const offSettings = sameOrigin.transport.onSettingsUpdated(() => {})
    await settleChannel(sameOrigin.sources)
    expect(sameOrigin.sources[0]!.url).toBe(
      `${EVENTS_PATH}?${CLIENT_ID_QUERY}=client-9&${SSE_TICKET_QUERY}=ticket-1`
    )
    offSettings()
    expect(sameOrigin.sources[0]!.closed).toBe(true)
  })

  it('按事件名分发到对应监听器，非 JSON 帧与缺 data 帧被忽略', async () => {
    const { transport, sources } = makeSseSetup()
    const onAi = vi.fn()
    const onAgent = vi.fn()
    const onSettings = vi.fn()
    const offs = [
      transport.onAiStream(onAi),
      transport.onAgentEvent(onAgent),
      transport.onSettingsUpdated(onSettings)
    ]
    await settleChannel(sources)
    const source = sources[0]!
    source.open()
    source.emit('ai-stream', {
      data: JSON.stringify({ requestId: 'r1', type: 'chunk', delta: '你' })
    })
    expect(onAi).toHaveBeenCalledTimes(1)
    expect(onAi.mock.calls[0]![0]).toEqual({ requestId: 'r1', type: 'chunk', delta: '你' })
    expect(onAgent).not.toHaveBeenCalled()
    expect(onSettings).not.toHaveBeenCalled()

    source.emit('agent-event', {
      data: JSON.stringify({ requestId: 'r1', type: 'status', text: 'x' })
    })
    expect(onAgent).toHaveBeenCalledTimes(1)
    expect(onAi).toHaveBeenCalledTimes(1)

    source.emit('settings-updated', { data: JSON.stringify({ theme: 'light' }) })
    expect(onSettings).toHaveBeenCalledTimes(1)

    source.emit('ai-stream', { data: 'not-json{{' })
    source.emit('ai-stream')
    source.emit('ai-stream', { data: '[]' })
    expect(onAi).toHaveBeenCalledTimes(2)
    for (const off of offs) off()
  })

  it('最后一个订阅者取消后关闭连接，之后的订阅者重新建连并换一张新票据', async () => {
    const { transport, sources } = makeSseSetup()
    const off = transport.onAiStream(() => {})
    await settleChannel(sources)
    expect(sources).toHaveLength(1)
    off()
    expect(sources[0]!.closed).toBe(true)
    const offSecond = transport.onAgentEvent(() => {})
    await settleChannel(sources, 2)
    expect(sources).toHaveLength(2)
    // 票据是一次性的：每条连接用自己的票据
    expect(sources[0]!.url).toContain('ticket=ticket-1')
    expect(sources[1]!.url).toContain('ticket=ticket-2')
    offSecond()
    expect(sources[1]!.closed).toBe(true)
  })

  it('两个监听器只取消其一：连接保留，被移除的不再收到事件', async () => {
    const { transport, sources } = makeSseSetup()
    const first = vi.fn()
    const second = vi.fn()
    const offFirst = transport.onAiStream(first)
    transport.onAiStream(second)
    await settleChannel(sources)
    sources[0]!.open()
    offFirst()
    expect(sources[0]!.closed).toBe(false)
    sources[0]!.emit('ai-stream', {
      data: JSON.stringify({ requestId: 'r', type: 'chunk', delta: 'a' })
    })
    expect(first).not.toHaveBeenCalled()
    expect(second).toHaveBeenCalledTimes(1)
  })

  it('onFullscreenChanged、onUpdateStatus 与 onPublicBankStatus 永不触发且不建立连接', async () => {
    const { transport, sources } = makeSseSetup()
    const onFullscreen = vi.fn()
    const onUpdate = vi.fn()
    const onPublicBank = vi.fn()
    const offFullscreen = transport.onFullscreenChanged(onFullscreen)
    const offUpdate = transport.onUpdateStatus(onUpdate)
    const offPublicBank = transport.onPublicBankStatus(onPublicBank)
    await settle()
    expect(sources).toHaveLength(0)
    offFullscreen()
    offUpdate()
    offPublicBank()
    expect(() => {
      offFullscreen()
      offUpdate()
      offPublicBank()
    }).not.toThrow()
    expect(onFullscreen).not.toHaveBeenCalled()
    expect(onUpdate).not.toHaveBeenCalled()
    expect(onPublicBank).not.toHaveBeenCalled()
  })

  it('ai.askStream 等 SSE open 后才发 POST，bootstrap 立即发送', async () => {
    vi.useFakeTimers()
    const { transport, sources, fetchMock } = makeSseSetup()
    const streaming = transport.invoke({
      method: 'ai.askStream',
      params: { messages: [], purpose: 'chat', requestId: 'r1' }
    })
    await settleChannel(sources)
    // 票据换好了、连接也建了，但 RPC 要等 open
    expect(sources).toHaveLength(1)
    expect(rpcCalls(fetchMock)).toHaveLength(0)
    sources[0]!.open()
    await vi.advanceTimersByTimeAsync(0)
    expect(rpcCalls(fetchMock)).toHaveLength(1)
    await expect(streaming).resolves.toEqual({ stream: true })

    await transport.invoke({ method: 'bootstrap' })
    expect(rpcCalls(fetchMock)).toHaveLength(2)
  })

  it('open 永不到来时流式请求在 8 秒后照常发出', async () => {
    vi.useFakeTimers()
    const { transport, sources, fetchMock } = makeSseSetup()
    const streaming = transport.invoke({
      method: 'agent.run',
      params: { requestId: 'r2', messages: [{ role: 'user', content: 'hi' }] }
    })
    await settleChannel(sources)
    expect(rpcCalls(fetchMock)).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(8000)
    expect(rpcCalls(fetchMock)).toHaveLength(1)
    await expect(streaming).resolves.toEqual({ stream: true })
  })

  it('constructed.evaluate 不带 requestId 时视为非流式，立即发送且不建连', async () => {
    vi.useFakeTimers()
    const { transport, sources, fetchMock } = makeSseSetup()
    const evaluate = transport.invoke({
      method: 'constructed.evaluate',
      params: { promptId: 'p1', title: 't', content: 'c' }
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(rpcCalls(fetchMock)).toHaveLength(1)
    await settle()
    expect(sources).toHaveLength(0)
    await expect(evaluate).resolves.toEqual({ stream: true })
  })

  it('连接出错后丢弃旧连接并退避重建：票据一次性，浏览器自己拿旧票据重连只会被拒', async () => {
    vi.useFakeTimers()
    const { transport, sources } = makeSseSetup()
    const off = transport.onAiStream(() => {})
    await settleChannel(sources)
    const dropped = sources[0]!
    dropped.readyState = 0
    dropped.emit('error')
    // 不论浏览器报哪种 readyState，旧连接立即丢弃
    expect(dropped.closed).toBe(true)
    await vi.advanceTimersByTimeAsync(999)
    await settle()
    expect(sources).toHaveLength(1)
    // 1 秒后换新票据重建
    await vi.advanceTimersByTimeAsync(1)
    await settleChannel(sources, 2)
    expect(sources).toHaveLength(2)
    expect(sources[1]!.url).toContain('ticket=ticket-2')
    // 再次出错：退避加长到 2 秒
    sources[1]!.emit('error')
    await vi.advanceTimersByTimeAsync(1999)
    await settle()
    expect(sources).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(1)
    await settleChannel(sources, 3)
    expect(sources).toHaveLength(3)
    // 连上之后退避归零：下一次出错重新从 1 秒起
    sources[2]!.open()
    sources[2]!.emit('error')
    await vi.advanceTimersByTimeAsync(1000)
    await settleChannel(sources, 4)
    expect(sources).toHaveLength(4)
    // 订阅者都走光了就不再重连
    sources[3]!.emit('error')
    off()
    await vi.advanceTimersByTimeAsync(60_000)
    await settle()
    expect(sources).toHaveLength(4)
  })

  it('换票据时发现令牌已失效：换新会话后再换票据建连', async () => {
    vi.useFakeTimers()
    const sources: FakeEventSource[] = []
    let tickets = 0
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      const respond = (body: unknown, status = 200): MinimalResponse => ({
        status,
        json: async () => body
      })
      if (url.endsWith(EVENTS_TICKET_PATH)) {
        tickets += 1
        return tickets === 1
          ? respond({ ok: false, error: '未登录或登录已过期', code: 'unauthorized' }, 401)
          : respond({ ok: true, ticket: `ticket-${tickets}`, expiresAt: Date.now() + 30_000 })
      }
      if (url.endsWith(AUTH_PATH.guest)) return respond(guestSession('renewed-token'))
      return respond({ ok: true, result: 1 })
    })
    const transport = createHttpTransport({
      apiBaseUrl: 'http://server.test',
      clientId: 'client-9',
      getToken: () => 'stale-token',
      getIdentity: () => null,
      fetchImpl: fetchMock as unknown as typeof fetch,
      eventSourceFactory: (url) => {
        const source = new FakeEventSource(url)
        sources.push(source)
        return source
      }
    })
    const off = transport.onAiStream(() => {})
    await settleChannel(sources)
    expect(sources).toHaveLength(1)
    expect(sources[0]!.url).toContain('ticket=ticket-2')
    const callList = fetchMock.mock.calls.filter((call) =>
      String(call[0]).endsWith(EVENTS_TICKET_PATH)
    ) as unknown as Array<[string | URL | Request, RequestInit | undefined]>
    expect(callList[0]![1]!.headers).toMatchObject({ Authorization: 'Bearer stale-token' })
    expect(callList[1]![1]!.headers).toMatchObject({ Authorization: 'Bearer renewed-token' })
    off()
  })

  it('服务端连不上（换票据失败）时：流式请求照常发出并得到网络错误，有订阅者就退避重试', async () => {
    vi.useFakeTimers()
    const sources: FakeEventSource[] = []
    const fetchMock = vi.fn().mockRejectedValue(new TypeError('fetch failed'))
    const transport = createHttpTransport({
      apiBaseUrl: 'http://server.test',
      clientId: 'client-9',
      getToken: () => 'token-9',
      getIdentity: () => null,
      fetchImpl: fetchMock as unknown as typeof fetch,
      eventSourceFactory: (url) => {
        const source = new FakeEventSource(url)
        sources.push(source)
        return source
      }
    })
    const off = transport.onAiStream(() => {})
    await settle()
    expect(sources).toHaveLength(0)
    await expect(
      transport.invoke({ method: 'agent.run', params: { requestId: 'r7', messages: [] } })
    ).rejects.toThrow('无法连接服务器，请检查网络或服务地址')
    // 等待 open 的请求不会被卡满 8 秒：建连一失败就放行
    expect(vi.getTimerCount()).toBeLessThanOrEqual(1)
    await vi.advanceTimersByTimeAsync(1000)
    await settle()
    expect(
      fetchMock.mock.calls.filter((call) => String(call[0]).endsWith(EVENTS_TICKET_PATH))
    ).toHaveLength(2)
    off()
  })

  it('同一监听器重复订阅时逐次抵消，退订一次不影响另一份登记', async () => {
    const { transport, sources } = makeSseSetup()
    const listener = vi.fn()
    const offFirst = transport.onAiStream(listener)
    const offSecond = transport.onAiStream(listener)
    await settleChannel(sources)
    expect(sources).toHaveLength(1)
    offFirst()
    expect(sources[0]!.closed).toBe(false)
    sources[0]!.emit('ai-stream', {
      data: JSON.stringify({ requestId: 'r', type: 'chunk', delta: 'a' })
    })
    expect(listener).toHaveBeenCalledTimes(1)
    offSecond()
    expect(sources[0]!.closed).toBe(true)
    // 重复退订无害
    expect(() => offSecond()).not.toThrow()
  })

  it('没有订阅者的流式请求结束后关闭为它建立的连接，成功与失败都收口', async () => {
    vi.useFakeTimers()
    const succeeded = makeSseSetup()
    const streaming = succeeded.transport.invoke({
      method: 'agent.run',
      params: { requestId: 'r3', messages: [{ role: 'user', content: 'hi' }] }
    })
    await settleChannel(succeeded.sources)
    expect(succeeded.sources).toHaveLength(1)
    succeeded.sources[0]!.open()
    await expect(streaming).resolves.toEqual({ stream: true })
    expect(succeeded.sources[0]!.closed).toBe(true)

    const failed = makeSseSetup({
      fetchImpl: makeRoutingFetch({
        rpc: () => {
          throw new TypeError('offline')
        }
      }) as unknown as typeof fetch
    })
    const rejected = failed.transport.invoke({
      method: 'ai.askStream',
      params: { messages: [], purpose: 'chat', requestId: 'r4' }
    })
    await settleChannel(failed.sources)
    failed.sources[0]!.open()
    await expect(rejected).rejects.toThrow('无法连接服务器，请检查网络或服务地址')
    expect(failed.sources[0]!.closed).toBe(true)
  })

  it('连接被浏览器放弃时，等待 open 的流式请求立即发出而不等满超时', async () => {
    vi.useFakeTimers()
    const { transport, sources, fetchMock } = makeSseSetup()
    const streaming = transport.invoke({
      method: 'agent.run',
      params: { requestId: 'r5', messages: [{ role: 'user', content: 'hi' }] }
    })
    await settleChannel(sources)
    expect(rpcCalls(fetchMock)).toHaveLength(0)
    sources[0]!.readyState = 2
    sources[0]!.emit('error')
    await vi.advanceTimersByTimeAsync(0)
    expect(rpcCalls(fetchMock)).toHaveLength(1)
    await expect(streaming).resolves.toEqual({ stream: true })
  })

  it('已被替换的旧连接迟到的事件与错误被忽略，不改写新连接的状态', async () => {
    const { transport, sources } = makeSseSetup()
    const listener = vi.fn()
    const off = transport.onAiStream(listener)
    await settleChannel(sources)
    const stale = sources[0]!
    stale.readyState = 2
    stale.emit('error')
    const offSecond = transport.onAiStream(listener)
    await settleChannel(sources, 2)
    const current = sources[1]!
    current.open()

    stale.emit('ai-stream', { data: JSON.stringify({ requestId: 'r', type: 'chunk' }) })
    stale.emit('error')
    expect(listener).not.toHaveBeenCalled()
    expect(current.closed).toBe(false)

    // 新连接仍视为已就绪：流式请求不必再等 open
    const streaming = transport.invoke({
      method: 'ai.askStream',
      params: { messages: [], purpose: 'chat', requestId: 'r6' }
    })
    await settle()
    await expect(streaming).resolves.toEqual({ stream: true })
    off()
    offSecond()
  })
})

describe('transport 入口', () => {
  afterEach(() => {
    setTransport(undefined)
  })

  it('有桌面桥接时 getTransport 返回 ElectronTransport 单例', () => {
    vi.stubGlobal('window', { workbench: fakeApi() })
    expect(hasElectronBridge()).toBe(true)
    const first = getTransport()
    expect(first).toBeInstanceOf(ElectronTransport)
    expect(getTransport()).toBe(first)
  })

  it('无桥接时返回 HttpTransport，setTransport 可替换与清除单例', () => {
    expect(hasElectronBridge()).toBe(false)
    const first = getTransport()
    expect(first).toBeInstanceOf(HttpTransport)
    expect(first.platform).toBe('web')
    const custom = createHttpTransport({ apiBaseUrl: 'http://custom.test' })
    setTransport(custom)
    expect(getTransport()).toBe(custom)
    setTransport(undefined)
    expect(getTransport()).not.toBe(custom)
  })
})
