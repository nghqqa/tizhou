import type { AttemptInput, WorkbenchRequest } from '@shared/contracts'
import type { AuthIdentity, OfflinePack } from '@shared/server-protocol'
import type { SessionChangeEvent, WorkbenchTransport } from '../transport/types'
import { setAssetUrlOverride, TransportError } from '../transport/http-transport'

/** 离线数据分四仓：题包、待同步的作答、题包里的图片、内部计数 */
export type OfflineStoreName = 'packs' | 'queue' | 'assets' | 'meta'

/** 离线存储的最小键值接口：生产环境是 IndexedDB，单测用内存实现 */
export interface OfflineKeyValueStorage {
  get<T = unknown>(store: OfflineStoreName, key: string): Promise<T | undefined>
  set(store: OfflineStoreName, key: string, value: unknown): Promise<void>
  delete(store: OfflineStoreName, key: string): Promise<void>
  entries<T = unknown>(store: OfflineStoreName): Promise<Array<[string, T]>>
  /** 单事务原子自增入队序号并写入作答（避免多标签页并发入队产生重复序号或覆盖） */
  enqueueMutationAtomic?(
    mutationId: string,
    build: (sequence: number) => PendingMutation
  ): Promise<boolean>
}

/** 已缓存的题包 */
export interface SavedPack {
  pack: OfflinePack
  savedAt: string
  /** 所属用户 ID：登出或切号时隔离其他账号的离线题包 */
  ownerUserId?: string
}

/** 断网期间积压、等待回传的一条作答 */
export interface PendingMutation {
  clientMutationId: string
  request: Extract<WorkbenchRequest, { method: 'attempt.submit' }>
  queuedAt: string
  /** 入队序号：同一毫秒内入队的记录也要分出先后，而 IndexedDB 只按主键字典序返回 */
  sequence: number
  /** 创建这条记录时的身份：回传时只认它，或认它后来并入的账号 */
  ownerUserId: string
}

export interface FlushResult {
  /** 已回传并被服务端接受的条数 */
  sent: number
  /** 服务端明确拒绝（如题目已下架）而放弃的条数 */
  dropped: number
  /** 仍留在队列里的条数（网络没通，或属于别的身份） */
  remaining: number
}

export interface OfflineSnapshot {
  online: boolean
  syncing: boolean
  pendingCount: number
  /** 最近一次成功回传的时间 */
  lastSyncedAt?: string
  /** 最近一次回传因为网络问题没完成 */
  lastSyncFailed: boolean
}

/** 积压记录最多保留 30 天：太久之前的作答再补传也没有复习价值 */
const MUTATION_RETENTION_MS = 30 * 86_400_000
/** 网络没通时的自动重试间隔：5 秒起步，逐次翻倍，最长 1 分钟 */
const RETRY_BASE_DELAY_MS = 5000
const RETRY_MAX_DELAY_MS = 60_000
/** 本地图片缓存上限：超出后不再预取新图片，已缓存的照常可用 */
const MAX_ASSET_CACHE_BYTES = 80 * 1024 * 1024

// ---- IndexedDB 实现 ----

const DATABASE_NAME = 'tizhou-offline'
const DATABASE_VERSION = 1
const STORE_NAMES: readonly OfflineStoreName[] = ['packs', 'queue', 'assets', 'meta']
/** 入队序号计数器在 meta 仓里的键 */
const SEQUENCE_KEY = 'mutation-sequence'
/** 上次确认过的会话身份在 meta 仓里的键：用于断网冷启动时恢复归属，不作为登录凭据 */
const LAST_IDENTITY_KEY = 'last-identity'
/** 同源多标签页同步待传计数的广播频道 */
const SYNC_CHANNEL_NAME = 'tizhou-offline-sync'

function isAuthIdentity(value: unknown): value is AuthIdentity {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as Record<string, unknown>
  return (
    typeof candidate.userId === 'string' &&
    (candidate.kind === 'guest' || candidate.kind === 'user')
  )
}

/** 按入队先后排序；旧版本存的记录没有序号，退回按时间排 */
function byQueueOrder(left: PendingMutation, right: PendingMutation): number {
  return (left.sequence ?? 0) - (right.sequence ?? 0) || left.queuedAt.localeCompare(right.queuedAt)
}

/** 打开（或升级）离线数据库。浏览器不支持 IndexedDB 或存储被禁用时拒绝，调用方据此提示「离线题包不可用」 */
export function openIndexedDbStorage(
  indexedDB: IDBFactory = globalThis.indexedDB
): OfflineKeyValueStorage {
  let opening: Promise<IDBDatabase> | null = null
  const open = (): Promise<IDBDatabase> => {
    if (!opening) {
      opening = new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION)
        request.onupgradeneeded = () => {
          for (const name of STORE_NAMES) {
            if (!request.result.objectStoreNames.contains(name))
              request.result.createObjectStore(name)
          }
        }
        request.onsuccess = () => {
          const database = request.result
          // 别的标签页要升级版本或连接意外关闭时主动让路并清空 opening，避免后续请求永久挂死在已关闭连接上
          database.onversionchange = () => {
            database.close()
            opening = null
          }
          database.onclose = () => {
            opening = null
          }
          resolve(database)
        }
        request.onerror = () => reject(request.error ?? new Error('无法打开离线存储'))
        request.onblocked = () => reject(new Error('离线存储正被其他标签页占用'))
      }).catch((error: unknown) => {
        // 失败后不缓存：下次访问时重新尝试打开
        opening = null
        throw error
      })
    }
    return opening
  }
  const run = async <T>(
    store: OfflineStoreName,
    mode: IDBTransactionMode,
    operation: (objectStore: IDBObjectStore) => IDBRequest | void
  ): Promise<T> => {
    const database = await open()
    return new Promise<T>((resolve, reject) => {
      const transaction = database.transaction(store, mode)
      const request = operation(transaction.objectStore(store))
      transaction.oncomplete = () => resolve((request as IDBRequest<T> | undefined)?.result as T)
      transaction.onabort = () => reject(transaction.error ?? new Error('离线存储写入被中止'))
      transaction.onerror = () => reject(transaction.error ?? new Error('离线存储操作失败'))
    })
  }
  const storage: OfflineKeyValueStorage = {
    get: <T>(store: OfflineStoreName, key: string) =>
      run<T>(store, 'readonly', (objectStore) => objectStore.get(key)),
    set: (store: OfflineStoreName, key: string, value: unknown) =>
      run<void>(store, 'readwrite', (objectStore) => {
        objectStore.put(value, key)
      }),
    delete: (store: OfflineStoreName, key: string) =>
      run<void>(store, 'readwrite', (objectStore) => {
        objectStore.delete(key)
      }),
    entries: async <T>(store: OfflineStoreName): Promise<Array<[string, T]>> => {
      const database = await open()
      return new Promise<Array<[string, T]>>((resolve, reject) => {
        const transaction = database.transaction(store, 'readonly')
        const objectStore = transaction.objectStore(store)
        const keys = objectStore.getAllKeys()
        const values = objectStore.getAll()
        transaction.oncomplete = () => {
          const keyList = (keys.result as IDBValidKey[]).map(String)
          const valueList = values.result as T[]
          resolve(keyList.map((key, index) => [key, valueList[index]!] as [string, T]))
        }
        transaction.onerror = () => reject(transaction.error ?? new Error('离线存储读取失败'))
        transaction.onabort = () => reject(transaction.error ?? new Error('离线存储读取被中止'))
      })
    },
    enqueueMutationAtomic: async (mutationId, build) => {
      const database = await open()
      return new Promise<boolean>((resolve, reject) => {
        const transaction = database.transaction(['meta', 'queue'], 'readwrite')
        const metaStore = transaction.objectStore('meta')
        const queueStore = transaction.objectStore('queue')
        let inserted = false
        const existingReq = queueStore.get(mutationId)
        existingReq.onsuccess = () => {
          if (existingReq.result !== undefined) return
          const seqReq = metaStore.get(SEQUENCE_KEY)
          seqReq.onsuccess = () => {
            const nextSeq = Number(seqReq.result ?? 0) + 1
            metaStore.put(nextSeq, SEQUENCE_KEY)
            queueStore.put(build(nextSeq), mutationId)
            inserted = true
          }
        }
        transaction.oncomplete = () => resolve(inserted)
        transaction.onabort = () => reject(transaction.error ?? new Error('离线存储写入被中止'))
        transaction.onerror = () => reject(transaction.error ?? new Error('离线存储操作失败'))
      })
    }
  }
  return storage
}

/** 单测与不支持 IndexedDB 的环境使用的内存实现 */
export function createMemoryStorage(): OfflineKeyValueStorage {
  const data = new Map<OfflineStoreName, Map<string, unknown>>()
  const bucket = (store: OfflineStoreName): Map<string, unknown> => {
    let current = data.get(store)
    if (!current) {
      current = new Map()
      data.set(store, current)
    }
    return current
  }
  const storage: OfflineKeyValueStorage = {
    get: async <T>(store: OfflineStoreName, key: string) => bucket(store).get(key) as T | undefined,
    set: async (store: OfflineStoreName, key: string, value: unknown) => {
      bucket(store).set(key, structuredClone(value))
    },
    delete: async (store: OfflineStoreName, key: string) => {
      bucket(store).delete(key)
    },
    entries: async <T>(store: OfflineStoreName) =>
      [...bucket(store).entries()] as Array<[string, T]>
  }
  return storage
}

// ---- 离线存储服务 ----

export interface OfflineStoreOptions {
  storage: OfflineKeyValueStorage
  /** 回传一条积压的作答；拒绝时抛出的错误决定这条记录是重试还是放弃 */
  send: (request: PendingMutation['request']) => Promise<unknown>
  /** 题包图片的绝对地址：把题包里的相对地址拼成可请求的地址 */
  resolveAsset?: (relativeUrl: string) => string
  fetchImpl?: typeof fetch
  isOnline?: () => boolean
  now?: () => Date
}

/** 网络没通（或响应不完整）才值得重试；服务端明确拒绝的记录重试多少次都一样 */
function shouldRetry(error: unknown): boolean {
  if (!(error instanceof TransportError)) return false
  return error.kind === 'network' || error.kind === 'protocol' || error.kind === 'unauthorized'
}

/** 附件在题库内的相对路径，也就是 asset-manifest.json 的键，图片缓存按它存取。
 *  归一化口径与服务端 resolveVaultAssetPath 一致：题包清单里的地址是归一化后拼出来的，
 *  而题目里写的地址是文档里的原样，可能带 ../ 与 ?查询串，中文和空格还会被 Markdown 渲染器再编码一层。
 *  按「路径 + 查询串」比对这些地址会对不上，断网时文件名带中文的图就找不到缓存。
 *  服务端模块不能被渲染层引用，所以这里按同一规则另写一份；不是附件地址时原样返回 */
function assetCacheKey(url: string): string {
  try {
    const parsed = new URL(url, 'http://tizhou.invalid')
    const source = parsed.searchParams.get('sourceFilePath')
    const raw = parsed.searchParams.get('assetPath')
    if (!source || !raw) return url
    // 与服务端一致：先截掉查询串与锚点，再做一次百分号解码（searchParams.get 已经解码过一层）
    let assetPath: string
    try {
      assetPath = decodeURIComponent(raw.split(/[?#]/, 1)[0] ?? '')
    } catch {
      return url
    }
    const stack = source.replace(/\\/g, '/').split('/').filter(Boolean)
    // 来源是文件：去掉文件名，剩下它所在的目录
    stack.pop()
    for (const segment of assetPath.replace(/\\/g, '/').split('/')) {
      if (!segment || segment === '.') continue
      if (segment === '..') {
        if (stack.length === 0) return url
        stack.pop()
        continue
      }
      stack.push(segment)
    }
    return stack.length > 0 ? stack.join('/') : url
  } catch {
    return url
  }
}

export class OfflineStore {
  private readonly listeners = new Set<(snapshot: OfflineSnapshot) => void>()
  /** 已缓存图片的 Blob 与按需创建的 ObjectURL，避免启动时一次性创建大量永久对象地址 */
  private readonly assetBlobs = new Map<string, Blob>()
  private readonly assetSizes = new Map<string, number>()
  private readonly objectUrls = new Map<string, string>()
  private readonly storage: OfflineKeyValueStorage
  private readonly send: (request: PendingMutation['request']) => Promise<unknown>
  private readonly fetchAsset: typeof fetch
  private readonly clock: () => Date
  private readonly isOnline: () => boolean
  private readonly resolveAsset: ((relativeUrl: string) => string) | undefined
  private identity: AuthIdentity | null = null
  private identityAssigned = false
  private identityEpoch = 0
  private restoringIdentity: Promise<void> = Promise.resolve()
  /** 串行化会话变更对应的本地存储迁移/清理（不包裹 flush，防止死锁） */
  private sessionMigration: Promise<void> = Promise.resolve()
  private syncChannel: BroadcastChannel | null = null
  private readonly instanceId = Math.random().toString(36).slice(2)
  private syncing: Promise<FlushResult> | null = null
  /** 回传进行期间新入队的记录数：大于零时这一轮回传结束前要再跑一轮 */
  private enqueuedDuringFlush = 0
  /** 网络问题导致这一轮没回传完：需要安排自动重试 */
  private retryNeeded = false
  private retryTimer: ReturnType<typeof setTimeout> | undefined
  private retryAttempt = 0
  private pendingCount = 0
  private lastSyncedAt: string | undefined
  private lastSyncFailed = false
  private cachedAssetBytes = 0
  /** 以前缓存的图片读回内存的进度：start() 之后才有意义 */
  private restoringAssets: Promise<void> = Promise.resolve()

  constructor(options: OfflineStoreOptions) {
    this.storage = options.storage
    this.send = options.send
    this.fetchAsset = options.fetchImpl ?? ((input, init) => fetch(input, init))
    this.clock = options.now ?? (() => new Date())
    this.isOnline = options.isOnline ?? (() => true)
    this.resolveAsset = options.resolveAsset
  }

  /** 是否在线：每次都实时查询，不缓存。浏览器的 online / offline 事件只用来触发回传与刷新界面，
   *  真正决定「发不发」的是当下的网络状态，漏掉事件也不会误判 */
  private get online(): boolean {
    return this.isOnline()
  }

  get snapshot(): OfflineSnapshot {
    return {
      online: this.online,
      syncing: this.syncing !== null,
      pendingCount: this.pendingCount,
      lastSyncedAt: this.lastSyncedAt,
      lastSyncFailed: this.lastSyncFailed
    }
  }

  /** 以前缓存的图片是否已经读回内存。断网打开题包前等它完成，题目里的图才解析得到本地地址 */
  get assetsRestored(): Promise<void> {
    return this.restoringAssets
  }

  subscribe(listener: (snapshot: OfflineSnapshot) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** 接上传输层与浏览器网络状态：之后联网、换身份时自动回传。返回停止函数 */
  start(transport: WorkbenchTransport, target: EventTarget = window): () => void {
    // 断网时题干与选项里的图片改用本地缓存；联网时不介入，仍走可被浏览器缓存的 HTTP 地址
    setAssetUrlOverride((remoteUrl) => this.cachedAssetUrl(remoteUrl))
    const account = transport.account
    const offSession = account?.onSessionChanged((event) => {
      const previousIdentity =
        event.previousIdentity !== undefined ? event.previousIdentity : this.identity
      // 同步切换当前身份视图，确保紧接着调用 flush() 时绝不会把旧账号的离线记录发给新身份
      this.identityAssigned = true
      const epoch = (this.identityEpoch += 1)
      this.identity = event.identity
      const task = this.sessionMigration
        .then(() => this.handleSessionData(event, previousIdentity, epoch))
        .catch(() => {})
      this.sessionMigration = task
      void task.then(() => this.refreshPendingCount()).then(() => this.flush())
    })
    const handleOnline = (): void => {
      // 网络状态是实时查询的，事件只负责触发回传与刷新界面
      this.emit()
      void this.flush()
    }
    const handleOffline = (): void => this.emit()
    target.addEventListener('online', handleOnline)
    target.addEventListener('offline', handleOffline)
    this.restoringIdentity = this.restoreLastIdentity()
    this.restoringAssets = this.restoreAssets()
    this.openSyncChannel()
    void this.restoringIdentity.then(() => this.refreshPendingCount()).then(() => this.flush())
    // 尽力申请「持久存储」：浏览器清理空间时优先不动离线题包
    void this.requestPersistence()
    return () => {
      offSession?.()
      this.closeSyncChannel()
      target.removeEventListener('online', handleOnline)
      target.removeEventListener('offline', handleOffline)
      this.clearRetry()
      this.revokeAllObjectUrls()
      setAssetUrlOverride(undefined)
    }
  }

  /** 当前身份。回传只针对「记录创建时的身份」或它并入的账号，所以必须先知道现在是谁 */
  setIdentity(identity: AuthIdentity | null): void {
    this.identityAssigned = true
    this.identityEpoch += 1
    this.identity = identity
    void this.persistLastIdentity(identity, this.identityEpoch)
    void this.flush()
  }

  // ---- 题包 ----

  async savePack(pack: OfflinePack): Promise<void> {
    await this.restoringIdentity
    await this.storage.set('packs', pack.packId, {
      pack,
      savedAt: this.clock().toISOString(),
      ...(this.identity?.userId ? { ownerUserId: this.identity.userId } : {})
    } satisfies SavedPack)
    await this.cachePackAssets(pack)
  }

  async listPacks(): Promise<SavedPack[]> {
    await this.restoringIdentity
    await this.sessionMigration
    const entries = await this.storage.entries<SavedPack>('packs')
    const currentUserId = this.identity?.userId
    return entries
      .map(([, saved]) => saved)
      .filter(
        (saved) =>
          !currentUserId || !saved.ownerUserId || saved.ownerUserId === currentUserId
      )
      .sort((left, right) => right.savedAt.localeCompare(left.savedAt))
  }

  async getPack(packId: string): Promise<OfflinePack | undefined> {
    const saved = await this.storage.get<SavedPack>('packs', packId)
    if (!saved) return undefined
    const currentUserId = this.identity?.userId
    if (currentUserId && saved.ownerUserId && saved.ownerUserId !== currentUserId) return undefined
    return saved.pack
  }

  async deletePack(packId: string): Promise<void> {
    const target = await this.storage.get<SavedPack>('packs', packId)
    await this.storage.delete('packs', packId)
    if (!target || target.pack.assets.length === 0) return
    await this.gcOrphanAssets(target.pack.assets.map((asset) => assetCacheKey(asset.url)))
  }

  /** 预取题包引用的图片。网络失败不算错误：只是断网后这几张图显示不出来 */
  async cachePackAssets(pack: OfflinePack): Promise<number> {
    let cached = 0
    for (const asset of pack.assets) {
      if (this.cachedAssetBytes >= MAX_ASSET_CACHE_BYTES) break
      const key = assetCacheKey(asset.url)
      if (
        this.assetSizes.has(key) ||
        this.objectUrls.has(key) ||
        (await this.storage.get('assets', key)) !== undefined
      )
        continue
      try {
        const response = await this.fetchAsset(this.resolveAsset?.(asset.url) ?? asset.url)
        if (!response.ok) continue
        const blob = await response.blob()
        await this.storage.set('assets', key, blob)
        this.rememberAsset(key, blob)
        cached += 1
      } catch {
        // 取不到就跳过
      }
    }
    return cached
  }

  /** 断网时按需创建并返回本地缓存的图片地址；联网时或没有缓存时返回 undefined（继续用服务端地址）。
   *  ignoreOnline 用于远程取图已经失败之后的兜底：连着路由器但没有外网时浏览器仍报告在线，
   *  这时远程地址其实取不到，有缓存就该用缓存 */
  cachedAssetUrl(remoteUrl: string, ignoreOnline = false): string | undefined {
    if (!ignoreOnline && this.online) return undefined
    const key = assetCacheKey(remoteUrl)
    const existing = this.objectUrls.get(key)
    if (existing) return existing
    const blob = this.assetBlobs.get(key)
    if (!blob) return undefined
    const url = URL.createObjectURL(blob)
    this.objectUrls.set(key, url)
    return url
  }

  // ---- 待同步的作答 ----

  /** 记下一条断网期间的作答。clientMutationId 由调用方生成，服务端据此保证只记一次 */
  async enqueueAttempt(input: AttemptInput & { clientMutationId: string }): Promise<void> {
    await this.restoringIdentity
    await this.sessionMigration
    if (!this.identity) throw new Error('还没有确定当前身份，暂时无法记录离线作答')
    const ownerUserId = this.identity.userId
    const queuedAt = this.clock().toISOString()
    if (this.storage.enqueueMutationAtomic) {
      const inserted = await this.storage.enqueueMutationAtomic(input.clientMutationId, (seq) => ({
        clientMutationId: input.clientMutationId,
        request: { method: 'attempt.submit', params: input },
        queuedAt,
        sequence: seq,
        ownerUserId
      }))
      if (!inserted) return
    } else {
      // 同一个幂等键只认第一条：重复入队（用户连点、页面重试）不覆盖也不重复计数
      if ((await this.storage.get('queue', input.clientMutationId)) !== undefined) return
      const sequence = Number((await this.storage.get<number>('meta', SEQUENCE_KEY)) ?? 0) + 1
      const mutation: PendingMutation = {
        clientMutationId: input.clientMutationId,
        request: { method: 'attempt.submit', params: input },
        queuedAt,
        sequence,
        ownerUserId
      }
      await this.storage.set('meta', SEQUENCE_KEY, sequence)
      await this.storage.set('queue', mutation.clientMutationId, mutation)
    }
    await this.refreshPendingCount()
    this.broadcastQueueChange()
    // 在线时（在离线题包里作答，但网络其实是通的）不等联网事件，入队后立即回传
    if (this.online) {
      // 已经有一次回传在进行：记一笔，让它在结束前再跑一轮把这条也带上
      if (this.syncing) this.enqueuedDuringFlush += 1
      void this.flush()
    }
  }

  async pending(): Promise<PendingMutation[]> {
    const entries = await this.storage.entries<PendingMutation>('queue')
    return entries.map(([, mutation]) => mutation).sort(byQueueOrder)
  }

  /** 把积压的作答按先后顺序回传。同一个 clientMutationId 在服务端只记一次，重复回传不会产生重复记录。
   *  并发调用共用同一次回传 */
  flush(): Promise<FlushResult> {
    if (!this.syncing) {
      // 有人主动触发回传（联网事件、换身份、新入队）：排着的自动重试不再需要
      if (this.retryTimer) {
        clearTimeout(this.retryTimer)
        this.retryTimer = undefined
      }
      this.syncing = this.drain().finally(() => {
        this.syncing = null
        // 因为网络没回传完：安排一次自动重试（新的回传请求会把它提前）；回传完了就把重试状态清掉
        if (this.retryNeeded) this.scheduleRetry()
        else this.clearRetry()
        this.emit()
      })
      this.emit()
    }
    return this.syncing
  }

  /**
   * 网络没通时的自动重试，间隔从 5 秒起逐步加长到 1 分钟。
   * 不能只指望浏览器的「恢复联网」事件：路由器连着但没有外网时 navigator.onLine 始终为 true，
   * 那个事件永远不会来；队列里还有东西就自己按退避重试，清空即停
   */
  private scheduleRetry(): void {
    if (this.retryTimer || !this.retryNeeded) return
    const delay = Math.min(RETRY_MAX_DELAY_MS, RETRY_BASE_DELAY_MS * 2 ** this.retryAttempt)
    this.retryAttempt = Math.min(this.retryAttempt + 1, 5)
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined
      if (this.retryNeeded) void this.flush()
    }, delay)
    // 测试与非浏览器环境里不让这个定时器拖住进程退出
    ;(this.retryTimer as unknown as { unref?: () => void }).unref?.()
  }

  private clearRetry(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer)
    this.retryTimer = undefined
    this.retryAttempt = 0
    this.retryNeeded = false
  }

  /** 一直回传到队列清空、遇到网络问题，或剩下的都不属于当前身份为止；中途新入队的记录也一并回传 */
  private async drain(): Promise<FlushResult> {
    const execute = async (): Promise<FlushResult> => {
      const total: FlushResult = { sent: 0, dropped: 0, remaining: 0 }
      for (;;) {
        this.enqueuedDuringFlush = 0
        const run = await this.runFlush()
        total.sent += run.sent
        total.dropped += run.dropped
        total.remaining = run.remaining
        // 这一轮没有进展（断网、网络问题、身份未知），或回传期间没有新记录入队：到此为止
        if (run.sent + run.dropped === 0 || this.enqueuedDuringFlush === 0) return total
      }
    }
    // 多标签页并发回传时用 Web Locks 互斥，避免同一条队列被多页同时反复发送
    const locks =
      typeof window !== 'undefined'
        ? (
            globalThis.navigator as
              | (Navigator & {
                  locks?: {
                    request<T>(name: string, fn: () => Promise<T>): Promise<T>
                  }
                })
              | undefined
          )?.locks
        : undefined
    if (locks && typeof locks.request === 'function') {
      return locks.request('tizhou-offline-flush', execute)
    }
    return execute()
  }

  private async runFlush(): Promise<FlushResult> {
    await this.restoringIdentity
    await this.sessionMigration
    const result: FlushResult = { sent: 0, dropped: 0, remaining: 0 }
    // 这一轮是否因为网络问题中途停下（哪怕前面已经成功了几条）
    let interrupted = false
    const entries = (await this.storage.entries<PendingMutation>('queue'))
      .map(([, mutation]) => mutation)
      .sort(byQueueOrder)
    this.pendingCount = this.countOwnedPending(entries)
    this.retryNeeded = false
    // 没网或还不知道现在是谁：一条都不发，留着等 online 事件或身份就绪，不在离线期空转唤醒定时器
    if (!this.online || !this.identity) {
      result.remaining = entries.length
      this.lastSyncFailed = false
      this.retryNeeded = false
      return result
    }
    const cutoff = this.clock().getTime() - MUTATION_RETENTION_MS
    for (const [index, mutation] of entries.entries()) {
      // 属于别的身份的记录不动：换了账号后不能把别人的作答记到当前账号上
      if (mutation.ownerUserId !== this.identity.userId) {
        result.remaining += 1
        continue
      }
      const expired = Date.parse(mutation.queuedAt) < cutoff
      try {
        if (!expired) await this.send(mutation.request)
        await this.storage.delete('queue', mutation.clientMutationId)
        if (expired) result.dropped += 1
        else result.sent += 1
      } catch (error) {
        if (shouldRetry(error)) {
          // 登录态失效时暂停自动重试，等待用户重新登录后再恢复同步
          const authPaused =
            error instanceof TransportError &&
            error.kind === 'unauthorized' &&
            this.identity?.kind === 'user'
          result.remaining += entries.length - index
          interrupted = true
          this.retryNeeded = !authPaused
          break
        }
        // 服务端明确拒绝（题目已下架、参数不合法）：重试无益，放弃这条
        await this.storage.delete('queue', mutation.clientMutationId)
        result.dropped += 1
      }
    }
    const remainingEntries = (await this.storage.entries<PendingMutation>('queue')).map(
      ([, mutation]) => mutation
    )
    this.pendingCount = this.countOwnedPending(remainingEntries)
    if (result.sent + result.dropped > 0) this.broadcastQueueChange()
    this.lastSyncFailed = interrupted
    if (result.sent > 0) {
      this.lastSyncedAt = this.clock().toISOString()
      // 网络已经恢复：下一次再遇到问题时重试间隔从头算
      this.retryAttempt = 0
    }
    return result
  }

  // ---- 内部 ----

  private async handleSessionData(
    event: SessionChangeEvent,
    previousIdentity: AuthIdentity | null,
    epoch: number
  ): Promise<void> {
    // 访客登录或认领后，它的学习数据（含还没回传的离线作答与题包）归入登录的账号
    if (event.reason === 'sign-in' && previousIdentity?.kind === 'guest' && event.identity) {
      const previousOwner = previousIdentity.userId
      for (const [key, mutation] of await this.storage.entries<PendingMutation>('queue')) {
        if (mutation.ownerUserId === previousOwner)
          await this.storage.set('queue', key, { ...mutation, ownerUserId: event.identity.userId })
      }
      for (const [packId, saved] of await this.storage.entries<SavedPack>('packs')) {
        if (saved.ownerUserId === previousOwner)
          await this.storage.set('packs', packId, { ...saved, ownerUserId: event.identity.userId })
      }
    }
    if (
      (event.reason === 'sign-out' || event.reason === 'account-deleted') &&
      previousIdentity?.userId
    ) {
      await this.clearUserOfflineData(previousIdentity.userId, event.reason === 'account-deleted')
    }
    if (event.reason === 'sign-out' || event.reason === 'account-deleted') {
      await this.persistLastIdentity(null, epoch)
    } else if (event.identity) {
      await this.persistLastIdentity(event.identity, epoch)
    }
  }

  private async clearUserOfflineData(userId: string, clearQueue: boolean): Promise<void> {
    const removedAssetKeys: string[] = []
    for (const [packId, saved] of await this.storage.entries<SavedPack>('packs')) {
      if (saved.ownerUserId === userId) {
        await this.storage.delete('packs', packId)
        for (const asset of saved.pack.assets) removedAssetKeys.push(assetCacheKey(asset.url))
      }
    }
    if (removedAssetKeys.length > 0) await this.gcOrphanAssets(removedAssetKeys)
    if (clearQueue) {
      for (const [key, mutation] of await this.storage.entries<PendingMutation>('queue')) {
        if (mutation.ownerUserId === userId) await this.storage.delete('queue', key)
      }
    }
  }

  private async gcOrphanAssets(candidateKeys: string[]): Promise<void> {
    if (candidateKeys.length === 0) return
    const referenced = new Set<string>()
    for (const [, saved] of await this.storage.entries<SavedPack>('packs')) {
      for (const asset of saved.pack.assets) referenced.add(assetCacheKey(asset.url))
    }
    const uniqueCandidates = new Set(candidateKeys)
    for (const key of uniqueCandidates) {
      if (referenced.has(key)) continue
      await this.storage.delete('assets', key)
      const url = this.objectUrls.get(key)
      if (url) {
        URL.revokeObjectURL(url)
        this.objectUrls.delete(key)
      }
      this.assetBlobs.delete(key)
      const size = this.assetSizes.get(key)
      if (size !== undefined) {
        this.cachedAssetBytes = Math.max(0, this.cachedAssetBytes - size)
        this.assetSizes.delete(key)
      }
    }
  }

  private countOwnedPending(entries: PendingMutation[]): number {
    const userId = this.identity?.userId
    if (!userId) return 0
    return entries.filter((item) => item.ownerUserId === userId).length
  }

  private async persistLastIdentity(identity: AuthIdentity | null, epoch: number): Promise<void> {
    try {
      if (epoch !== this.identityEpoch) return
      if (identity) await this.storage.set('meta', LAST_IDENTITY_KEY, identity)
      else await this.storage.delete('meta', LAST_IDENTITY_KEY)
    } catch {
      // 存储不可写时降级为仅内存态
    }
  }

  private async restoreLastIdentity(): Promise<void> {
    try {
      const stored = await this.storage.get<unknown>('meta', LAST_IDENTITY_KEY)
      if (!this.identityAssigned && !this.identity && isAuthIdentity(stored)) {
        this.identity = stored
      }
    } catch {
      // 读取失败不阻塞启动，待线上恢复后再重新核对身份
    }
  }

  private openSyncChannel(): void {
    if (typeof BroadcastChannel !== 'function' || this.syncChannel) return
    try {
      const channel = new BroadcastChannel(SYNC_CHANNEL_NAME)
      channel.onmessage = (event: MessageEvent<{ sender?: string }>) => {
        if (event.data?.sender === this.instanceId) return
        void this.refreshPendingCount()
      }
      this.syncChannel = channel
    } catch {
      this.syncChannel = null
    }
  }

  private closeSyncChannel(): void {
    this.syncChannel?.close()
    this.syncChannel = null
  }

  private broadcastQueueChange(): void {
    try {
      this.syncChannel?.postMessage({ sender: this.instanceId })
    } catch {
      // 频道已关闭或不可用时忽略
    }
  }

  private async refreshPendingCount(): Promise<void> {
    const entries = (await this.storage.entries<PendingMutation>('queue')).map(([, item]) => item)
    this.pendingCount = this.countOwnedPending(entries)
    this.emit()
  }

  /** 把以前缓存的图片读回内存对象地址（只在断网时使用） */
  private async restoreAssets(): Promise<void> {
    try {
      for (const [key, blob] of await this.storage.entries<Blob>('assets')) {
        if (!(blob instanceof Blob)) continue
        this.rememberAsset(key, blob)
      }
    } catch {
      // 读不回来只是断网时少了图，不影响在线使用
    }
  }

  private rememberAsset(key: string, blob: Blob): void {
    if (this.assetSizes.has(key)) return
    this.cachedAssetBytes += blob.size
    this.assetSizes.set(key, blob.size)
    this.assetBlobs.set(key, blob)
  }

  private revokeAllObjectUrls(): void {
    for (const url of this.objectUrls.values()) {
      URL.revokeObjectURL(url)
    }
    this.objectUrls.clear()
  }

  private async requestPersistence(): Promise<void> {
    try {
      const storage = (navigator as Navigator & { storage?: { persist?: () => Promise<boolean> } })
        .storage
      await storage?.persist?.()
    } catch {
      // 不支持或被拒绝：离线题包仍可用，只是可能被浏览器清理
    }
  }

  private emit(): void {
    const snapshot = this.snapshot
    for (const listener of [...this.listeners]) listener(snapshot)
  }
}
