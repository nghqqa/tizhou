import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AUTH_PATH,
  EVENTS_TICKET_PATH,
  RPC_PATH,
  type AuthIdentity,
  type OfflinePack
} from '../src/shared/server-protocol'
import {
  HttpTransport,
  TransportError,
  setAssetUrlOverride,
  withoutAssetUrlOverride
} from '../src/renderer/src/transport/http-transport'
import {
  OfflineStore,
  createMemoryStorage,
  type PendingMutation
} from '../src/renderer/src/services/offline-store'
import type { SessionChangeEvent, WorkbenchTransport } from '../src/renderer/src/transport/types'
import {
  createCapacitorAuthStorage,
  triggerHaptic,
  type CapacitorPluginsAdapter
} from '../src/renderer/src/platform/capacitor-bridge'
import { checkAndroidRelease } from '../src/renderer/src/services/mobile-update'
import { clearAccountScopedLocalStorage } from '../src/renderer/src/hooks/useLocalStorageState'

const GUEST: AuthIdentity = {
  userId: 'guest-p3',
  kind: 'guest',
  createdAt: '2026-12-23T00:00:00.000Z'
}
const ALICE: AuthIdentity = {
  userId: 'user-alice',
  kind: 'user',
  email: 'alice@example.com',
  createdAt: '2026-12-23T00:00:00.000Z'
}
const BOB: AuthIdentity = {
  userId: 'user-bob',
  kind: 'user',
  email: 'bob@example.com',
  createdAt: '2026-12-23T00:00:00.000Z'
}

afterEach(() => {
  setAssetUrlOverride(undefined)
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('Phase 3 多账号隔离、401 离线同步、PWA 与移动端回归', () => {
  it('HttpTransport: 已登录用户遇 401 禁止切匿名访客重放写请求，并发 401 单飞续期并携带 previousIdentity', async () => {
    const rpcTokens: Array<string | null> = []
    let guestCalls = 0
    let releaseGuest: (() => void) | undefined
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith(RPC_PATH)) {
        const auth = (init?.headers as Record<string, string> | undefined)?.Authorization ?? null
        rpcTokens.push(auth)
        return {
          status: 401,
          json: async () => ({ ok: false, error: '未登录或登录已过期', code: 'unauthorized' })
        } as Response
      }
      if (url.endsWith(AUTH_PATH.guest)) {
        guestCalls += 1
        await new Promise<void>((resolve) => {
          releaseGuest = resolve
        })
        return {
          status: 200,
          json: async () => ({ ok: true, token: 'new-guest-tok', identity: GUEST, merged: false })
        } as Response
      }
      throw new Error(`unexpected url: ${url}`)
    }) as unknown as typeof fetch

    const transport = new HttpTransport({
      apiBaseUrl: 'http://127.0.0.1:8788',
      getToken: () => 'alice-tok',
      getIdentity: () => ALICE,
      setToken: () => {},
      setIdentity: () => {},
      fetchImpl
    })
    const events: SessionChangeEvent[] = []
    transport.account.onSessionChanged((e) => events.push(e))

    const p1 = transport.invoke({
      method: 'attempt.submit',
      params: { questionId: 'q1', answer: ['A'], durationSeconds: 3, mode: 'practice' }
    })
    const p2 = transport.invoke({
      method: 'attempt.submit',
      params: { questionId: 'q2', answer: ['B'], durationSeconds: 4, mode: 'practice' }
    })
    await Promise.resolve()
    await new Promise((r) => setTimeout(r, 15))
    releaseGuest?.()

    await expect(p1).rejects.toThrow(TransportError)
    await expect(p2).rejects.toThrow(TransportError)
    expect(guestCalls).toBe(1)
    // 两次 RPC 都只带原始 alice-tok，绝未用 new-guest-tok 重放写请求
    expect(rpcTokens).toEqual(['Bearer alice-tok', 'Bearer alice-tok'])
    const expired = events.find((e) => e.reason === 'expired')
    expect(expired?.previousIdentity).toEqual(ALICE)
  })

  it('withoutAssetUrlOverride 在回调期间绕过离线 blob: 地址覆盖', () => {
    setAssetUrlOverride(() => 'blob:http://localhost/cached-1')
    const transport = new HttpTransport({ apiBaseUrl: 'https://api.example.com' })
    expect(transport.resolveAssetUrl('a.md', 'img.png')).toBe('blob:http://localhost/cached-1')
    expect(withoutAssetUrlOverride(() => transport.resolveAssetUrl('a.md', 'img.png'))).toBe(
      'https://api.example.com/api/assets?sourceFilePath=a.md&assetPath=img.png'
    )
    expect(transport.resolveAssetUrl('a.md', 'img.png')).toBe('blob:http://localhost/cached-1')
  })

  it('OfflineStore: 题包按 ownerUserId 隔离、按需创建 ObjectURL、deletePack/sign-out 回收孤儿图片且离线不空转', async () => {
    vi.useFakeTimers()
    const createdUrls: string[] = []
    const revokedUrls: string[] = []
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => {
      const url = `blob:mock-${createdUrls.length + 1}`
      createdUrls.push(url)
      return url
    })
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url) => {
      revokedUrls.push(url)
    })

    const storage = createMemoryStorage()
    const send = vi.fn(async () => ({ ok: true }))
    const fetchImpl = vi.fn(async () => new Response(new Blob(['img-bytes']), { status: 200 }))
    let online = false
    const store = new OfflineStore({ storage, send, fetchImpl, isOnline: () => online })
    const sessionListeners: Array<(e: SessionChangeEvent) => void> = []
    const stop = store.start(
      {
        account: {
          onSessionChanged: (listener: (e: SessionChangeEvent) => void) => {
            sessionListeners.push(listener)
            return () => {}
          }
        }
      } as unknown as WorkbenchTransport,
      new EventTarget()
    )

    const packAlice: OfflinePack = {
      packId: 'p-alice',
      bankFingerprint: 'fp',
      subject: 'xingce',
      generatedAt: '2026-12-23T00:00:00.000Z',
      questions: [],
      assets: [
        {
          sourceFilePath: 'xingce/q.md',
          assetPath: 'assets/only-alice.png',
          url: '/api/assets?sourceFilePath=xingce%2Fq.md&assetPath=assets%2Fonly-alice.png'
        }
      ]
    }
    const packBob: OfflinePack = {
      packId: 'p-bob',
      bankFingerprint: 'fp',
      subject: 'xingce',
      generatedAt: '2026-12-23T00:00:00.000Z',
      questions: [],
      assets: []
    }

    store.setIdentity(ALICE)
    await store.savePack(packAlice)
    // 保存时不急于创建 ObjectURL
    expect(createdUrls).toHaveLength(0)
    // 断网读取时按需创建 ObjectURL
    const resolved = store.cachedAssetUrl(packAlice.assets[0]!.url)
    expect(resolved).toBe('blob:mock-1')
    expect(createdUrls).toHaveLength(1)

    // 切到 Bob 看不到 Alice 的题包
    store.setIdentity(BOB)
    await store.savePack(packBob)
    expect((await store.listPacks()).map((s) => s.pack.packId)).toEqual(['p-bob'])

    // 登出 Alice 清理 Alice 题包与孤儿图片 ObjectURL
    for (const listener of sessionListeners) {
      listener({ identity: null, reason: 'sign-out', previousIdentity: ALICE })
    }
    await vi.runAllTimersAsync()
    expect(revokedUrls).toEqual(['blob:mock-1'])
    expect(await storage.get('packs', 'p-alice')).toBeUndefined()
    expect(await storage.entries('assets')).toHaveLength(0)

    // 离线期间队列有积压但不周期空转调用 send
    store.setIdentity(BOB)
    await store.enqueueAttempt({
      questionId: 'q-off',
      answer: ['A'],
      durationSeconds: 3,
      mode: 'practice',
      clientMutationId: 'm-off-1'
    })
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    expect(send).not.toHaveBeenCalled()
    expect(await storage.entries<PendingMutation>('queue')).toHaveLength(1)

    stop()
  })

  it('OfflineStore: enqueueAttempt 优先走原子 enqueueMutationAtomic，sign-in 按 previousIdentity 迁移访客队列', async () => {
    const storage = createMemoryStorage()
    const atomicCalls: string[] = []
    storage.enqueueMutationAtomic = async (mutationId, build) => {
      atomicCalls.push(mutationId)
      if ((await storage.get('queue', mutationId)) !== undefined) return false
      const seq = Number((await storage.get<number>('meta', 'mutation-sequence')) ?? 0) + 1
      await storage.set('meta', 'mutation-sequence', seq)
      await storage.set('queue', mutationId, build(seq))
      return true
    }
    const send = vi.fn(async () => ({ ok: true }))
    let online = false
    const store = new OfflineStore({ storage, send, isOnline: () => online })
    const sessionListeners: Array<(e: SessionChangeEvent) => void> = []
    const stop = store.start(
      {
        account: {
          onSessionChanged: (listener: (e: SessionChangeEvent) => void) => {
            sessionListeners.push(listener)
            return () => {}
          }
        }
      } as unknown as WorkbenchTransport,
      new EventTarget()
    )

    store.setIdentity(GUEST)
    await store.enqueueAttempt({
      questionId: 'q-g1',
      answer: ['C'],
      durationSeconds: 5,
      mode: 'practice',
      clientMutationId: 'm-g1'
    })
    expect(atomicCalls).toEqual(['m-g1'])

    // 即使 store 内存态已被先置空，只要事件带有 previousIdentity 仍能迁移访客队列
    store.setIdentity(null)
    for (const listener of sessionListeners) {
      listener({ identity: ALICE, reason: 'sign-in', previousIdentity: GUEST })
    }
    for (let i = 0; i < 20; i += 1) await Promise.resolve()
    const pending = await store.pending()
    expect(pending[0]?.ownerUserId).toBe(ALICE.userId)
    stop()
  })

  it('HttpTransport: openChannel 换票据遇 401 且代次已过期时不覆写 generation', async () => {
    let ticketCalls = 0
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith(EVENTS_TICKET_PATH)) {
        ticketCalls += 1
        return {
          status: 401,
          json: async () => ({ ok: false, error: 'expired', code: 'unauthorized' })
        } as Response
      }
      if (url.endsWith(AUTH_PATH.guest)) {
        return {
          status: 200,
          json: async () => ({ ok: true, token: 'fresh-guest', identity: GUEST, merged: false })
        } as Response
      }
      throw new Error(`unexpected url: ${url}`)
    }) as unknown as typeof fetch

    const transport = new HttpTransport({
      apiBaseUrl: 'http://127.0.0.1:8788',
      getToken: () => 'old-guest',
      getIdentity: () => GUEST,
      setToken: () => {},
      setIdentity: () => {},
      eventSourceFactory: () => ({
        readyState: 0,
        close: () => {},
        addEventListener: () => {},
        removeEventListener: () => {}
      }),
      fetchImpl
    })
    const off = transport.onSettingsUpdated(() => {})
    for (let i = 0; i < 20; i += 1) await Promise.resolve()
    await new Promise((r) => setTimeout(r, 20))
    // 第一次请求 401 -> renewSession 触发 closeChannel() 递增 generation 并排队重连，
    // 旧 openChannel 必须立即退出而非沿用新代次再打一次
    expect(ticketCalls).toBeGreaterThanOrEqual(1)
    expect(ticketCalls).toBeLessThanOrEqual(2)
    off()
  })

  it('Capacitor Preferences 写队列严格串行 FIFO，Web 触觉反馈回退到 navigator.vibrate', async () => {
    const order: string[] = []
    let releaseFirst!: () => void
    const adapter = {
      isNativePlatform: () => false,
      getPlatform: () => 'web',
      preferences: {
        get: async () => ({ value: null }),
        set: async ({ value }: { key: string; value: string }) => {
          order.push(`set-start:${value}`)
          if (value === 'first') {
            await new Promise<void>((resolve) => {
              releaseFirst = resolve
            })
          }
          order.push(`set-end:${value}`)
        },
        remove: async () => {
          order.push('remove')
        }
      }
    } as unknown as CapacitorPluginsAdapter

    const authStorage = createCapacitorAuthStorage(adapter)
    authStorage.setToken('first')
    authStorage.setToken(null)
    authStorage.setToken('final')
    await Promise.resolve()
    expect(order).toEqual(['set-start:first'])
    releaseFirst()
    await new Promise((r) => setTimeout(r, 20))
    expect(order).toEqual([
      'set-start:first',
      'set-end:first',
      'remove',
      'set-start:final',
      'set-end:final'
    ])

    const vibrate = vi.fn(() => true)
    vi.stubGlobal('navigator', { vibrate })
    await triggerHaptic('selection', true, adapter)
    await triggerHaptic('submit', true, adapter)
    expect(vibrate).toHaveBeenNthCalledWith(1, 10)
    expect(vibrate).toHaveBeenNthCalledWith(2, 20)
  })

  it('checkAndroidRelease 在缺少 AbortSignal.timeout 的旧版 WebView 上仍正常工作', async () => {
    const origTimeout = AbortSignal.timeout
    Object.defineProperty(AbortSignal, 'timeout', { value: undefined, configurable: true })
    try {
      const result = await checkAndroidRelease({
        apiBaseUrl: 'https://api.example.com',
        currentVersion: '1.0.63',
        fetchImpl: async (_url, init) => {
          expect(init?.signal).toBeInstanceOf(AbortSignal)
          return new Response(JSON.stringify({ ok: true, available: false }), { status: 200 })
        }
      })
      expect(result.status).toBe('up-to-date')
    } finally {
      Object.defineProperty(AbortSignal, 'timeout', { value: origTimeout, configurable: true })
    }
  })

  it('clearAccountScopedLocalStorage 清理用户级本地键，sw.js 不无条件 skipWaiting 且防护缓存/5xx', () => {
    const data = new Map<string, string>([
      ['tizhou:xingce-highlights:q1', '[]'],
      ['tizhou:shenlun-highlights:s1', '[]'],
      ['tizhou:exam-uncertain:e1', '[]'],
      ['tizhou:offline-progress:pack-1', '{"index":2,"outcomes":[]}'],
      ['tizhou.guestReminderDismissedDate', '2026-12-23'],
      ['tizhou.publicBankBannerDismissedDate', '2026-12-23'],
      ['tizhou.scoreEstimator.v1', '{}'],
      ['tizhou:speed-calc-best-correct', '18'],
      ['tizhou:practice-region', '江苏'],
      ['tizhou:exam-region', '浙江'],
      ['tizhou:shenlun-region', '广东'],
      ['tizhou:reading-typography', '{"scale":110}'],
      ['tizhou.keep-global', '1']
    ])
    vi.stubGlobal('window', {
      localStorage: {
        get length() {
          return data.size
        },
        key: (i: number) => [...data.keys()][i] ?? null,
        getItem: (k: string) => data.get(k) ?? null,
        setItem: (k: string, v: string) => void data.set(k, v),
        removeItem: (k: string) => void data.delete(k)
      }
    })
    clearAccountScopedLocalStorage()
    expect([...data.keys()]).toEqual(['tizhou:reading-typography', 'tizhou.keep-global'])

    const swSource = readFileSync(join(process.cwd(), 'src/renderer/pwa-sw/sw.js'), 'utf8')
    const installSection = swSource.slice(
      swSource.indexOf("addEventListener('install'"),
      swSource.indexOf("addEventListener('message'")
    )
    expect(installSection).not.toContain('self.skipWaiting()')
    expect(swSource).toContain('response.status >= 500')
    expect(swSource).toContain("contentType.includes('text/html')")
    expect(swSource).toContain('await cache.put(request, response.clone())')
  })
})
