import { afterEach, describe, expect, it, vi } from 'vitest'
import type { WorkbenchAPI } from '../src/shared/contracts'
import { getDefaultCapabilities } from '../src/shared/platform'
import { ElectronTransport } from '../src/renderer/src/transport/electron-transport'
import {
  CLIENT_ID_HEADER,
  CLIENT_ID_QUERY,
  EVENTS_PATH,
  HttpTransport,
  createHttpTransport,
  type EventSourceFactory,
  type EventSourceLike,
  type HttpTransportOptions
} from '../src/renderer/src/transport/http-transport'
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

  it('五个订阅通道转发事件给监听器，取消函数透传桥接返回的函数', () => {
    const cases: Array<{
      key:
        | 'onSettingsUpdated'
        | 'onAiStream'
        | 'onAgentEvent'
        | 'onFullscreenChanged'
        | 'onUpdateStatus'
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
    expect(() => transport.resolveAssetUrl('a.md', 'images/x.png')).toThrow(
      '桌面端图片经 vault.asset 读取，不支持 HTTP 图片地址'
    )
  })
})

interface MinimalResponse {
  status: number
  json(): Promise<unknown>
}

const envelope = (result: unknown, status = 200): MinimalResponse => ({
  status,
  json: async () => ({ ok: true, result })
})

const makeFetch = (body: unknown, status = 200) =>
  vi.fn().mockResolvedValue({ status, json: async () => body } satisfies MinimalResponse)

function makeHttpTransport(
  fetchMock: ReturnType<typeof vi.fn>,
  extra: Partial<HttpTransportOptions> = {}
): HttpTransport {
  return createHttpTransport({
    apiBaseUrl: 'http://server.test',
    clientId: 'client-1',
    fetchImpl: fetchMock as unknown as typeof fetch,
    ...extra
  })
}

const lastFetchCall = (fetchMock: ReturnType<typeof vi.fn>): { url: string; init: RequestInit } => {
  const call = fetchMock.mock.calls.at(-1)!
  return { url: call[0] as string, init: call[1] as RequestInit }
}

describe('HttpTransport.invoke', () => {
  it('以 POST JSON 发往 base/api/rpc，带 content-type 与 client-id 头，params 缺省不写入 body', async () => {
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
      [CLIENT_ID_HEADER]: 'client-1'
    })
    expect(JSON.parse(init.body as string)).toEqual({ method: 'bootstrap' })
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
    const transport = new HttpTransport({ apiBaseUrl: 'http://server.test', clientId: 'client-1' })
    await expect(transport.invoke({ method: 'bootstrap' })).resolves.toEqual({ dashboard: true })
    expect(receivers).toHaveLength(1)
    // 严格模式下以普通函数形式调用时 this 为 undefined，浏览器会把它视作全局对象；绝不能是传输层实例
    expect(receivers[0] === undefined || receivers[0] === globalThis).toBe(true)
  })

  it('同步与异步令牌都附加 Authorization Bearer，无令牌时不附加', async () => {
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

    await makeHttpTransport(fetchMock, { getToken: () => null }).invoke({ method: 'bootstrap' })
    expect(
      (lastFetchCall(fetchMock).init.headers as Record<string, string>).Authorization
    ).toBeUndefined()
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

  it('resolveAssetUrl 对 sourceFilePath 与 assetPath 分别做 URL 编码', () => {
    const transport = makeHttpTransport(makeFetch({ ok: true, result: 1 }))
    expect(transport.resolveAssetUrl('src folder/a.md', 'images/图.png')).toBe(
      'http://server.test/api/assets?sourceFilePath=src%20folder%2Fa.md&assetPath=images%2F%E5%9B%BE.png'
    )
  })

  it('平台为 web，能力等于网页端默认值', () => {
    const transport = makeHttpTransport(makeFetch({ ok: true, result: 1 }))
    expect(transport.platform).toBe('web')
    expect(transport.capabilities).toEqual(getDefaultCapabilities('web'))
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
  fetchMock: ReturnType<typeof vi.fn>
} {
  const sources: FakeEventSource[] = []
  const factory: EventSourceFactory = (url) => {
    const source = new FakeEventSource(url)
    sources.push(source)
    return source
  }
  const fetchMock = makeFetch({ ok: true, result: { stream: true } })
  const transport = createHttpTransport({
    apiBaseUrl: 'http://server.test',
    clientId: 'client-9',
    fetchImpl: fetchMock as unknown as typeof fetch,
    eventSourceFactory: factory,
    ...extra
  })
  return { transport, sources, fetchMock }
}

describe('HttpTransport SSE 通道', () => {
  it('首个流事件订阅者出现前不建立 EventSource 连接', async () => {
    const { transport, sources } = makeSseSetup()
    await transport.invoke({ method: 'bootstrap' })
    const offFullscreen = transport.onFullscreenChanged(() => {})
    const offUpdate = transport.onUpdateStatus(() => {})
    expect(sources).toHaveLength(0)
    const off = transport.onAiStream(() => {})
    expect(sources).toHaveLength(1)
    off()
    offFullscreen()
    offUpdate()
  })

  it('多个订阅者共享一条连接，URL 携带 clientId；空 base 时为相对路径', () => {
    const { transport, sources } = makeSseSetup()
    const offAi = transport.onAiStream(() => {})
    const offAgent = transport.onAgentEvent(() => {})
    expect(sources).toHaveLength(1)
    expect(sources[0]!.url).toBe(`http://server.test${EVENTS_PATH}?${CLIENT_ID_QUERY}=client-9`)
    offAgent()
    offAi()
    expect(sources[0]!.closed).toBe(true)

    const sameOrigin = makeSseSetup({ apiBaseUrl: '' })
    const offSettings = sameOrigin.transport.onSettingsUpdated(() => {})
    expect(sameOrigin.sources).toHaveLength(1)
    expect(sameOrigin.sources[0]!.url).toBe(`${EVENTS_PATH}?${CLIENT_ID_QUERY}=client-9`)
    offSettings()
    expect(sameOrigin.sources[0]!.closed).toBe(true)
  })

  it('按事件名分发到对应监听器，非 JSON 帧与缺 data 帧被忽略', () => {
    const { transport, sources } = makeSseSetup()
    const onAi = vi.fn()
    const onAgent = vi.fn()
    const onSettings = vi.fn()
    const offs = [
      transport.onAiStream(onAi),
      transport.onAgentEvent(onAgent),
      transport.onSettingsUpdated(onSettings)
    ]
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

  it('最后一个订阅者取消后关闭连接，之后的订阅者重新建连', () => {
    const { transport, sources } = makeSseSetup()
    const off = transport.onAiStream(() => {})
    expect(sources).toHaveLength(1)
    off()
    expect(sources[0]!.closed).toBe(true)
    const offSecond = transport.onAgentEvent(() => {})
    expect(sources).toHaveLength(2)
    offSecond()
    expect(sources[1]!.closed).toBe(true)
  })

  it('两个监听器只取消其一：连接保留，被移除的不再收到事件', () => {
    const { transport, sources } = makeSseSetup()
    const first = vi.fn()
    const second = vi.fn()
    const offFirst = transport.onAiStream(first)
    transport.onAiStream(second)
    sources[0]!.open()
    offFirst()
    expect(sources[0]!.closed).toBe(false)
    sources[0]!.emit('ai-stream', {
      data: JSON.stringify({ requestId: 'r', type: 'chunk', delta: 'a' })
    })
    expect(first).not.toHaveBeenCalled()
    expect(second).toHaveBeenCalledTimes(1)
  })

  it('onFullscreenChanged 与 onUpdateStatus 永不触发且不建立连接', () => {
    const { transport, sources } = makeSseSetup()
    const onFullscreen = vi.fn()
    const onUpdate = vi.fn()
    const offFullscreen = transport.onFullscreenChanged(onFullscreen)
    const offUpdate = transport.onUpdateStatus(onUpdate)
    expect(sources).toHaveLength(0)
    offFullscreen()
    offUpdate()
    expect(() => {
      offFullscreen()
      offUpdate()
    }).not.toThrow()
    expect(onFullscreen).not.toHaveBeenCalled()
    expect(onUpdate).not.toHaveBeenCalled()
  })

  it('ai.askStream 等 SSE open 后才发 POST，bootstrap 立即发送', async () => {
    vi.useFakeTimers()
    const { transport, sources, fetchMock } = makeSseSetup()
    const streaming = transport.invoke({
      method: 'ai.askStream',
      params: { messages: [], purpose: 'chat', requestId: 'r1' }
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(sources).toHaveLength(1)
    expect(fetchMock).not.toHaveBeenCalled()
    sources[0]!.open()
    await vi.advanceTimersByTimeAsync(0)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await expect(streaming).resolves.toEqual({ stream: true })

    await transport.invoke({ method: 'bootstrap' })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('open 永不到来时流式请求在 8 秒后照常发出', async () => {
    vi.useFakeTimers()
    const { transport, fetchMock } = makeSseSetup()
    const streaming = transport.invoke({
      method: 'agent.run',
      params: { requestId: 'r2', messages: [{ role: 'user', content: 'hi' }] }
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(fetchMock).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(8000)
    expect(fetchMock).toHaveBeenCalledTimes(1)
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
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(sources).toHaveLength(0)
    await expect(evaluate).resolves.toEqual({ stream: true })
  })

  it('error 且 readyState=2 时丢弃连接，后续订阅重建；其余 error 保持连接', () => {
    const { transport, sources } = makeSseSetup()
    const offFirst = transport.onAiStream(() => {})
    const dropped = sources[0]!
    dropped.readyState = 2
    dropped.emit('error')
    expect(dropped.closed).toBe(true)

    const offSecond = transport.onAiStream(() => {})
    expect(sources).toHaveLength(2)
    const kept = sources[1]!
    kept.readyState = 0
    kept.emit('error')
    expect(kept.closed).toBe(false)
    kept.open()
    kept.emit('ai-stream', { data: JSON.stringify({ requestId: 'r', type: 'chunk' }) })
    offFirst()
    offSecond()
  })

  it('同一监听器重复订阅时逐次抵消，退订一次不影响另一份登记', () => {
    const { transport, sources } = makeSseSetup()
    const listener = vi.fn()
    const offFirst = transport.onAiStream(listener)
    const offSecond = transport.onAiStream(listener)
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
    await vi.advanceTimersByTimeAsync(0)
    expect(succeeded.sources).toHaveLength(1)
    succeeded.sources[0]!.open()
    await expect(streaming).resolves.toEqual({ stream: true })
    expect(succeeded.sources[0]!.closed).toBe(true)

    const failed = makeSseSetup({
      fetchImpl: vi.fn().mockRejectedValue(new TypeError('offline')) as unknown as typeof fetch
    })
    const rejected = failed.transport.invoke({
      method: 'ai.askStream',
      params: { messages: [], purpose: 'chat', requestId: 'r4' }
    })
    await vi.advanceTimersByTimeAsync(0)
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
    await vi.advanceTimersByTimeAsync(0)
    expect(fetchMock).not.toHaveBeenCalled()
    const dropped = sources[0]!
    dropped.readyState = 2
    dropped.emit('error')
    await vi.advanceTimersByTimeAsync(0)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await expect(streaming).resolves.toEqual({ stream: true })
  })

  it('已被替换的旧连接迟到的事件与错误被忽略，不改写新连接的状态', async () => {
    vi.useFakeTimers()
    const { transport, sources, fetchMock } = makeSseSetup()
    const listener = vi.fn()
    const off = transport.onAiStream(listener)
    const stale = sources[0]!
    stale.readyState = 2
    stale.emit('error')
    const offSecond = transport.onAiStream(listener)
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
    await vi.advanceTimersByTimeAsync(0)
    expect(fetchMock).toHaveBeenCalledTimes(1)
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
