// 账号状态仓库单测：启动竞态（me 与离线存储并行完成）、断网冷启动身份兜底与恢复联网重验证
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createMemoryStorage, OfflineStore } from '../src/renderer/src/services/offline-store'
import { TransportError } from '../src/renderer/src/transport/http-transport'
import type { SessionChangeEvent, WorkbenchTransport } from '../src/renderer/src/transport/types'
import type { AuthIdentity } from '../src/shared/server-protocol'

const CACHED_USER: AuthIdentity = {
  userId: 'user-cached',
  kind: 'user',
  email: 'cached@example.com',
  createdAt: '2026-12-15T00:00:00.000Z'
}

const SERVER_AI = {
  mode: 'managed' as const,
  keySource: 'platform' as const,
  dailyLimit: 20,
  usedToday: 0
}

afterEach(() => {
  vi.resetModules()
  vi.clearAllMocks()
  vi.unstubAllGlobals()
})

describe('useAuthStore 启动竞态与断网冷启动兜底', () => {
  it('account.me() 先于 startOfflineStore() 完成时，initialize() 仍会把身份同步给离线存储', async () => {
    vi.resetModules()
    const storage = createMemoryStorage()
    const offlineStore = new OfflineStore({
      storage,
      send: async () => undefined,
      isOnline: () => true
    })
    let releaseStart: (value: OfflineStore) => void = () => {}
    const delayedStart = new Promise<OfflineStore>((resolve) => {
      releaseStart = resolve
    })

    vi.doMock('../src/renderer/src/services/offline-store-client', () => ({
      startOfflineStore: () => delayedStart,
      getOfflineStore: () => undefined
    }))

    const { setTransport } = await import('../src/renderer/src/transport')
    const transport = {
      platform: 'web',
      capabilities: { accountSync: true, offlinePacks: true },
      account: {
        me: vi.fn(async () => ({
          identity: CACHED_USER,
          expiresAt: '2027-01-15T00:00:00.000Z',
          ai: SERVER_AI,
          hasRecoveryCode: false
        })),
        onSessionChanged: (_listener: (event: SessionChangeEvent) => void) => () => {}
      }
    } as unknown as WorkbenchTransport
    setTransport(transport)

    const { useAuthStore } = await import('../src/renderer/src/services/auth-store')
    const initPromise = useAuthStore.getState().initialize()
    for (let i = 0; i < 10; i += 1) await Promise.resolve()
    releaseStart(offlineStore)
    await initPromise

    await offlineStore.enqueueAttempt({
      questionId: 'bank:q-1',
      answer: ['A'],
      durationSeconds: 3,
      mode: 'practice',
      clientMutationId: 'race-m-1'
    })
    const entries = await offlineStore.pending()
    expect(entries).toHaveLength(1)
    expect(entries[0]!.ownerUserId).toBe(CACHED_USER.userId)
  })

  it('断网冷启动 me() 失败时，回落到 peekCachedIdentity 并允许离线入队；恢复联网后重验证', async () => {
    vi.resetModules()
    const listeners = new Map<string, Array<() => void>>()
    vi.stubGlobal('window', {
      addEventListener: (event: string, listener: () => void) => {
        const list = listeners.get(event) ?? []
        list.push(listener)
        listeners.set(event, list)
      }
    })

    const storage = createMemoryStorage()
    const offlineStore = new OfflineStore({
      storage,
      send: async () => undefined,
      isOnline: () => false
    })
    vi.doMock('../src/renderer/src/services/offline-store-client', () => ({
      startOfflineStore: async () => offlineStore,
      getOfflineStore: () => offlineStore
    }))

    const me = vi
      .fn()
      .mockRejectedValueOnce(new TransportError('无法连接服务器', 'network'))
      .mockResolvedValueOnce({
        identity: CACHED_USER,
        expiresAt: '2027-01-15T00:00:00.000Z',
        ai: SERVER_AI,
        hasRecoveryCode: true
      })

    const { setTransport } = await import('../src/renderer/src/transport')
    const transport = {
      platform: 'web',
      capabilities: { accountSync: true, offlinePacks: true },
      account: {
        me,
        peekCachedIdentity: vi.fn(async () => CACHED_USER),
        onSessionChanged: () => () => {}
      }
    } as unknown as WorkbenchTransport
    setTransport(transport)

    const { useAuthStore } = await import('../src/renderer/src/services/auth-store')
    await useAuthStore.getState().initialize()
    expect(useAuthStore.getState().identity).toEqual(CACHED_USER)
    expect(useAuthStore.getState().ai).toBeNull()

    await offlineStore.enqueueAttempt({
      questionId: 'bank:q-2',
      answer: ['B'],
      durationSeconds: 4,
      mode: 'practice',
      clientMutationId: 'cold-m-1'
    })
    expect((await offlineStore.pending()).map((item) => item.ownerUserId)).toEqual([
      CACHED_USER.userId
    ])

    for (const listener of listeners.get('online') ?? []) listener()
    for (let i = 0; i < 20; i += 1) await Promise.resolve()
    expect(me).toHaveBeenCalledTimes(2)
    expect(useAuthStore.getState().ai).toEqual(SERVER_AI)
    expect(useAuthStore.getState().hasRecoveryCode).toBe(true)
  })
})
