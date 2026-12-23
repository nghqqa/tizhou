import {
  createReadStream,
  existsSync,
  readFileSync,
  readdirSync,
  statSync,
  unlinkSync
} from 'node:fs'
import { createRequire } from 'node:module'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { join, resolve } from 'node:path'
import { pipeline } from 'node:stream'
import type { AppSettings, BootstrapData, ServerRuntimeInfo, VaultInfo } from '../shared/contracts'
import { localDateKeyOf } from '../shared/datetime'
import {
  ANDROID_RELEASE_PATH,
  API_PREFIX,
  ASSETS_PATH,
  CLIENT_ID_HEADER,
  CLIENT_ID_QUERY,
  EVENTS_PATH,
  EVENTS_TICKET_PATH,
  HEALTH_PATH,
  OFFLINE_PACKS_PATH,
  QUESTION_FEEDBACK_PATH,
  RPC_PATH,
  SSE_TICKET_QUERY,
  type AiPolicyView,
  type AuthIdentity,
  type RpcRequestBody
} from '../shared/server-protocol'
import { createAndroidReleaseReader, resolveAndroidReleaseFilePath } from './android-release'
import { isWebRpcAllowed } from '../shared/rpc-policy'
import type { WorkbenchPushEvent } from '../main/ipc/types'
import { AiService } from '../main/services/ai'
import { AgentRuntime } from '../main/services/agent-runtime'
import type { SecretCipher } from '../main/services/secret-cipher'
import { StudyService } from '../main/services/study'
import { VaultService } from '../main/services/vault'
import { isWithin } from '../main/utils/common'
import {
  ASSET_MANIFEST_FILE,
  ASSETS_DIR_NAME,
  type AssetManifest,
  AssetPathError,
  CATALOG_FILE,
  isAssetManifest,
  isSafeManifestFile,
  isSafeManifestKey,
  resolveVaultAssetPath
} from '../main/services/bank/assets'
import { type CatalogSummary, openCatalog } from '../main/services/bank/catalog'
import { AiPolicy, type AiPolicyConfig, resolveAiPolicy } from './ai-policy'
import { EventHub, SseTickets, type SseChannel } from './events'
import { clientAddressOf, readBearerToken, readJsonBody, sendJson } from './http-utils'
import { buildOfflinePack } from './offline-packs'
import { RpcError, createWebHandlerTable, parseRpcRequest } from './rpc'
import { resolveSecretCipher, warnInsecureSecret } from './secret-key'
import { StaticSite } from './static-files'
import { RateLimiter } from './auth/rate-limit'
import { handleAuthRequest } from './auth/routes'
import { AuthStore } from './auth/store'
import { AuthError, type AuthSession, AuthService } from './auth/service'
import { mergeLearningData } from './users/merge'
import { UserStore, type UserServicesFactory, type UserWorkspace } from './users/user-store'

/** RPC 请求体上限：笔记、草稿、对话都不大，超过这个量级只可能是误用或攻击 */
const DEFAULT_MAX_BODY_BYTES = 4 * 1024 * 1024
/** SSE 心跳间隔：让中间代理与浏览器知道连接仍然活着 */
const DEFAULT_HEARTBEAT_MS = 15_000
/** 单条 SSE 连接待写缓冲上限：客户端长时间不读时直接断开，由客户端重连 */
const MAX_SSE_BUFFER_BYTES = 4 * 1024 * 1024
/** 附件文件名按内容哈希生成，可长期强缓存并标记 immutable */
const ASSET_CACHE_CONTROL = 'public, max-age=31536000, immutable'
/** 无账号记录对应的学习库文件至少留存这么久才清理：给「刚建文件、账号还在写入」留出宽限 */
const ORPHAN_DATABASE_GRACE_MS = 24 * 60 * 60 * 1000
/** 例行维护间隔：票据与限流计数收敛、闲置访客与无主学习库清理 */
const MAINTENANCE_INTERVAL_MS = 60_000
/** 每分钟每个客户端地址的默认限额：访客身份创建、注册登录与恢复码认领的尝试次数 */
const DEFAULT_GUESTS_PER_MINUTE = 10
const DEFAULT_ATTEMPTS_PER_MINUTE = 30

const CLIENT_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/
const USER_DATABASE_FILE_PATTERN = /^([A-Za-z0-9_-]{1,64})\.sqlite(?:-wal|-shm)?$/
const STATIC_SECURITY_HEADERS = { 'X-Content-Type-Options': 'nosniff' } as const

/** 单用户同时允许进行的 AI 推理请求数上限，防止并发刷爆额度或打满上游连接 */
const MAX_IN_FLIGHT_AI_PER_USER = 2

/** 会花平台模型额度的接口：按次计入每日配额。模型列表查询不产生推理开销，不计 */
const AI_QUOTA_METHODS = new Set([
  'ai.ask',
  'ai.askStream',
  'agent.run',
  'constructed.evaluate',
  'ai.test'
])

export interface AuthServerOptions {
  sessionTtlDays?: number
  guestTtlDays?: number
  recoveryCodeTtlDays?: number
  /** 访客多久不访问后清掉其学习库 */
  guestRetentionDays?: number
  /** 每分钟每个客户端地址最多创建多少个访客身份 */
  guestPerMinute?: number
  /** 每分钟每个客户端地址最多尝试多少次注册、登录、认领恢复码与注销 */
  attemptsPerMinute?: number
  /** 服务端前面有可信的反向代理时置真：限流按 X-Forwarded-For 里记载的客户端地址计数 */
  trustProxy?: boolean
  /** 最多同时打开多少个用户学习库（LRU 上限） */
  maxOpenUsers?: number
  now?: () => Date
}

export interface WorkbenchServerOptions {
  /** 题库发布产物目录：catalog.sqlite + asset-manifest.json + assets/ */
  bankDir: string
  /** 服务端数据目录：auth.sqlite、users/ 与（环境变量缺省时的）主密钥 */
  dataDir: string
  /** 监听端口；0 表示随机端口（测试用） */
  port?: number
  /** 监听地址，默认只监听本机回环地址 */
  host?: string
  /** 网页端静态产物目录；undefined 表示不托管静态站点 */
  staticDir?: string
  /** 允许跨域访问的来源；缺省只允许同源与默认 Capacitor WebView 来源 */
  allowedOrigins?: string[]
  /** 允许作为 Host 头访问服务端的公开主机白名单（如 api.tizhou.com 或 192.168.1.5:8787） */
  publicHosts?: string[]
  heartbeatMs?: number
  maxBodyBytes?: number
  log?: (line: string) => void
  /** 显式提供主密钥（测试注入）；缺省按环境变量与数据目录解析 */
  cipher?: SecretCipher
  /** 显式提供 AI 策略（测试注入）；缺省读环境变量 TIZHOU_AI_* */
  aiPolicy?: AiPolicyConfig
  /** 测试注入：替换每个用户的业务服务装配 */
  createServices?: UserServicesFactory
  auth?: AuthServerOptions
  /** 移动端最新版本清单文件（缺省读取 dataDir/android-release.json） */
  androidReleaseFile?: string
}

export interface WorkbenchServerHandle {
  port: number
  origin: string
  /** 服务端版本号与只读题库信息 */
  runtime: ServerRuntimeInfo
  catalog: CatalogSummary
  assetCount: number
  /** 当前保持打开的用户学习库数量 */
  readonly openUserDatabases: number
  close: () => Promise<void>
}

/** 从最近的 package.json 读版本号：源码运行时在仓库根，打包后可能在上一级或同级 */
function readServerVersion(): string {
  const require = createRequire(import.meta.url)
  for (const candidate of ['../../package.json', '../package.json', './package.json']) {
    try {
      const parsed = require(candidate) as { name?: unknown; version?: unknown }
      if (parsed.name === 'tizhou' && typeof parsed.version === 'string') return parsed.version
    } catch {
      // 该位置没有 package.json，继续找下一个
    }
  }
  return '0.0.0'
}

/** 本机回环主机名（任意端口）：开发、验证与 Vite 开发代理都以这些主机名访问服务端 */
const LOOPBACK_HOST_PATTERN = /^(127\.0\.0\.1|localhost|\[::1\])(:\d{1,5})?$/

/** Capacitor 原生 App WebView 的默认来源（iOS: capacitor://localhost，Android: https://localhost / http://localhost） */
export const DEFAULT_CAPACITOR_ORIGINS = [
  'capacitor://localhost',
  'https://localhost',
  'http://localhost'
] as const

function originHostOf(origin: string): string | undefined {
  try {
    return new URL(origin).host.toLowerCase()
  } catch {
    return undefined
  }
}

/**
 * 请求是否来自允许的站点。这两道检查挡住的是「用户浏览器里别的网页向服务端发请求」：
 * 1. Host 必须是本机回环地址、显式公开主机白名单（TIZHOU_PUBLIC_HOSTS）或跨域白名单里的主机。
 *    只看 Origin 挡不住 DNS 重绑定：攻击者的域名解析到本机之后，页面对自己域名下请求既是「同源」又带着合法 Origin；
 * 2. 浏览器带 Origin 的请求，来源必须与 Host 一致（同源）或明确在跨域白名单里（跨站请求伪造）。
 * 不带 Origin 的请求（curl、同源页面的图片加载）只受第 1 条约束。
 */
function isRequestAllowed(
  req: IncomingMessage,
  allowedOrigins: readonly string[],
  publicHosts: readonly string[]
): boolean {
  const host = String(req.headers.host ?? '').toLowerCase()
  if (!host) return false
  if (
    !LOOPBACK_HOST_PATTERN.test(host) &&
    !publicHosts.includes(host) &&
    !allowedOrigins.some((origin) => originHostOf(origin) === host)
  )
    return false
  const origin = req.headers.origin
  if (origin === undefined) return true
  return allowedOrigins.includes(origin) || originHostOf(origin) === host
}

/** CORS 响应头只回给显式白名单里的来源；同源请求不需要，被拒绝的来源更不能拿到 */
function corsHeaders(
  req: IncomingMessage,
  allowedOrigins: readonly string[]
): Record<string, string> {
  const origin = req.headers.origin
  if (origin === undefined || !allowedOrigins.includes(origin)) return {}
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Credentials': 'true',
    Vary: 'Origin',
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    // 放行 Cache-Control，兼容已安装的 1.0.63-preview 安卓包发起的检查更新预检请求
    'Access-Control-Allow-Headers': `Content-Type, ${CLIENT_ID_HEADER}, Authorization, Cache-Control`,
    'Access-Control-Max-Age': '600'
  }
}

function assertRequestAllowed(
  req: IncomingMessage,
  allowedOrigins: readonly string[],
  publicHosts: readonly string[]
): void {
  if (!isRequestAllowed(req, allowedOrigins, publicHosts))
    throw new RpcError(403, '请求来源不被允许')
}

function readClientId(req: IncomingMessage): string | undefined {
  // Node 把请求头名统一成小写，必须按小写名取值
  const raw = req.headers[CLIENT_ID_HEADER.toLowerCase()]
  const value = Array.isArray(raw) ? raw[0] : raw
  // 标识不合法时当作没有：请求照常处理，只是流式事件无处投递
  return typeof value === 'string' && CLIENT_ID_PATTERN.test(value) ? value : undefined
}

function loadAssetManifest(manifestPath: string): AssetManifest {
  if (!existsSync(manifestPath))
    throw new Error(
      `未找到附件清单 ${manifestPath}，请先构建题库：npm run server:build-bank -- --vault <Markdown 题库目录>`
    )
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(manifestPath, 'utf8'))
  } catch {
    throw new Error(`附件清单不是合法的 JSON：${manifestPath}`)
  }
  if (!isAssetManifest(parsed)) throw new Error(`附件清单格式不受支持：${manifestPath}`)
  // 逐条校验：键与产物路径必须是约定形态。/api/assets 只会读取与该形态完全一致的文件，
  // 被篡改的清单无法把请求导向任意磁盘文件
  for (const [key, entry] of Object.entries(parsed.assets)) {
    if (
      !isSafeManifestKey(key) ||
      !entry ||
      typeof entry !== 'object' ||
      !isSafeManifestFile(entry.file) ||
      typeof entry.mime !== 'string' ||
      !/^image\//.test(entry.mime) ||
      typeof entry.size !== 'number' ||
      !Number.isFinite(entry.size)
    )
      throw new Error(`附件清单条目不合法：${key}`)
  }
  return parsed
}

/** 清掉没有账号或访客记录对应的学习库文件：账号已注销但文件删除失败的残留，不会一直占着磁盘 */
function sweepOrphanDatabases(
  usersDir: string,
  knownUserIds: ReadonlySet<string>,
  log: (line: string) => void
): number {
  if (!existsSync(usersDir)) return 0
  let removed = 0
  for (const name of readdirSync(usersDir)) {
    const ownerId = USER_DATABASE_FILE_PATTERN.exec(name)?.[1]
    if (!ownerId || knownUserIds.has(ownerId)) continue
    const path = join(usersDir, name)
    try {
      if (Date.now() - statSync(path).mtimeMs < ORPHAN_DATABASE_GRACE_MS) continue
      unlinkSync(path)
      removed += 1
    } catch {
      // 仍被占用：下次维护再试
    }
  }
  if (removed > 0) log(`已清理 ${removed} 个无账号对应的学习库文件`)
  return removed
}

/** 用户库里尚未写入题库注册时的兜底展示信息（正常路径不会走到） */
function fallbackVaultInfo(catalog: CatalogSummary): VaultInfo {
  return {
    id: catalog.vault.id,
    name: catalog.vault.name,
    path: catalog.vault.path,
    connectedAt: catalog.builtAt,
    lastIndexedAt: catalog.builtAt,
    questionCount: catalog.questionCount,
    documentCount: catalog.documentCount,
    warnings: [],
    isBuiltin: false
  }
}

/**
 * 创建并监听题舟 Node 服务端：账号鉴权、按用户隔离的学习库、白名单 RPC、SSE、离线题包、附件与静态站点。
 * 任何一步启动失败都会释放已打开的资源再抛错
 */
export async function createWorkbenchServer(
  options: WorkbenchServerOptions
): Promise<WorkbenchServerHandle> {
  const log = options.log ?? (() => {})
  const bankDir = resolve(options.bankDir)
  const dataDir = resolve(options.dataDir)
  const host = options.host ?? '127.0.0.1'
  const catalogPath = join(bankDir, CATALOG_FILE)
  if (!existsSync(catalogPath))
    throw new Error(
      `未找到题库文件 ${catalogPath}。请先构建题库：npm run server:build-bank -- --vault <Markdown 题库目录> --out ${bankDir}`
    )
  // 只读题库全体用户共用一条连接；启动时校验它与当前程序匹配，而不是等某个用户读题时才出错
  const { db: catalogDb, summary: catalog } = openCatalog(catalogPath)
  // 已打开的资源按打开的逆序释放：启动中途任何一步失败都不留下句柄
  const disposers: Array<() => void | Promise<void>> = [() => catalogDb.close()]
  const release = (): void => {
    for (const dispose of disposers.splice(0).reverse()) {
      try {
        dispose()
      } catch {
        // 释放失败不掩盖启动失败的原始原因
      }
    }
  }
  try {
    const manifest = loadAssetManifest(join(bankDir, ASSET_MANIFEST_FILE))
    // 清单与题库必须出自同一次构建，否则会出现「题目在、图不在」的静默坏图
    if (manifest.fingerprint !== catalog.fingerprint || manifest.bankId !== catalog.bankId)
      throw new Error(
        `题库 ${catalogPath} 与附件清单不匹配（可能上次构建被中断），请重新执行：npm run server:build-bank -- --vault <Markdown 题库目录> --out ${bankDir}`
      )
    // Phase 2 的单用户库不再读取（题库表现在由只读题库提供）。原样留着，由部署者自行处置其中的学习数据
    const legacyDatabase = join(dataDir, 'workbench.sqlite')
    if (existsSync(legacyDatabase))
      log(
        `提示：${legacyDatabase} 是早期版本的单用户学习库，本版本不再读取。如需保留其中的学习数据，请先自行备份`
      )
    // 对外监听却用着数据目录里自动生成的主密钥时必须提醒；开启严格模式则直接拒绝启动
    warnInsecureSecret(process.env, host, log, options.cipher !== undefined)

    // ---- 账号、AI 策略与用户工作区 ----
    const readAndroidRelease = createAndroidReleaseReader(
      resolveAndroidReleaseFilePath(dataDir, options.androidReleaseFile)
    )
    const authOptions = options.auth ?? {}
    const cipher = options.cipher ?? resolveSecretCipher(process.env, dataDir, log)
    const authStore = new AuthStore(join(dataDir, 'auth.sqlite'))
    disposers.push(() => authStore.close())
    const clock = authOptions.now ?? (() => new Date())
    const aiPolicy = new AiPolicy(options.aiPolicy ?? resolveAiPolicy(process.env), (userId) =>
      authStore.getAiUsage(userId, localDateKeyOf(clock()))
    )
    const usersDir = join(dataDir, 'users')
    const store = new UserStore({
      usersDir,
      catalogPath,
      catalogDb,
      catalogFingerprint: catalog.fingerprint,
      maxOpen: authOptions.maxOpenUsers,
      log,
      createServices:
        options.createServices ??
        ((database) => {
          // 业务服务与桌面端是同一批类，按用户各建一份并绑定在自己的学习库上；加密器换成纯 Node 实现
          const vaults = new VaultService(database)
          const ai = new AiService(database, cipher, aiPolicy.forUser(database))
          const study = new StudyService(database, ai)
          const agent = new AgentRuntime(database, study, ai)
          return { vaults, ai, study, agent }
        })
    })
    disposers.push(() => store.closeAll())
    // 事件中心要先于账号服务创建：身份失效时要断开它的实时连接，启动期的例行清理也会走到这条路
    const hub = new EventHub()
    const auth = new AuthService(
      authStore,
      {
        mergeLearningData: async (sourceUserId, targetUserId) => {
          // 访客身份随即作废：先断开实时连接并冻结驱逐其工作区，等在途写入结束后再只读打开合并
          hub.closeUser(sourceUserId)
          let target: UserWorkspace | undefined
          try {
            await store.freezeAndEvict(sourceUserId)
            target = store.acquire(targetUserId)
            return mergeLearningData({
              target: target.database,
              sourcePath: store.userDatabasePath(sourceUserId),
              sourceId: sourceUserId
            }).merged
          } catch (error) {
            store.unfreeze(sourceUserId)
            throw error
          } finally {
            if (target) store.release(targetUserId)
          }
        },
        deleteLearningData: (userId) => {
          hub.closeUser(userId)
          store.removeDatabase(userId)
        },
        onSessionsRevoked: (userId) => {
          hub.closeUser(userId)
        },
        log
      },
      {
        sessionTtlDays: authOptions.sessionTtlDays,
        guestTtlDays: authOptions.guestTtlDays,
        recoveryCodeTtlDays: authOptions.recoveryCodeTtlDays,
        guestRetentionDays: authOptions.guestRetentionDays,
        now: authOptions.now
      }
    )
    const sweep = (): void => {
      try {
        const swept = auth.sweep()
        if (swept.length > 0) log(`已清理 ${swept.length} 个超过保留期未再访问的访客及其学习数据`)
        sweepOrphanDatabases(
          usersDir,
          new Set([...authStore.listUserIds(), ...authStore.listGuestIds()]),
          log
        )
      } catch (error) {
        log(`例行清理失败：${error instanceof Error ? error.message : String(error)}`)
      }
    }
    sweep()

    // ---- 运行时状态 ----
    const tickets = new SseTickets()
    const trustProxy = authOptions.trustProxy ?? process.env.TIZHOU_TRUST_PROXY === '1'
    const guestLimiter = new RateLimiter(
      authOptions.guestPerMinute ?? DEFAULT_GUESTS_PER_MINUTE,
      60_000
    )
    const attemptLimiter = new RateLimiter(
      authOptions.attemptsPerMinute ?? DEFAULT_ATTEMPTS_PER_MINUTE,
      60_000
    )
    const aiDiscoverLimiter = new RateLimiter(10, 60_000)
    const ticketLimiter = new RateLimiter(60, 60_000)
    const inFlightAiCount = new Map<string, number>()
    const assetsRoot = join(bankDir, ASSETS_DIR_NAME)
    const catalogDocumentBuckets: NonNullable<VaultInfo['documentBuckets']> = {
      '/knowledge/xingce': 0,
      '/thinking/xingce': 0,
      '/knowledge/shenlun': 0,
      '/thinking/shenlun': 0,
      '/patterns': 0
    }
    for (const row of catalogDb
      .prepare('SELECT subject, kind, COUNT(*) AS cnt FROM documents GROUP BY subject, kind')
      .all() as Array<{ subject: string; kind: string; cnt: number }>) {
      const cnt = Number(row.cnt) || 0
      if (row.kind === 'pattern') {
        catalogDocumentBuckets['/patterns'] = (catalogDocumentBuckets['/patterns'] ?? 0) + cnt
      } else if (row.subject === 'xingce' && row.kind === 'knowledge') {
        catalogDocumentBuckets['/knowledge/xingce'] = cnt
      } else if (row.subject === 'xingce' && row.kind === 'method') {
        catalogDocumentBuckets['/thinking/xingce'] = cnt
      } else if (row.subject === 'shenlun' && row.kind === 'knowledge') {
        catalogDocumentBuckets['/knowledge/shenlun'] = cnt
      } else if (row.subject === 'shenlun' && row.kind === 'method') {
        catalogDocumentBuckets['/thinking/shenlun'] = cnt
      }
    }
    const staticSite = options.staticDir ? new StaticSite(options.staticDir) : undefined
    const allowedOrigins = [
      ...new Set([...DEFAULT_CAPACITOR_ORIGINS, ...(options.allowedOrigins ?? [])])
    ]
    const publicHosts = [
      ...new Set(
        (options.publicHosts ?? []).map((entry) => entry.trim().toLowerCase()).filter(Boolean)
      )
    ]
    const heartbeatMs = options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS
    const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES
    const version = readServerVersion()
    const runtime: ServerRuntimeInfo = {
      version,
      startedAt: new Date().toISOString(),
      bank: { id: catalog.bankId, fingerprint: catalog.fingerprint, builtAt: catalog.builtAt }
    }

    /** 鉴权：没有令牌、令牌无效或已失效一律 401，并带上 code 让客户端知道该重新建立会话 */
    const requireSession = (req: IncomingMessage): AuthSession => {
      const token = readBearerToken(req)
      const session = token ? auth.authenticate(token) : undefined
      if (!session) throw new RpcError(401, '未登录或登录已过期', 'unauthorized')
      return session
    }

    const aiViewOf = (identity: AuthIdentity): AiPolicyView => {
      const workspace = store.acquire(identity.userId)
      try {
        return aiPolicy.viewFor(identity, workspace.database)
      } finally {
        store.release(identity.userId)
      }
    }

    /** 附件查询 → 产物文件。用户输入只用来查清单，磁盘路径完全来自清单里的约定形态 */
    const locateAsset = (
      sourceFilePath: string | null,
      assetPath: string | null
    ): { filePath: string; mime: string; size: number; etag: string } => {
      if (sourceFilePath === null || assetPath === null)
        throw new AssetPathError('缺少 sourceFilePath 或 assetPath 参数', 400, 'invalid')
      const key = resolveVaultAssetPath(sourceFilePath, assetPath)
      // 只认清单自己的键：constructor、__proto__ 这类继承属性不能被当成附件条目
      const entry = Object.hasOwn(manifest.assets, key) ? manifest.assets[key] : undefined
      if (!entry) throw new AssetPathError('题库里没有这个附件', 404, 'not-found')
      // 清单加载时已逐条校验过形态，这里是读取磁盘前的最后一道闸
      if (!isSafeManifestFile(entry.file))
        throw new AssetPathError('附件清单条目不合法', 500, 'corrupt-manifest')
      const filePath = resolve(assetsRoot, entry.file)
      if (!isWithin(assetsRoot, filePath))
        throw new AssetPathError('附件路径越出产物目录', 500, 'corrupt-manifest')
      // 产物文件名就是内容哈希：拿它做强 ETag，题库重新发布后同一地址的内容变了 ETag 也变
      const fileName = entry.file.slice(entry.file.lastIndexOf('/') + 1)
      return {
        filePath,
        mime: entry.mime,
        size: entry.size,
        etag: `"${fileName.slice(0, fileName.lastIndexOf('.'))}"`
      }
    }

    // ---- 各接口处理函数 ----
    const handleHealth = (res: ServerResponse, cors: Record<string, string>): void => {
      sendJson(
        res,
        200,
        {
          ok: true,
          status: 'ok',
          version,
          uptimeSeconds: Math.round(process.uptime()),
          bank: {
            id: catalog.bankId,
            name: catalog.vault.name,
            fingerprint: catalog.fingerprint,
            builtAt: catalog.builtAt,
            questionCount: catalog.questionCount,
            documentCount: catalog.documentCount
          },
          assetCount: Object.keys(manifest.assets).length,
          connections: hub.connectionCount
        },
        cors
      )
    }

    const handleRpc = async (
      req: IncomingMessage,
      res: ServerResponse,
      cors: Record<string, string>
    ): Promise<void> => {
      // 先鉴权再读请求体：没有有效令牌的请求不占用读取请求体的资源
      requireSession(req)
      const clientId = readClientId(req)
      const parsed = await readJsonBody(req, maxBodyBytes)
      if (!parsed.ok) {
        sendFailed(res, parsed.error, cors)
        return
      }
      let request: { method: string; params: unknown }
      try {
        request = parseRpcRequest(parsed.body as RpcRequestBody)
      } catch (error) {
        if (!(error instanceof RpcError)) throw error
        sendFailed(res, error, cors)
        return
      }
      // 先过白名单再分发：纯业务工厂里仍有 vault.connect 这类受限方法，未过白名单绝不触碰处理器表
      if (!isWebRpcAllowed(request.method)) {
        log(`拒绝网页端不可用的方法：${JSON.stringify(request.method)}`)
        sendJson(res, 403, { ok: false, error: `方法「${request.method}」在网页端不可用` }, cors)
        return
      }
      // 读请求体期间这个身份可能已经失效（账号注销，或访客数据并入了正式账号）。打开学习库前再校验一次：
      // 否则这个请求会给一个已经不存在的身份重新建出学习库文件
      const session = requireSession(req)
      const userId = session.identity.userId
      // 之后的处理只碰这一个用户的学习库；请求结束时释放，工作区才允许被换出
      const workspace = store.acquire(userId)
      let inFlightIncremented = false
      let reservedDay: string | undefined
      try {
        if (request.method === 'ai.models.discover') {
          if (!aiDiscoverLimiter.allow(`ai-discover:${userId}`)) {
            throw new RpcError(429, '模型列表探测过于频繁，请稍后再试', 'rate-limited')
          }
          // 平台托管 Key 时不携带平台凭据探测上游 /models，仅返回当前平台模型名
          if (aiPolicy.usesPlatformKey(workspace.database)) {
            const models = aiPolicy.config.platform ? [aiPolicy.config.platform.model] : []
            sendJson(res, 200, { ok: true, result: models }, cors)
            return
          }
        }
        const isAiQuotaMethod = AI_QUOTA_METHODS.has(request.method)
        const counted = isAiQuotaMethod && aiPolicy.usesPlatformKey(workspace.database)
        if (isAiQuotaMethod) {
          const active = inFlightAiCount.get(userId) ?? 0
          if (active >= MAX_IN_FLIGHT_AI_PER_USER) {
            throw new RpcError(
              429,
              '同时进行的 AI 请求过多，请等待当前回复完成后再试',
              'rate-limited'
            )
          }
          if (counted) {
            const quota = aiPolicy.viewFor(session.identity, workspace.database)
            if (quota.dailyLimit !== null) {
              reservedDay = auth.tryReserveAiUsage(session.identity, quota.dailyLimit)
              if (!reservedDay) {
                throw new RpcError(
                  429,
                  `今日 AI 使用次数已用完（每个账号每天 ${quota.dailyLimit} 次），请明天再试或使用自己的 API Key`,
                  'quota-exceeded'
                )
              }
            }
          }
          inFlightAiCount.set(userId, active + 1)
          inFlightIncremented = true
        }
        // 每个请求一份轻量上下文：流式事件只会路由到「这个用户的这个标签页」
        const handlers = createWebHandlerTable(
          {
            database: workspace.database,
            vaults: workspace.vaults,
            ai: workspace.ai,
            study: workspace.study,
            agent: workspace.agent,
            isE2EMode: false,
            pushEvent: (event: WorkbenchPushEvent) => {
              if (clientId !== undefined) hub.push(userId, clientId, event)
            },
            // 设置保存后通知同一用户的其他标签页同步；别的用户收不到
            onSettingsSaved: (saved: AppSettings) => {
              hub.broadcastSettings(userId, saved)
            }
          },
          {
            // 网页端 bootstrap：不重新解析题库（题库是只读产物），只汇报该用户的工作台数据、设置与运行时标记
            bootstrap: (): BootstrapData => {
              const baseVault = workspace.database.getActiveVault() ?? fallbackVaultInfo(catalog)
              return {
                dashboard: workspace.database.getDashboard(),
                settings: workspace.database.getAppSettings(),
                vault: { ...baseVault, documentBuckets: catalogDocumentBuckets },
                ai: workspace.ai.getConfig(),
                runtime: { ...runtime, ai: aiPolicy.viewFor(session.identity, workspace.database) }
              }
            }
          }
        )
        const result = await handlers[request.method]!(request.params as never)
        sendJson(res, 200, { ok: true, result }, cors)
      } catch (error) {
        // 仅在明确的非超时/非取消错误（如参数校验或上游报错）时退还预占配额，防止超时/取消白嫖
        if (
          reservedDay &&
          !(error instanceof Error && /超时|abort|cancel|中止/i.test(error.message))
        ) {
          auth.releaseAiUsage(userId, reservedDay)
        }
        // 业务处理器抛出的是面向用户的提示（如「确认文字不匹配」「当前筛选条件下没有可用题目」）。
        // 这类预期内的失败走 HTTP 200 + ok:false 信封：浏览器不会把它当成资源加载失败写进控制台，
        // 与桌面端 IPC 拒绝的表现一致；协议层错误（JSON 不合法、越权、超限、超配额）才使用 4xx 状态码
        if (error instanceof RpcError) sendFailed(res, error, cors)
        else sendJson(res, 200, { ok: false, error: sanitizeClientError(error, log) }, cors)
      } finally {
        if (inFlightIncremented) {
          const next = (inFlightAiCount.get(userId) ?? 1) - 1
          if (next > 0) inFlightAiCount.set(userId, next)
          else inFlightAiCount.delete(userId)
        }
        store.release(userId)
      }
    }

    const handleEventsTicket = (
      req: IncomingMessage,
      res: ServerResponse,
      cors: Record<string, string>
    ): void => {
      const session = requireSession(req)
      if (!ticketLimiter.allow(`ticket:${session.identity.userId}`)) {
        throw new RpcError(429, 'SSE 票据申请过于频繁，请稍后再试', 'rate-limited')
      }
      const clientId = readClientId(req)
      if (!clientId) throw new RpcError(400, '缺少有效的 X-Tizhou-Client-Id 请求头')
      // 票据绑定「用户 + 标签页」：换了标签页标识或换了用户，票据都兑不出连接
      sendJson(res, 200, { ok: true, ...tickets.issue(session.identity.userId, clientId) }, cors)
    }

    const handleEvents = (
      req: IncomingMessage,
      res: ServerResponse,
      userId: string,
      clientId: string,
      cors: Record<string, string>
    ): void => {
      res.writeHead(200, {
        ...cors,
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        // 关闭反向代理（nginx）的缓冲，否则分片会被攒到连接结束才发出
        'X-Accel-Buffering': 'no'
      })
      // 首帧注释把响应头立刻推给浏览器，EventSource 据此触发 open；传输层会等到 open 才发流式请求
      res.write(': connected\n\n')
      let open = true
      const channel: SseChannel = {
        write: (chunk) => {
          if (!open || res.writableEnded) return false
          if (res.writableLength > MAX_SSE_BUFFER_BYTES) {
            res.destroy()
            return false
          }
          return res.write(chunk)
        },
        // 身份失效时由事件中心主动断开
        close: () => res.destroy()
      }
      const unregister = hub.register(userId, clientId, channel)
      const heartbeat = setInterval(() => {
        if (open) channel.write(': ping\n\n')
      }, heartbeatMs)
      heartbeat.unref()
      const cleanup = (): void => {
        if (!open) return
        open = false
        clearInterval(heartbeat)
        unregister()
      }
      // 浏览器关闭标签页、响应出错或断网时清理连接表与定时器
      res.on('close', cleanup)
      res.on('error', cleanup)
      req.on('error', cleanup)
    }

    const handleOfflinePack = (
      req: IncomingMessage,
      res: ServerResponse,
      url: URL,
      cors: Record<string, string>
    ): void => {
      const session = requireSession(req)
      const workspace = store.acquire(session.identity.userId)
      try {
        const rawCount = url.searchParams.get('count')
        const pack = buildOfflinePack({
          database: workspace.database,
          manifest,
          bankFingerprint: catalog.fingerprint,
          params: {
            subject: url.searchParams.get('subject') ?? undefined,
            category: url.searchParams.get('category') ?? undefined,
            count: rawCount === null ? undefined : Number(rawCount)
          }
        })
        sendJson(res, 200, { ok: true, pack }, cors)
      } catch (error) {
        const message = sanitizeClientError(error, log)
        const isBadInput =
          error instanceof Error && error.message === 'subject 只能是 xingce 或 shenlun'
        sendJson(res, isBadInput ? 400 : 500, { ok: false, error: message }, cors)
      } finally {
        store.release(session.identity.userId)
      }
    }

    const handleAsset = (
      req: IncomingMessage,
      res: ServerResponse,
      url: URL,
      cors: Record<string, string>
    ): void => {
      let located: ReturnType<typeof locateAsset>
      try {
        located = locateAsset(
          url.searchParams.get('sourceFilePath'),
          url.searchParams.get('assetPath')
        )
      } catch (error) {
        if (!(error instanceof AssetPathError)) throw error
        // 路径穿越与清单异常值得留意；附件不存在多半是题库没收录，不刷日志
        if (error.status === 403 || error.status === 500)
          log(
            `附件请求被拒绝（${error.reason}）：${JSON.stringify({ sourceFilePath: url.searchParams.get('sourceFilePath'), assetPath: url.searchParams.get('assetPath') })}`
          )
        sendJson(res, error.status, { ok: false, error: error.message }, cors)
        return
      }
      let size: number
      try {
        size = statSync(located.filePath).size
      } catch {
        sendJson(res, 404, { ok: false, error: '附件文件缺失，请重新构建题库' }, cors)
        return
      }
      const headers = {
        ...cors,
        'Content-Type': located.mime,
        ETag: located.etag,
        'Cache-Control': ASSET_CACHE_CONTROL,
        'X-Content-Type-Options': 'nosniff'
      }
      if (req.headers['if-none-match'] === located.etag) {
        res.writeHead(304, headers)
        res.end()
        return
      }
      res.writeHead(200, { ...headers, 'Content-Length': size })
      if (req.method === 'HEAD') {
        res.end()
        return
      }
      pipeline(createReadStream(located.filePath), res, (error) => {
        if (error && !res.destroyed) res.destroy()
      })
    }

    const methodNotAllowed = (
      res: ServerResponse,
      cors: Record<string, string>,
      allow: string
    ): void => {
      sendJson(res, 405, { ok: false, error: '不支持的请求方法' }, { ...cors, Allow: allow })
    }

    const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
      const method = (req.method ?? 'GET').toUpperCase()
      let url: URL
      try {
        url = new URL(req.url ?? '/', 'http://tizhou.invalid')
      } catch {
        sendJson(res, 400, { ok: false, error: '请求地址无效' })
        return
      }
      const pathname = url.pathname
      if (!pathname.startsWith(`${API_PREFIX}/`)) {
        if (method !== 'GET' && method !== 'HEAD') {
          methodNotAllowed(res, {}, 'GET, HEAD')
          return
        }
        if (!staticSite) {
          sendJson(res, 404, {
            ok: false,
            error: '服务端未托管网页端静态文件（请先执行 npm run build:web）'
          })
          return
        }
        staticSite.serve(req, res, pathname, STATIC_SECURITY_HEADERS)
        return
      }
      assertRequestAllowed(req, allowedOrigins, publicHosts)
      const cors = corsHeaders(req, allowedOrigins)
      if (method === 'OPTIONS') {
        // 预检：只有白名单里的来源能拿到 CORS 头；其余来源在上一行已经被 403 拒绝
        res.writeHead(204, cors)
        res.end()
        return
      }
      if (pathname === HEALTH_PATH) {
        if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed(res, cors, 'GET, HEAD')
        return handleHealth(res, cors)
      }
      if (pathname === ANDROID_RELEASE_PATH) {
        if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed(res, cors, 'GET, HEAD')
        const release = readAndroidRelease()
        return sendJson(
          res,
          200,
          { ok: true, available: Boolean(release), ...(release ? { release } : {}) },
          cors
        )
      }
      // 账号接口自己决定哪些要登录：访客创建、注册、登录、恢复码认领对未登录开放
      if (pathname.startsWith(`${API_PREFIX}/auth/`)) {
        const handled = await handleAuthRequest(
          { auth, aiView: aiViewOf, guestLimiter, attemptLimiter, trustProxy, log },
          { req, res, cors, maxBodyBytes },
          pathname,
          method
        )
        if (handled) return
      }

      // 以下接口都必须登录：由令牌解析出身份，之后的读写只落在该用户的学习库与 SSE 通道上
      if (pathname === RPC_PATH) {
        if (method !== 'POST') return methodNotAllowed(res, cors, 'POST')
        return handleRpc(req, res, cors)
      }
      if (pathname === EVENTS_TICKET_PATH) {
        if (method !== 'POST') return methodNotAllowed(res, cors, 'POST')
        return handleEventsTicket(req, res, cors)
      }
      if (pathname === EVENTS_PATH) {
        if (method !== 'GET') return methodNotAllowed(res, cors, 'GET')
        const clientId = url.searchParams.get(CLIENT_ID_QUERY)
        if (!clientId || !CLIENT_ID_PATTERN.test(clientId))
          return sendJson(res, 400, { ok: false, error: '缺少有效的 clientId 参数' }, cors)
        // 长期登录令牌不接受出现在地址里：这里只认一次性票据
        const ticket = url.searchParams.get(SSE_TICKET_QUERY)
        if (!ticket)
          return sendJson(
            res,
            401,
            { ok: false, error: '缺少 SSE 票据，请先用登录令牌换取', code: 'unauthorized' },
            cors
          )
        const ownerId = tickets.redeem(ticket, clientId)
        if (!ownerId)
          return sendJson(
            res,
            401,
            { ok: false, error: 'SSE 票据无效或已过期', code: 'unauthorized' },
            cors
          )
        return handleEvents(req, res, ownerId, clientId, cors)
      }
      if (pathname === OFFLINE_PACKS_PATH) {
        if (method !== 'GET') return methodNotAllowed(res, cors, 'GET')
        return handleOfflinePack(req, res, url, cors)
      }
      if (pathname === QUESTION_FEEDBACK_PATH) {
        if (method !== 'POST') return methodNotAllowed(res, cors, 'POST')
        const session = requireSession(req)
        if (!attemptLimiter.allow(`feedback:${clientAddressOf(req, trustProxy)}`))
          throw new RpcError(429, '反馈过于频繁，请稍后再试', 'rate-limited')
        const parsed = await readJsonBody(req, maxBodyBytes)
        if (!parsed.ok) throw parsed.error
        const body =
          parsed.body !== null && typeof parsed.body === 'object' && !Array.isArray(parsed.body)
            ? (parsed.body as Record<string, unknown>)
            : {}
        try {
          const created = auth.submitQuestionFeedback(session, body)
          return sendJson(res, 200, { ok: true, ...created }, cors)
        } catch (error) {
          if (error instanceof AuthError)
            return sendJson(
              res,
              error.status,
              { ok: false, error: error.message, code: error.code },
              cors
            )
          throw error
        }
      }
      if (pathname === ASSETS_PATH) {
        // 题库图片是全体用户相同的公共内容，且 <img> 发不出 Authorization 头：不要求登录，只受来源校验约束
        if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed(res, cors, 'GET, HEAD')
        return handleAsset(req, res, url, cors)
      }
      sendJson(res, 404, { ok: false, error: '接口不存在' }, cors)
    }

    const listening = createServer((req, res) => {
      handle(req, res).catch((error: unknown) => {
        const cors = corsHeaders(req, allowedOrigins)
        if (error instanceof RpcError) {
          sendFailed(res, error, cors)
          return
        }
        log(
          `服务端内部错误：${error instanceof Error ? (error.stack ?? error.message) : String(error)}`
        )
        sendJson(res, 500, { ok: false, error: '服务端内部错误' }, cors)
      })
    })
    disposers.push(
      () =>
        new Promise<void>((resolveClose) => {
          // 立刻断开保活与 SSE 连接，否则 close 回调要等它们自然超时
          listening.closeAllConnections()
          listening.close(() => resolveClose())
        })
    )
    const maintenance = setInterval(() => {
      for (const [name, task] of [
        ['tickets', () => tickets.sweep()],
        ['guestLimiter', () => guestLimiter.sweep()],
        ['attemptLimiter', () => attemptLimiter.sweep()],
        ['aiDiscoverLimiter', () => aiDiscoverLimiter.sweep()],
        ['ticketLimiter', () => ticketLimiter.sweep()],
        ['runtime', () => sweep()]
      ] as const) {
        try {
          task()
        } catch (error) {
          log(
            `定时维护(${name})异常：${error instanceof Error ? (error.stack ?? error.message) : String(error)}`
          )
        }
      }
    }, MAINTENANCE_INTERVAL_MS)
    maintenance.unref?.()
    disposers.push(() => clearInterval(maintenance))

    const port = options.port ?? 0
    await new Promise<void>((resolveListen, rejectListen) => {
      const onError = (error: Error): void => {
        listening.off('listening', onListening)
        rejectListen(error)
      }
      const onListening = (): void => {
        listening.off('error', onError)
        resolveListen()
      }
      listening.once('error', onError)
      listening.once('listening', onListening)
      listening.listen(port, host)
    })
    const address = listening.address()
    const actualPort = typeof address === 'object' && address ? address.port : port
    const displayHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host

    return {
      port: actualPort,
      origin: `http://${displayHost}:${actualPort}`,
      runtime,
      catalog,
      assetCount: Object.keys(manifest.assets).length,
      get openUserDatabases() {
        return store.size
      },
      close: async () => {
        for (const dispose of disposers.splice(0).reverse()) {
          try {
            await dispose()
          } catch {
            // 关闭阶段的个别失败不影响其余资源释放
          }
        }
      }
    }
  } catch (error) {
    release()
    throw error
  }
}

const INTERNAL_ERROR_LEAK_RE =
  /\b(?:ERR_SQLITE_ERROR|SQLITE_[A-Z0-9_]+|ENOENT|EACCES|EPERM|EISDIR|EBUSY|EMFILE)\b|database disk image is malformed|(?:UNIQUE|FOREIGN KEY|NOT NULL|CHECK) constraint failed|no such (?:table|column):|[A-Za-z]:[\\/]|\/(?:opt|var|etc|home|Users|tmp|root|usr)\//i

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 面向客户端的错误脱敏：业务提示原文返回，原生运行时异常或疑似泄露底层 SQLite/系统路径的异常仅记服务端日志 */
export function sanitizeClientError(error: unknown, log?: (line: string) => void): string {
  const raw = errorMessage(error)
  const isRuntimeError =
    error instanceof TypeError ||
    error instanceof RangeError ||
    error instanceof ReferenceError ||
    error instanceof SyntaxError
  if (isRuntimeError || INTERNAL_ERROR_LEAK_RE.test(raw)) {
    log?.(`拦截内部异常细节：${raw}`)
    return '服务暂时异常，请稍后重试'
  }
  return raw
}

function sendFailed(res: ServerResponse, error: RpcError, cors: Record<string, string>): void {
  const headers = error.status === 429 ? { ...cors, 'Retry-After': '60' } : cors
  sendJson(res, error.status, { ok: false, error: error.message, code: error.code }, headers)
}
