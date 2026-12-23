// 渲染层 HttpTransport 对接真实 Node 服务端：走真实 HTTP，覆盖浏览器里的完整链路。
// EventSource 用替身（Node 没有稳定的全局 EventSource），其余全是真实实现
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { AesGcmSecretCipher } from '../src/main/services/secret-cipher'
import { AUTH_PATH } from '../src/shared/server-protocol'
import { buildBank } from '../src/server/build-bank'
import { createWorkbenchServer, type WorkbenchServerHandle } from '../src/server/http-server'
import {
  HttpTransport,
  createHttpTransport,
  type EventSourceLike
} from '../src/renderer/src/transport/http-transport'
import type { SessionChangeEvent } from '../src/renderer/src/transport/types'
import { createFakeUserServices } from './support/fake-user-services'
import { createFixtureVault, type FixtureVault } from './support/server-bank-fixture'

/** SSE 以空行分帧 */
const FRAME_SEPARATOR = String.fromCodePoint(10, 10)

/**
 * 浏览器 EventSource 的服务端对端实现：真的对票据地址发 GET，持续读取并按帧解析 SSE，
 * 再按事件名分发给监听器。Node 没有稳定的全局 EventSource，所以在这里按规范手工实现，
 * 顺带把「票据建连」这条路径做成端到端验证
 */
class HttpEventSource implements EventSourceLike {
  readyState = 0
  closed = false
  private readonly listeners = new Map<string, Set<(event: { data?: string }) => void>>()
  private readonly controller = new AbortController()

  constructor(readonly url: string) {
    void this.run()
  }

  addEventListener(type: string, listener: (event: { data?: string }) => void): void {
    let set = this.listeners.get(type)
    if (!set) {
      set = new Set()
      this.listeners.set(type, set)
    }
    set.add(listener)
  }

  removeEventListener(): void {}

  close(): void {
    this.closed = true
    this.readyState = 2
    this.controller.abort()
  }

  private emit(type: string, event: { data?: string } = {}): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event)
  }

  private async run(): Promise<void> {
    try {
      const response = await fetch(this.url, {
        signal: this.controller.signal,
        headers: { Accept: 'text/event-stream' }
      })
      if (!response.ok || !response.body) {
        this.readyState = 2
        this.emit('error')
        return
      }
      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      let opened = false
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        let index = buffer.indexOf(FRAME_SEPARATOR)
        while (index >= 0) {
          const frame = buffer.slice(0, index)
          buffer = buffer.slice(index + FRAME_SEPARATOR.length)
          let event: string | undefined
          let data: string | undefined
          for (const line of frame.split('\n')) {
            if (line.startsWith('event:')) event = line.slice(6).trim()
            else if (line.startsWith('data:')) data = line.slice(5).trim()
          }
          if (!opened) {
            opened = true
            this.readyState = 1
            this.emit('open')
          }
          // 注释帧（首帧 connected、心跳 ping）没有事件名，浏览器不会派发
          if (event && data !== undefined) this.emit(event, { data })
          index = buffer.indexOf(FRAME_SEPARATOR)
        }
      }
    } catch {
      // 调用方 close() 时请求被中止，属正常结束
    }
    if (!this.closed) {
      this.readyState = 2
      this.emit('error')
    }
  }
}

async function until(condition: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('等待条件超时')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

describe('HttpTransport 对接真实服务端', () => {
  let fixture: FixtureVault
  let bankDir: string
  let dataDir: string
  const handles: WorkbenchServerHandle[] = []
  let started: WorkbenchServerHandle

  beforeAll(async () => {
    fixture = createFixtureVault()
    bankDir = join(fixture.dir, 'bank')
    dataDir = join(fixture.dir, 'data')
    buildBank({ vaultPath: fixture.root, outDir: bankDir })
    started = await launch()
  })

  afterAll(async () => {
    for (const handle of handles) await handle.close().catch(() => {})
    fixture.cleanup()
  })

  /** 每个用户一套替身业务服务（真实学习库 + 不发网络请求的 AI） */
  async function launch(): Promise<WorkbenchServerHandle> {
    const handle = await createWorkbenchServer({
      bankDir,
      dataDir,
      port: 0,
      cipher: new AesGcmSecretCipher(Buffer.alloc(32, 5)),
      aiPolicy: { mode: 'byok', guestDailyLimit: 5, userDailyLimit: 30 },
      // 这组用例会连续创建十来个访客：放宽每分钟的访客与登录尝试限额，避免撞上默认限流
      auth: { guestPerMinute: 1000, attemptsPerMinute: 1000 },
      heartbeatMs: 40,
      allowedOrigins: [],
      log: () => {},
      createServices: (database, userId) =>
        createFakeUserServices(database).factory(database, userId)
    })
    handles.push(handle)
    return handle
  }

  /** 模拟一个浏览器标签页：令牌存在内存里（对应 localStorage） */
  function browserTab(
    handle: WorkbenchServerHandle,
    clientId: string
  ): HttpTransport & {
    sources: HttpEventSource[]
    tokens: string[]
    sessionEvents: () => Array<SessionChangeEvent['reason']>
  } {
    const sources: HttpEventSource[] = []
    const tokens: string[] = []
    const transport = createHttpTransport({
      apiBaseUrl: handle.origin,
      clientId,
      getToken: () => tokens.at(-1) ?? null,
      setToken: (token) => {
        if (token) tokens.push(token)
        else tokens.length = 0
      },
      getIdentity: () => null,
      setIdentity: () => {},
      eventSourceFactory: (url) => {
        const source = new HttpEventSource(url)
        sources.push(source)
        return source
      }
    })
    const changed: SessionChangeEvent[] = []
    transport.account!.onSessionChanged((event) => changed.push(event))
    return Object.assign(transport, {
      sources,
      tokens,
      sessionEvents: () => changed.map((event) => event.reason)
    })
  }

  type Tab = ReturnType<typeof browserTab>

  it('首次打开：自动建立访客会话，拿到工作台数据，之后复用同一个会话', async () => {
    const tab = browserTab(started, 'tab-first')
    const bootstrap = await tab.invoke<Record<string, any>>({ method: 'bootstrap' })
    expect(bootstrap.dashboard.totalQuestions).toBe(4)
    expect(bootstrap.runtime.ai).toEqual({
      mode: 'byok',
      keySource: 'none',
      dailyLimit: null,
      usedToday: 0
    })
    expect(tab.tokens).toHaveLength(1)
    const me = await tab.account!.me()
    expect(me.identity.kind).toBe('guest')
    expect(me.identity.userId).toHaveLength(36)
    await tab.invoke({ method: 'dashboard.get' })
    expect(tab.tokens).toHaveLength(1)
    // 长期令牌只出现在请求头里，不出现在任何请求地址中
    const authDb = new DatabaseSync(join(dataDir, 'auth.sqlite'), { readOnly: true })
    try {
      const stored = authDb.prepare('SELECT token_hash FROM sessions').all() as Array<{
        token_hash: string
      }>
      // 服务端只存哈希：令牌明文与库里的任何值都不相同
      expect(stored).toHaveLength(1)
      expect(stored[0]!.token_hash).not.toContain(tab.tokens[0])
    } finally {
      authDb.close()
    }
  })

  it('流式请求：自动换票据建连，事件按 requestId 回到发起的标签页；另一个标签页用同一个 clientId 也收不到', async () => {
    const tab = browserTab(started, 'shared-tab')
    const other = browserTab(started, 'shared-tab')
    const received: Array<{ requestId?: string; type?: string; delta?: string }> = []
    const otherReceived: unknown[] = []
    const off = tab.onAiStream((event) => received.push(event))
    const offOther = other.onAiStream((event) => otherReceived.push(event))
    // 两条连接都真的接上了服务端（收到首帧才算 open）
    await until(() => tab.sources[0]?.readyState === 1 && other.sources[0]?.readyState === 1)
    // SSE 地址里只有标签页标识与一次性票据，没有登录令牌
    expect(tab.sources[0]!.url).not.toContain(tab.tokens[0]!)
    expect(tab.sources[0]!.url).toContain('/api/events?clientId=shared-tab&ticket=')

    const result = await tab.invoke<{ content: string }>({
      method: 'ai.askStream',
      params: {
        messages: [{ role: 'user', content: '你好' }],
        purpose: 'chat',
        requestId: 'stream-1'
      }
    })
    expect(result.content).toBe('你好，世界')
    // SSE 帧走的是另一条连接，晚于 RPC 响应到达：等到三帧都到了再断言
    await until(() => received.length >= 3)
    expect(received).toEqual([
      { requestId: 'stream-1', type: 'chunk', delta: '你好' },
      { requestId: 'stream-1', type: 'chunk', delta: '，世界' },
      { requestId: 'stream-1', type: 'done', content: '你好，世界' }
    ])
    // 给另一个标签页留出「如果被错误广播就会到达」的时间
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(otherReceived).toEqual([])
    // 这个标签页断开后：没有订阅者，传输层随之关闭连接
    off()
    offOther()
    await until(() => tab.sources[0]!.closed && other.sources[0]!.closed)
  })

  it('注册：访客期间的学习记录并入账号；之后请求带账号令牌，SSE 连接用新会话重建', async () => {
    const tab = browserTab(started, 'tab-register')
    const questions = await tab.invoke<Array<Record<string, any>>>({
      method: 'vault.search'
    } as any)
    const target = questions.find((question) => question.id.endsWith(':q-plain'))!
    await tab.invoke({
      method: 'attempt.submit',
      params: { questionId: target.id, answer: ['答错'], durationSeconds: 3, mode: 'practice' }
    })
    const off = tab.onAiStream(() => {})
    await until(() => tab.sources.length === 1)
    const guestToken = tab.tokens[0]!

    const session = await tab.account!.register('ada@example.com', 'correct-horse-battery')
    expect(session.merged).toBe(true)
    expect(session.identity.kind).toBe('user')
    expect(tab.tokens.at(-1)).not.toBe(guestToken)
    expect(tab.sessionEvents()).toEqual(['guest-created', 'sign-in'])
    // 旧会话上的 SSE 连接被关闭，并用新会话重新建连
    expect(tab.sources[0]!.closed).toBe(true)
    await until(() => tab.sources.length === 2)
    expect(tab.sources[0]!.url).not.toEqual(tab.sources[1]!.url)
    off()

    const me = await tab.account!.me()
    expect(me.identity.email).toBe('ada@example.com')
    const dashboard = await tab.invoke<Record<string, any>>({ method: 'dashboard.get' })
    expect(dashboard.todayAttempts).toBe(1)
    expect(dashboard.wrongQuestions).toBe(1)
  })

  it('服务重启后会话仍有效；令牌在服务端被撤销时自动换新的访客会话重试，并提示「登录已失效」', async () => {
    const tab = browserTab(started, 'tab-expire')
    await tab.invoke({ method: 'bootstrap' })
    const registered = await tab.account!.register('grace@example.com', 'correct-horse-battery')
    expect(registered.identity.kind).toBe('user')

    // 重启：令牌与学习数据都在数据目录里，原样可用
    await started.close()
    started = await launch()
    const restartedTab = createHttpTransport({
      apiBaseUrl: started.origin,
      clientId: 'tab-expire',
      getToken: () => tab.tokens.at(-1) ?? null,
      getIdentity: () => registered.identity,
      eventSourceFactory: (url) => new HttpEventSource(url)
    })
    expect((await restartedTab.account!.me()).identity.email).toBe('grace@example.com')

    // 在服务端直接撤销这个账号的全部会话（等价于令牌失效）
    const authDb = new DatabaseSync(join(dataDir, 'auth.sqlite'))
    try {
      authDb.prepare('UPDATE sessions SET revoked_at = ?').run(new Date().toISOString())
    } finally {
      authDb.close()
    }
    const events: string[] = []
    const renewed = createHttpTransport({
      apiBaseUrl: started.origin,
      clientId: 'tab-expire',
      getToken: () => tab.tokens.at(-1) ?? null,
      setToken: (token) => {
        if (token) tab.tokens.push(token)
      },
      getIdentity: () => registered.identity,
      eventSourceFactory: (url) => new HttpEventSource(url)
    })
    renewed.account!.onSessionChanged((event) => events.push(event.reason))
    // 已登录用户的 401 拒绝静默切访客重放原请求，先报错并切换为访客、提醒「登录已失效」
    await expect(renewed.invoke({ method: 'dashboard.get' })).rejects.toThrow('未登录或登录已过期')
    expect(events).toEqual(['guest-created', 'expired'])
    // 之后的请求使用新的访客会话，看不到原账号的数据
    const dashboard = await renewed.invoke<Record<string, any>>({ method: 'dashboard.get' })
    expect(dashboard.todayAttempts).toBe(0)
    expect((await renewed.account!.me()).identity.kind).toBe('guest')
  })

  it('注销账号后令牌失效，本机换新的访客身份；离线题包与附件地址可用', async () => {
    const tab = browserTab(started, 'tab-delete')
    const registered = await tab.account!.register('heidi@example.com', 'correct-horse-battery')
    expect(registered.identity.kind).toBe('user')
    await tab.account!.deleteAccount('wrong-password').catch(() => undefined)
    expect((await tab.account!.me()).identity.kind).toBe('user')
    await tab.account!.deleteAccount('correct-horse-battery')
    expect(tab.sessionEvents().slice(-2)).toEqual(['account-deleted', 'guest-created'])
    const me = await tab.account!.me()
    expect(me.identity.kind).toBe('guest')
    expect(me.identity.userId).not.toBe(registered.identity.userId)
    // 原账号的令牌已失效
    const stale = await fetch(`${started.origin}${AUTH_PATH.me}`, {
      headers: { Authorization: `Bearer ${registered.token}` }
    })
    expect(stale.status).toBe(401)

    const pack = await tab.offlinePacks!.fetchPack({ subject: 'xingce', count: 2 })
    expect(pack.questions).toHaveLength(2)
    const imageUrl = tab.resolveAssetUrl('xingce/q-image.md', '../attachments/fig1.png')
    expect(imageUrl.startsWith(started.origin)).toBe(true)
    const image = await fetch(imageUrl)
    expect(image.status).toBe(200)
    expect(image.headers.get('content-type')).toBe('image/png')
  })

  it('恢复码换机：新标签页认领后拿到账号会话，并带上访客数据', async () => {
    const first = browserTab(started, 'tab-recovery-a')
    const questions = await first.invoke<Array<Record<string, any>>>({
      method: 'vault.search'
    } as any)
    const code = await first.account!.createRecoveryCode()
    expect(code.code).toMatch(/^[A-Z2-9]{4}(-[A-Z2-9]{4}){2}$/)

    const second = browserTab(started, 'tab-recovery-b')
    const other = questions.find((question) => question.id.endsWith(':q-image'))!
    await second.invoke({
      method: 'attempt.submit',
      params: { questionId: other.id, answer: ['答对'], durationSeconds: 3, mode: 'practice' }
    })
    const claimed = await second.account!.claimRecoveryCode(code.code)
    expect(claimed.merged).toBe(true)
    expect(claimed.identity.userId).toBe((await first.account!.me()).identity.userId)
    expect(second.sessionEvents()).toEqual(['guest-created', 'sign-in'])
    const dashboard = await second.invoke<Record<string, any>>({ method: 'dashboard.get' })
    expect(dashboard.todayAttempts).toBe(1)
  })
})
