// 离线存储单测：题包缓存、待同步队列的回传顺序与幂等、网络失败重试与服务端拒绝的区分、
// 身份归属（换了账号不串）、断网图片缓存。存储层用内存实现，不依赖 IndexedDB
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AttemptInput } from '../src/shared/contracts'
import type { OfflinePack } from '../src/shared/server-protocol'
import { TransportError, setAssetUrlOverride } from '../src/renderer/src/transport/http-transport'
import type { SessionChangeEvent, WorkbenchTransport } from '../src/renderer/src/transport/types'
import {
  OfflineStore,
  createMemoryStorage,
  type OfflineKeyValueStorage,
  type PendingMutation
} from '../src/renderer/src/services/offline-store'
import {
  commitOfflinePracticeAttempt,
  type OfflineProgressSnapshot
} from '../src/renderer/src/services/offline-practice'
import { formatSignedInSyncStatus } from '../src/renderer/src/hooks/useOfflineSnapshot'

const GUEST = {
  userId: 'guest-1',
  kind: 'guest' as const,
  createdAt: '2026-12-14T00:00:00.000Z'
}
const ALICE = {
  userId: 'user-alice',
  kind: 'user' as const,
  email: 'alice@example.com',
  createdAt: '2026-12-14T00:00:00.000Z'
}
const BOB = { userId: 'guest-2', kind: 'guest' as const, createdAt: '2026-12-14T00:00:00.000Z' }

const attempt = (
  clientMutationId: string,
  questionId = 'bank:q-1'
): AttemptInput & {
  clientMutationId: string
} => ({
  questionId,
  answer: ['A'],
  durationSeconds: 5,
  mode: 'practice',
  clientMutationId
})

function packOf(packId: string, assets: Array<{ url: string }> = []): OfflinePack {
  return {
    packId,
    bankFingerprint: 'fp',
    subject: 'xingce',
    generatedAt: '2026-12-14T00:00:00.000Z',
    questions: [],
    assets: assets.map((asset) => ({
      sourceFilePath: 'xingce/q.md',
      assetPath: 'assets/a.png',
      url: asset.url
    }))
  }
}

interface Harness {
  store: OfflineStore
  storage: OfflineKeyValueStorage
  send: ReturnType<typeof vi.fn>
  emitSession: (event: SessionChangeEvent) => void
  queue: () => Promise<PendingMutation[]>
  sentIds: () => string[]
  /** 模拟浏览器恢复联网：派发 online 事件，存储会自动回传 */
  goOnline: () => Promise<void>
  goOffline: () => void
  /** 只把底层网络标记改成在线，不派发事件也不触发回传：用于验证手动回传的行为 */
  goOnlineSilently: () => void
  stop: () => void
}

/** 默认从断网状态开始：入队不会自动回传，用例自己决定什么时候联网 */
function setup(options: { online?: boolean } = {}): Harness {
  const storage = createMemoryStorage()
  const send = vi.fn(async () => ({ ok: true }))
  let online = options.online ?? false
  const store = new OfflineStore({ storage, send, isOnline: () => online })
  const network = new EventTarget()
  const sessionListeners: Array<(event: SessionChangeEvent) => void> = []
  const transport = {
    account: {
      onSessionChanged: (listener: (event: SessionChangeEvent) => void) => {
        sessionListeners.push(listener)
        return () => {}
      }
    }
  } as unknown as WorkbenchTransport
  const stop = store.start(transport, network)
  return {
    store,
    storage,
    send,
    queue: async () => (await storage.entries<PendingMutation>('queue')).map(([, item]) => item),
    sentIds: () =>
      send.mock.calls.map(
        (call) => ((call as unknown[])[0] as { params: AttemptInput }).params.clientMutationId!
      ),
    emitSession: (event: SessionChangeEvent) => {
      for (const listener of [...sessionListeners]) listener(event)
    },
    goOnline: async () => {
      online = true
      network.dispatchEvent(new Event('online'))
      await settle()
      await store.flush()
    },
    goOffline: () => {
      online = false
      network.dispatchEvent(new Event('offline'))
    },
    goOnlineSilently: () => {
      online = true
    },
    stop
  }
}

/** 把挂起的微任务跑完 */
async function settle(): Promise<void> {
  for (let round = 0; round < 30; round += 1) await Promise.resolve()
}

afterEach(() => {
  setAssetUrlOverride(undefined)
  vi.unstubAllGlobals()
})

describe('OfflineStore：题包缓存', () => {
  it('保存、按缓存时间倒序列出、读取与删除', async () => {
    let clock = new Date('2026-12-14T10:00:00.000Z')
    const storage = createMemoryStorage()
    const store = new OfflineStore({
      storage,
      send: async () => undefined,
      now: () => clock,
      isOnline: () => false
    })
    await store.savePack(packOf('pack-a'))
    clock = new Date('2026-12-14T11:00:00.000Z')
    await store.savePack(packOf('pack-b'))
    expect((await store.listPacks()).map((saved) => saved.pack.packId)).toEqual([
      'pack-b',
      'pack-a'
    ])
    expect((await store.getPack('pack-a'))?.packId).toBe('pack-a')
    await store.deletePack('pack-a')
    expect(await store.getPack('pack-a')).toBeUndefined()
    expect((await store.listPacks()).map((saved) => saved.pack.packId)).toEqual(['pack-b'])
  })
})

describe('OfflineStore：待同步队列', () => {
  it('回传按入队先后顺序进行，回传成功的从队列移除，快照随之更新', async () => {
    const harness = setup()
    harness.store.setIdentity(GUEST)
    await harness.store.enqueueAttempt(attempt('m-1', 'bank:q-1'))
    await harness.store.enqueueAttempt(attempt('m-2', 'bank:q-2'))
    expect(harness.store.snapshot.pendingCount).toBe(2)

    harness.goOnlineSilently()
    const result = await harness.store.flush()
    expect(result).toEqual({ sent: 2, dropped: 0, remaining: 0 })
    expect(harness.sentIds()).toEqual(['m-1', 'm-2'])
    // 回传的就是一条带幂等键的 attempt.submit 请求
    expect(harness.send.mock.calls[0]![0]).toMatchObject({
      method: 'attempt.submit',
      params: { questionId: 'bank:q-1', clientMutationId: 'm-1' }
    })
    expect(await harness.queue()).toEqual([])
    expect(harness.store.snapshot).toMatchObject({
      pendingCount: 0,
      syncing: false,
      lastSyncFailed: false
    })
    expect(harness.store.snapshot.lastSyncedAt).toBeTruthy()
    harness.stop()
  })

  it('在线时入队后立即自动回传，不必等到联网事件；回传进行中新入队的也会被带上', async () => {
    const harness = setup()
    harness.store.setIdentity(GUEST)
    // 只有第一条会挂起（等测试放行），之后的调用立即成功
    let release: () => void = () => {}
    harness.send.mockImplementation(() => {
      if (harness.send.mock.calls.length > 0) return Promise.resolve(undefined)
      return new Promise((resolve) => {
        release = () => resolve(undefined)
      })
    })
    harness.goOnlineSilently()
    await harness.store.enqueueAttempt(attempt('m-1'))
    // 入队即回传：服务端的替身已经收到第一条
    for (let round = 0; round < 30 && harness.send.mock.calls.length === 0; round += 1)
      await Promise.resolve()
    expect(harness.send).toHaveBeenCalledTimes(1)
    expect(harness.store.snapshot.syncing).toBe(true)
    // 第一条还没回传完，第二条入队
    await harness.store.enqueueAttempt(attempt('m-2'))
    release()
    await harness.store.flush()
    await settle()
    // 第二条也在这同一轮回传里发出去，不用等任何事件
    expect(harness.sentIds()).toEqual(['m-1', 'm-2'])
    expect(await harness.queue()).toEqual([])
    expect(harness.store.snapshot).toMatchObject({ pendingCount: 0, syncing: false })
    harness.stop()
  })

  it('幂等：同一个 clientMutationId 只会存一条，重复回传不会产生重复记录', async () => {
    const harness = setup()
    harness.store.setIdentity(GUEST)
    await harness.store.enqueueAttempt(attempt('m-1'))
    await harness.store.enqueueAttempt(attempt('m-1'))
    expect(harness.store.snapshot.pendingCount).toBe(1)
    harness.goOnlineSilently()
    await harness.store.flush()
    expect(harness.send).toHaveBeenCalledTimes(1)
    harness.stop()
  })

  it('断网时只入队不回传；恢复联网后自动回传', async () => {
    const harness = setup()
    harness.store.setIdentity(GUEST)
    await harness.store.enqueueAttempt(attempt('m-1'))
    await harness.store.flush()
    expect(harness.send).not.toHaveBeenCalled()
    expect(harness.store.snapshot).toMatchObject({ online: false, pendingCount: 1 })

    await harness.goOnline()
    expect(harness.send).toHaveBeenCalledTimes(1)
    expect(harness.store.snapshot).toMatchObject({ online: true, pendingCount: 0 })
    harness.stop()
  })

  it('网络失败：没发出去的留到下次，已成功的先移除，顺序不变', async () => {
    const harness = setup()
    harness.store.setIdentity(GUEST)
    await harness.store.enqueueAttempt(attempt('m-1'))
    await harness.store.enqueueAttempt(attempt('m-2'))
    await harness.store.enqueueAttempt(attempt('m-3'))
    harness.send.mockImplementation(async (request) => {
      if ((request.params as AttemptInput).clientMutationId === 'm-2')
        throw new TransportError('无法连接服务器，请检查网络或服务地址', 'network')
      return undefined
    })

    harness.goOnlineSilently()
    const first = await harness.store.flush()
    expect(first).toEqual({ sent: 1, dropped: 0, remaining: 2 })
    expect((await harness.queue()).map((item) => item.clientMutationId)).toEqual(['m-2', 'm-3'])
    expect(harness.store.snapshot.lastSyncFailed).toBe(true)

    // 网络恢复：剩下的按原顺序补齐。m-2 之前失败过一次，所以它的调用出现两次（第一次失败、重试成功）
    harness.send.mockImplementation(async () => undefined)
    harness.goOffline()
    await harness.goOnline()
    expect(harness.sentIds()).toEqual(['m-1', 'm-2', 'm-2', 'm-3'])
    expect(await harness.queue()).toEqual([])
    expect(harness.store.snapshot.lastSyncFailed).toBe(false)
    harness.stop()
  })

  it('服务端明确拒绝的记录（如题目已下架）放弃而不重试，不影响后面的记录', async () => {
    const harness = setup()
    harness.store.setIdentity(GUEST)
    await harness.store.enqueueAttempt(attempt('m-1'))
    await harness.store.enqueueAttempt(attempt('m-2'))
    await harness.store.enqueueAttempt(attempt('m-3'))
    harness.send.mockImplementation(async (request) => {
      if ((request.params as AttemptInput).clientMutationId === 'm-2')
        throw new TransportError('题目不存在或知识库已切换', 'business')
      return undefined
    })
    harness.goOnlineSilently()
    expect(await harness.store.flush()).toEqual({ sent: 2, dropped: 1, remaining: 0 })
    expect(await harness.queue()).toEqual([])
    expect(harness.store.snapshot.lastSyncFailed).toBe(false)
    harness.stop()
  })

  it('登录状态失效（重试后仍 401）属于可重试：记录保留', async () => {
    const harness = setup()
    harness.store.setIdentity(GUEST)
    await harness.store.enqueueAttempt(attempt('m-1'))
    harness.send.mockRejectedValue(new TransportError('未登录或登录已过期', 'unauthorized', 401))
    harness.goOnlineSilently()
    expect(await harness.store.flush()).toEqual({ sent: 0, dropped: 0, remaining: 1 })
    harness.stop()
  })

  it('网络一直不通时按退避自动重试，不依赖浏览器的联网事件；恢复后清空并停止重试', async () => {
    vi.useFakeTimers()
    try {
      const harness = setup({ online: true })
      harness.store.setIdentity(GUEST)
      // 路由器连着但没有外网：navigator.onLine 为 true，却发不出去
      harness.send.mockRejectedValue(
        new TransportError('无法连接服务器，请检查网络或服务地址', 'network')
      )
      await harness.store.enqueueAttempt(attempt('m-1'))
      await settle()
      expect(harness.store.snapshot).toMatchObject({
        online: true,
        pendingCount: 1,
        lastSyncFailed: true
      })
      expect(harness.send).toHaveBeenCalledTimes(1)

      // 5 秒后第一次重试，10 秒后第二次
      await vi.advanceTimersByTimeAsync(4999)
      expect(harness.send).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1)
      await settle()
      expect(harness.send).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(9999)
      expect(harness.send).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(1)
      await settle()
      expect(harness.send).toHaveBeenCalledTimes(3)

      // 网络恢复：下一次重试把记录回传，之后不再重试
      harness.send.mockImplementation(async () => undefined)
      await vi.advanceTimersByTimeAsync(20_000)
      await settle()
      expect(await harness.queue()).toEqual([])
      expect(harness.store.snapshot).toMatchObject({ pendingCount: 0, lastSyncFailed: false })
      const settledCalls = harness.send.mock.calls.length
      await vi.advanceTimersByTimeAsync(5 * 60_000)
      expect(harness.send.mock.calls.length).toBe(settledCalls)
      harness.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('并发的回传请求共用同一次执行', async () => {
    const harness = setup()
    harness.store.setIdentity(GUEST)
    await harness.store.enqueueAttempt(attempt('m-1'))
    let release: () => void = () => {}
    harness.send.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = () => resolve(undefined)
        })
    )
    harness.goOnlineSilently()
    const first = harness.store.flush()
    const second = harness.store.flush()
    expect(harness.store.snapshot.syncing).toBe(true)
    expect(first).toBe(second)
    for (let round = 0; round < 30 && harness.send.mock.calls.length === 0; round += 1)
      await Promise.resolve()
    expect(harness.send).toHaveBeenCalledTimes(1)
    release()
    await first
    await settle()
    expect(harness.send).toHaveBeenCalledTimes(1)
    expect(harness.store.snapshot.syncing).toBe(false)
    harness.stop()
  })

  it('积压超过 30 天的作答不再补传', async () => {
    let clock = new Date('2026-12-14T10:00:00.000Z')
    const storage = createMemoryStorage()
    const send = vi.fn(async () => undefined)
    let online = false
    const store = new OfflineStore({ storage, send, now: () => clock, isOnline: () => online })
    store.setIdentity(GUEST)
    await store.enqueueAttempt(attempt('old'))
    clock = new Date('2027-01-16T10:00:00.000Z')
    await store.enqueueAttempt(attempt('fresh'))
    online = true
    expect(await store.flush()).toEqual({ sent: 1, dropped: 1, remaining: 0 })
    expect(send).toHaveBeenCalledTimes(1)
  })
})

describe('OfflineStore：记录归属与身份', () => {
  it('还不知道当前身份时一条都不回传', async () => {
    const harness = setup()
    await harness.storage.set('queue', 'm-1', {
      clientMutationId: 'm-1',
      request: { method: 'attempt.submit', params: attempt('m-1') },
      queuedAt: '2026-12-14T10:00:00.000Z',
      sequence: 1,
      ownerUserId: GUEST.userId
    } satisfies PendingMutation)
    harness.goOnlineSilently()
    expect(await harness.store.flush()).toEqual({ sent: 0, dropped: 0, remaining: 1 })
    harness.store.setIdentity(GUEST)
    await harness.store.flush()
    expect(harness.send).toHaveBeenCalledTimes(1)
    harness.stop()
  })

  it('属于别的身份的记录不回传：换了账号后不能把别人的离线作答记到当前账号上', async () => {
    const harness = setup()
    harness.store.setIdentity(ALICE)
    await harness.store.enqueueAttempt(attempt('alice-1'))
    // 退出登录 → 另一个访客：Alice 的记录原样留着，不回传给新访客
    harness.emitSession({ identity: null, reason: 'sign-out' })
    harness.emitSession({ identity: BOB, reason: 'guest-created' })
    harness.goOnlineSilently()
    await harness.store.flush()
    expect(harness.send).not.toHaveBeenCalled()
    expect(
      (await harness.queue()).map((item) => [item.clientMutationId, item.ownerUserId])
    ).toEqual([['alice-1', ALICE.userId]])
    // Alice 再登录：她的记录才回传
    harness.emitSession({ identity: ALICE, reason: 'sign-in' })
    await settle()
    await harness.store.flush()
    expect(harness.send).toHaveBeenCalledTimes(1)
    expect(await harness.queue()).toEqual([])
    harness.stop()
  })

  it('访客登录后，访客期间没回传的离线作答归入登录的账号', async () => {
    const harness = setup()
    harness.store.setIdentity(GUEST)
    await harness.store.enqueueAttempt(attempt('guest-1'))
    // 还没联网就登录了：记录的归属随学习数据一起并入账号
    harness.emitSession({ identity: ALICE, reason: 'sign-in' })
    await settle()
    harness.goOnlineSilently()
    await harness.store.flush()
    expect(harness.send).toHaveBeenCalledTimes(1)
    expect(await harness.queue()).toEqual([])
    harness.stop()
  })
})

describe('OfflineStore：断网图片缓存', () => {
  it('题包图片预取到本地；断网时用缓存的图片顶替服务端地址，联网时不介入', async () => {
    const png = new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' })
    const fetchImpl = vi.fn(async () => new Response(png, { status: 200 }))
    const storage = createMemoryStorage()
    let online = true
    const store = new OfflineStore({
      storage,
      send: async () => undefined,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      isOnline: () => online
    })
    const network = new EventTarget()
    const stop = store.start({} as WorkbenchTransport, network)
    await store.savePack(
      packOf('pack-a', [
        { url: '/api/assets?sourceFilePath=xingce%2Fq.md&assetPath=assets%2Fa.png' }
      ])
    )

    // 相对地址原样去取；只有一张图
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(String((fetchImpl.mock.calls[0] as unknown[])[0])).toBe(
      '/api/assets?sourceFilePath=xingce%2Fq.md&assetPath=assets%2Fa.png'
    )
    // 联网时不介入：传输层照常给服务端地址
    const remote =
      'http://server.test:8787/api/assets?sourceFilePath=xingce%2Fq.md&assetPath=assets%2Fa.png'
    expect(store.cachedAssetUrl(remote)).toBeUndefined()
    online = false
    network.dispatchEvent(new Event('offline'))
    const local = store.cachedAssetUrl(remote)
    expect(local).toMatch(/^blob:/)
    // 没缓存的图片没有替代地址
    expect(
      store.cachedAssetUrl(
        'http://server.test:8787/api/assets?sourceFilePath=other.md&assetPath=b.png'
      )
    ).toBeUndefined()
    stop()
  })

  it('题目里写的地址与题包清单里的地址写法不同（../、中文、查询串）时，断网仍能对上同一张缓存图', async () => {
    const png = new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' })
    const storage = createMemoryStorage()
    let online = true
    const store = new OfflineStore({
      storage,
      send: async () => undefined,
      fetchImpl: vi.fn(async () => new Response(png, { status: 200 })) as unknown as typeof fetch,
      isOnline: () => online
    })
    // 题包清单：服务端按题目文档里的原样引用拼出的地址（../attachments/图 2.png）
    await store.savePack(
      packOf('pack-a', [
        {
          url: '/api/assets?sourceFilePath=xingce%2Fq.md&assetPath=..%2Fattachments%2F%E5%9B%BE%202.png'
        }
      ])
    )
    online = false
    // 题目渲染时给出的地址：同一张图，但中文与空格被 Markdown 渲染器再编码了一层，还带着查询串与锚点
    const rendered = (suffix: string): string =>
      `http://server.test:8787/api/assets?sourceFilePath=xingce%2Fq.md&assetPath=..%2Fattachments%2F%25E5%259B%25BE%25202.png${suffix}`
    expect(store.cachedAssetUrl(rendered(''))).toMatch(/^blob:/)
    expect(store.cachedAssetUrl(rendered('%3Fv%3D3%23anchor'))).toMatch(/^blob:/)
    online = true
    expect(store.cachedAssetUrl(rendered(''))).toBeUndefined()
    expect(store.cachedAssetUrl(rendered(''), true)).toMatch(/^blob:/)
    // 换一张图，或者越出题库目录的地址，对不上缓存
    expect(
      store.cachedAssetUrl(
        'http://server.test:8787/api/assets?sourceFilePath=xingce%2Fq.md&assetPath=..%2F..%2Foutside%2Fa.png',
        true
      )
    ).toBeUndefined()
    expect(
      store.cachedAssetUrl(
        'http://server.test:8787/api/assets?sourceFilePath=xingce%2Fq.md&assetPath=..%2Fattachments%2Fb.png',
        true
      )
    ).toBeUndefined()
  })

  it('预取失败的图片跳过，不算错误；已经缓存的图片不重复预取', async () => {
    const missing = vi.fn(async () => new Response('missing', { status: 404 }))
    const storage = createMemoryStorage()
    const failing = new OfflineStore({
      storage,
      send: async () => undefined,
      fetchImpl: missing as unknown as typeof fetch,
      isOnline: () => false
    })
    await expect(
      failing.cachePackAssets(packOf('pack-a', [{ url: '/api/assets?assetPath=a.png' }]))
    ).resolves.toBe(0)
    expect(await storage.entries('assets')).toEqual([])

    const png = new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' })
    const fetchImpl = vi.fn(async () => new Response(png, { status: 200 }))
    const store = new OfflineStore({
      storage,
      send: async () => undefined,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      isOnline: () => false
    })
    await store.savePack(packOf('pack-a', [{ url: '/api/assets?assetPath=a.png' }]))
    expect(
      await store.cachePackAssets(packOf('pack-a', [{ url: '/api/assets?assetPath=a.png' }]))
    ).toBe(0)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(await storage.entries('assets')).toHaveLength(1)
  })

  it('侧边栏账号同步状态按在线与待同步计数区分展示，不再静态写「同步中」', () => {
    expect(formatSignedInSyncStatus(true, 0)).toBe('已登录 · 云端已同步')
    expect(formatSignedInSyncStatus(true, null)).toBe('已登录 · 检查本地队列中')
    expect(formatSignedInSyncStatus(true, 3)).toBe('已登录 · 待同步 3 条')
    expect(formatSignedInSyncStatus(false, 0)).toBe('已登录 · 当前离线')
    expect(formatSignedInSyncStatus(false, 2)).toBe('已登录 · 离线待同步 2 条')
  })
})

describe('OfflineStore：断网冷启动、每身份计数与多标签页广播', () => {
  it('断网重启后从 meta 恢复上次确认的身份，作答可正常入队且联网后补传', async () => {
    const sharedStorage = createMemoryStorage()
    const network1 = new EventTarget()
    const store1 = new OfflineStore({
      storage: sharedStorage,
      send: async () => undefined,
      isOnline: () => true
    })
    const stop1 = store1.start({} as WorkbenchTransport, network1)
    store1.setIdentity(GUEST)
    await settle()
    stop1()

    // 模拟断网冷启动重新打开页面：未收到 setIdentity 时从 meta 恢复归属
    let online = false
    const send2 = vi.fn(async () => undefined)
    const network2 = new EventTarget()
    const store2 = new OfflineStore({
      storage: sharedStorage,
      send: send2,
      isOnline: () => online
    })
    const stop2 = store2.start({} as WorkbenchTransport, network2)
    await store2.enqueueAttempt(attempt('cold-boot-1'))
    expect(store2.snapshot.pendingCount).toBe(1)

    online = true
    network2.dispatchEvent(new Event('online'))
    await settle()
    await store2.flush()
    expect(send2).toHaveBeenCalledTimes(1)
    expect(store2.snapshot.pendingCount).toBe(0)
    stop2()
  })

  it('已收到明确 setIdentity 时，异步恢复的旧身份不会覆盖新身份；显式退出登录会清除记忆身份', async () => {
    const sharedStorage = createMemoryStorage()
    const store1 = new OfflineStore({
      storage: sharedStorage,
      send: async () => undefined,
      isOnline: () => true
    })
    const listeners: Array<(event: SessionChangeEvent) => void> = []
    const stop1 = store1.start(
      {
        account: {
          onSessionChanged: (listener: (event: SessionChangeEvent) => void) => {
            listeners.push(listener)
            return () => {}
          }
        }
      } as unknown as WorkbenchTransport,
      new EventTarget()
    )
    store1.setIdentity(GUEST)
    await settle()
    // 在线下退出登录后重启：即使离线也不会恢复旧身份
    for (const listener of listeners) listener({ identity: null, reason: 'sign-out' })
    await settle()
    stop1()

    const store2 = new OfflineStore({
      storage: sharedStorage,
      send: async () => undefined,
      isOnline: () => false
    })
    const stop2 = store2.start({} as WorkbenchTransport, new EventTarget())
    await expect(store2.enqueueAttempt(attempt('after-signout'))).rejects.toThrow(
      '还没有确定当前身份'
    )
    stop2()
  })

  it('pendingCount 只统计当前登录身份的待传记录，不把别人的队列显示给当前账号', async () => {
    const harness = setup()
    harness.store.setIdentity(ALICE)
    await harness.store.enqueueAttempt(attempt('alice-only'))
    expect(harness.store.snapshot.pendingCount).toBe(1)

    harness.emitSession({ identity: null, reason: 'sign-out' })
    harness.emitSession({ identity: BOB, reason: 'guest-created' })
    await settle()
    expect(harness.store.snapshot.pendingCount).toBe(0)

    harness.emitSession({ identity: ALICE, reason: 'sign-in' })
    await settle()
    expect(harness.store.snapshot.pendingCount).toBe(1)
    harness.stop()
  })

  it('同源多标签页通过 BroadcastChannel 同步 pendingCount', async () => {
    const peers = new Set<{ onmessage: ((event: MessageEvent) => void) | null }>()
    class MockBroadcastChannel {
      onmessage: ((event: MessageEvent) => void) | null = null
      constructor(readonly name: string) {
        peers.add(this)
      }
      postMessage(data: unknown): void {
        for (const peer of peers) {
          if (peer !== this) peer.onmessage?.({ data } as MessageEvent)
        }
      }
      close(): void {
        peers.delete(this)
      }
    }
    vi.stubGlobal('BroadcastChannel', MockBroadcastChannel)

    const sharedStorage = createMemoryStorage()
    const tab1 = new OfflineStore({
      storage: sharedStorage,
      send: async () => undefined,
      isOnline: () => false
    })
    const tab2 = new OfflineStore({
      storage: sharedStorage,
      send: async () => undefined,
      isOnline: () => false
    })
    const stop1 = tab1.start({} as WorkbenchTransport, new EventTarget())
    const stop2 = tab2.start({} as WorkbenchTransport, new EventTarget())
    tab1.setIdentity(GUEST)
    tab2.setIdentity(GUEST)
    await settle()

    await tab1.enqueueAttempt(attempt('tab-1-q'))
    await settle()
    expect(tab1.snapshot.pendingCount).toBe(1)
    expect(tab2.snapshot.pendingCount).toBe(1)

    stop1()
    stop2()
  })

  it('commitOfflinePracticeAttempt 落库失败时不推进本地进度，重试成功后才推进并按末题清理', async () => {
    const savedSnapshots: OfflineProgressSnapshot[] = []
    let cleared = 0
    let shouldFail = true

    await expect(
      commitOfflinePracticeAttempt({
        attempt: attempt('m-retry-1'),
        index: 0,
        questionCount: 2,
        outcomes: [],
        correct: true,
        persistAttempt: async () => {
          if (shouldFail) throw new Error('IndexedDB 配额不足')
        },
        saveProgress: (snapshot) => savedSnapshots.push(snapshot),
        clearProgress: () => {
          cleared += 1
        },
        now: () => 1_700_000_000_000
      })
    ).rejects.toThrow('IndexedDB 配额不足')

    // 失败时绝不能提前写入下一题进度或清空断点
    expect(savedSnapshots).toEqual([])
    expect(cleared).toBe(0)

    // 重试成功：推进到下一题
    shouldFail = false
    const outcomesAfterFirst = await commitOfflinePracticeAttempt({
      attempt: attempt('m-retry-1'),
      index: 0,
      questionCount: 2,
      outcomes: [],
      correct: true,
      persistAttempt: async () => undefined,
      saveProgress: (snapshot) => savedSnapshots.push(snapshot),
      clearProgress: () => {
        cleared += 1
      },
      now: () => 1_700_000_001_000
    })
    expect(outcomesAfterFirst).toEqual([{ questionId: 'bank:q-1', correct: true }])
    expect(savedSnapshots).toEqual([
      {
        index: 1,
        outcomes: [{ questionId: 'bank:q-1', correct: true }],
        updatedAt: 1_700_000_001_000
      }
    ])
    expect(cleared).toBe(0)

    // 最后一题成功：清空断点
    const outcomesAfterLast = await commitOfflinePracticeAttempt({
      attempt: attempt('m-retry-2'),
      index: 1,
      questionCount: 2,
      outcomes: outcomesAfterFirst,
      correct: false,
      persistAttempt: async () => undefined,
      saveProgress: (snapshot) => savedSnapshots.push(snapshot),
      clearProgress: () => {
        cleared += 1
      }
    })
    expect(outcomesAfterLast).toHaveLength(2)
    expect(cleared).toBe(1)
  })
})
