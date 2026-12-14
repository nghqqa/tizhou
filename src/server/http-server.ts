import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { join, resolve } from 'node:path'
import type { AppSettings, BootstrapData, ServerRuntimeInfo, VaultInfo } from '../shared/contracts'
import {
  API_PREFIX,
  ASSETS_PATH,
  CLIENT_ID_HEADER,
  CLIENT_ID_QUERY,
  EVENTS_PATH,
  HEALTH_PATH,
  RPC_PATH,
  type RpcRequestBody
} from '../shared/server-protocol'
import { isWebRpcAllowed } from '../shared/rpc-policy'
import type { BusinessContext, WorkbenchPushEvent } from '../main/ipc/types'
import { AiService } from '../main/services/ai'
import { AgentRuntime } from '../main/services/agent-runtime'
import type { SecretCipher } from '../main/services/secret-cipher'
import { DatabaseService } from '../main/services/database'
import { StudyService } from '../main/services/study'
import { VaultService } from '../main/services/vault'
import { isWithin } from '../main/utils/common'
import {
  ASSET_MANIFEST_FILE,
  ASSETS_DIR_NAME,
  AssetPathError,
  CATALOG_FILE,
  type AssetManifest,
  isAssetManifest,
  isSafeManifestFile,
  isSafeManifestKey,
  resolveVaultAssetPath
} from './bank/assets'
import {
  type CatalogSummary,
  readCatalogSummary,
  syncCatalogIntoUserDatabase
} from './bank/catalog'
import { EventHub, type SseChannel } from './events'
import { RpcError, createWebHandlerTable, parseRpcRequest } from './rpc'
import { resolveSecretCipher } from './secret-key'
import { StaticSite } from './static-files'

/** RPC 请求体上限：笔记、草稿、对话都不大，超过这个量级只可能是误用或攻击 */
const DEFAULT_MAX_BODY_BYTES = 4 * 1024 * 1024
/** SSE 心跳间隔：让中间代理与浏览器知道连接仍然活着 */
const DEFAULT_HEARTBEAT_MS = 15_000
/** 单条 SSE 连接待写缓冲上限：客户端长时间不读时直接断开，由 EventSource 自动重连 */
const MAX_SSE_BUFFER_BYTES = 4 * 1024 * 1024
/** 附件缓存一天并配合 ETag 协商：题库重新发布后最晚一天内看到新图 */
const ASSET_CACHE_CONTROL = 'public, max-age=86400'

const CLIENT_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/
const STATIC_SECURITY_HEADERS = { 'X-Content-Type-Options': 'nosniff' } as const

export interface WorkbenchServerOptions {
  /** 题库发布产物目录：catalog.sqlite + asset-manifest.json + assets/ */
  bankDir: string
  /** 服务端数据目录：用户库、备份与（环境变量缺省时的）主密钥 */
  dataDir: string
  /** 监听端口；0 表示随机端口（测试用） */
  port?: number
  /** 监听地址，默认只监听本机回环地址 */
  host?: string
  /** 网页端静态产物目录；undefined 表示不托管静态站点 */
  staticDir?: string
  /** 允许跨域访问的来源；缺省只允许同源 */
  allowedOrigins?: string[]
  heartbeatMs?: number
  maxBodyBytes?: number
  log?: (line: string) => void
  /** 显式提供主密钥（测试注入）；缺省按环境变量与数据目录解析 */
  cipher?: SecretCipher
  /** 测试注入：替换默认装配的业务服务 */
  services?: Partial<Pick<BusinessContext, 'ai' | 'agent' | 'study' | 'database' | 'vaults'>>
}

export interface WorkbenchServerHandle {
  port: number
  origin: string
  /** 服务端版本号与只读题库信息 */
  runtime: ServerRuntimeInfo
  catalog: CatalogSummary
  assetCount: number
  /** 本次启动是否重新同步了题库表 */
  catalogSynced: boolean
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

function sendJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
  headers: Record<string, string> = {}
): void {
  // 响应头已发出（如 SSE 中途出错）时只能断开连接，不能再写一份 JSON 进去
  if (res.headersSent) {
    res.destroy()
    return
  }
  const body = Buffer.from(JSON.stringify(payload), 'utf8')
  res.writeHead(status, {
    ...headers,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  })
  res.end(body)
}

/** 本机回环主机名（任意端口）：开发、验证与 Vite 开发代理都以这些主机名访问服务端 */
const LOOPBACK_HOST_PATTERN = /^(127\.0\.0\.1|localhost|\[::1\])(:\d{1,5})?$/

function originHostOf(origin: string): string | undefined {
  try {
    return new URL(origin).host.toLowerCase()
  } catch {
    return undefined
  }
}

/**
 * 请求是否来自允许的站点。本阶段没有登录态，这两道检查挡住的是
 * 「用户浏览器里别的网页向本机服务端发请求」：
 * 1. Host 必须是本机回环地址或跨域白名单里的主机。只看 Origin 挡不住 DNS 重绑定：
 *    攻击者的域名解析到本机之后，页面对自己域名下请求既是「同源」又带着合法 Origin；
 * 2. 浏览器带 Origin 的请求，来源必须与 Host 一致（同源）或明确在跨域白名单里（跨站请求伪造）。
 * 不带 Origin 的请求（curl、同源页面的图片加载）只受第 1 条约束。
 */
function isRequestAllowed(req: IncomingMessage, allowedOrigins: readonly string[]): boolean {
  const host = String(req.headers.host ?? '').toLowerCase()
  if (!host) return false
  if (
    !LOOPBACK_HOST_PATTERN.test(host) &&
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
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': `Content-Type, ${CLIENT_ID_HEADER}, Authorization`,
    'Access-Control-Max-Age': '600'
  }
}

function assertRequestAllowed(req: IncomingMessage, allowedOrigins: readonly string[]): void {
  if (!isRequestAllowed(req, allowedOrigins)) throw new RpcError(403, '请求来源不被允许')
}

function readClientId(req: IncomingMessage): string | undefined {
  // Node 把请求头名统一成小写，必须按小写名取值
  const raw = req.headers[CLIENT_ID_HEADER.toLowerCase()]
  const value = Array.isArray(raw) ? raw[0] : raw
  // 标识不合法时当作没有：请求照常处理，只是流式事件无处投递
  return typeof value === 'string' && CLIENT_ID_PATTERN.test(value) ? value : undefined
}

/** 读取请求体并限制大小；超限后立刻拒绝并停止缓冲，后续分片直接丢弃 */
function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolveBody, reject) => {
    const declared = Number(req.headers['content-length'])
    if (Number.isFinite(declared) && declared > limit) {
      reject(new RpcError(413, '请求体过大'))
      req.resume()
      return
    }
    const chunks: Buffer[] = []
    let size = 0
    let overflowed = false
    req.on('data', (chunk: Buffer) => {
      if (overflowed) return
      size += chunk.length
      if (size > limit) {
        overflowed = true
        chunks.length = 0
        reject(new RpcError(413, '请求体过大'))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (!overflowed) resolveBody(Buffer.concat(chunks))
    })
    req.on('error', (error: unknown) => {
      if (!overflowed) reject(error)
    })
  })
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

/** 创建并监听题舟 Node 服务端（白名单 RPC + SSE + 附件 + 静态站点），返回句柄供调用方关闭 */
export async function createWorkbenchServer(
  options: WorkbenchServerOptions
): Promise<WorkbenchServerHandle> {
  const log = options.log ?? (() => {})
  const bankDir = resolve(options.bankDir)
  const dataDir = resolve(options.dataDir)
  const catalogPath = join(bankDir, CATALOG_FILE)
  if (!existsSync(catalogPath))
    throw new Error(
      `未找到题库文件 ${catalogPath}。请先构建题库：npm run server:build-bank -- --vault <Markdown 题库目录> --out ${bankDir}`
    )
  const catalog = readCatalogSummary(catalogPath)
  const manifest = loadAssetManifest(join(bankDir, ASSET_MANIFEST_FILE))
  // 清单与题库必须出自同一次构建，否则会出现「题目在、图不在」的静默坏图
  if (manifest.fingerprint !== catalog.fingerprint || manifest.bankId !== catalog.bankId)
    throw new Error(
      `题库 ${catalogPath} 与附件清单不匹配（可能上次构建被中断），请重新执行：npm run server:build-bank -- --vault <Markdown 题库目录> --out ${bankDir}`
    )
  const assetsRoot = join(bankDir, ASSETS_DIR_NAME)

  const userDatabasePath = join(dataDir, 'workbench.sqlite')
  const sync = syncCatalogIntoUserDatabase({ userDatabasePath, catalogPath })
  log(
    sync.synced
      ? `已把题库「${catalog.vault.name}」同步进用户库（${sync.questionCount} 题 · ${sync.documentCount} 文档）`
      : `用户库中的题库已是最新（${sync.questionCount} 题 · ${sync.documentCount} 文档）`
  )

  // 本阶段服务端只有一个用户库；业务服务与桌面端是同一批类，只把加密器换成纯 Node 实现
  const database =
    options.services?.database ??
    new DatabaseService(userDatabasePath, dataDir, join(dataDir, 'backups'))
  const vaults = options.services?.vaults ?? new VaultService(database)
  const cipher = options.cipher ?? resolveSecretCipher(process.env, dataDir, log)
  const ai = options.services?.ai ?? new AiService(database, cipher)
  const study = options.services?.study ?? new StudyService(database, ai)
  const agent = options.services?.agent ?? new AgentRuntime(database, study, ai)
  const hub = new EventHub()

  const version = readServerVersion()
  const runtime: ServerRuntimeInfo = {
    version,
    startedAt: new Date().toISOString(),
    bank: { id: catalog.bankId, fingerprint: catalog.fingerprint, builtAt: catalog.builtAt }
  }
  // 网页端 bootstrap：不重新解析题库（题库是只读产物），只汇报工作台数据、设置与运行时标记
  const bootstrap = (): BootstrapData => ({
    dashboard: database.getDashboard(),
    settings: database.getAppSettings(),
    vault: database.getActiveVault() ?? fallbackVaultInfo(catalog),
    ai: ai.getConfig(),
    runtime
  })
  const baseContext: Omit<BusinessContext, 'pushEvent'> = {
    database,
    vaults,
    ai,
    study,
    agent,
    isE2EMode: false,
    // 设置保存后通知其他标签页同步（本阶段单用户，推给全部在线连接）
    onSettingsSaved: (saved: AppSettings) => {
      hub.broadcastSettings(saved)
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

  const staticSite = options.staticDir ? new StaticSite(options.staticDir) : undefined
  const allowedOrigins = options.allowedOrigins ?? []
  const heartbeatMs = options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES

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
          questionCount: sync.questionCount,
          documentCount: sync.documentCount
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
    const clientId = readClientId(req)
    // 强制 JSON 内容类型：跨站页面用 text/plain 发的「简单请求」不会触发预检，这里直接挡掉
    const contentType = String(req.headers['content-type'] ?? '').toLowerCase()
    if (!contentType.startsWith('application/json')) {
      sendJson(res, 415, { ok: false, error: '请求体必须是 application/json' }, cors)
      return
    }
    let body: unknown
    try {
      const raw = await readBody(req, maxBodyBytes)
      try {
        body = raw.length > 0 ? JSON.parse(raw.toString('utf8')) : undefined
      } catch {
        throw new RpcError(400, '请求体不是合法的 JSON')
      }
    } catch (error) {
      if (error instanceof RpcError) {
        sendJson(res, error.status, { ok: false, error: error.message }, cors)
        return
      }
      throw error
    }
    const request = parseRpcRequest(body as RpcRequestBody)
    // 先过白名单再分发：纯业务工厂里仍有 vault.connect 这类受限方法，未过白名单绝不触碰处理器表
    if (!isWebRpcAllowed(request.method)) {
      log(`拒绝网页端不可用的方法：${JSON.stringify(request.method)}`)
      sendJson(res, 403, { ok: false, error: `方法「${request.method}」在网页端不可用` }, cors)
      return
    }
    // 每个请求一份轻量上下文：流式事件只会路由到发起本次请求的 clientId
    const pushEvent = (event: WorkbenchPushEvent): void => {
      if (clientId !== undefined) hub.push(clientId, event)
    }
    const handlers = createWebHandlerTable({ ...baseContext, pushEvent }, { bootstrap })
    try {
      const result = await handlers[request.method]!(request.params as never)
      sendJson(res, 200, { ok: true, result }, cors)
    } catch (error) {
      // 业务处理器抛出的是面向用户的提示（如「确认文字不匹配」「当前筛选条件下没有可用题目」）。
      // 这类预期内的失败走 HTTP 200 + ok:false 信封：浏览器不会把它当成资源加载失败写进控制台，
      // 与桌面端 IPC 拒绝的表现一致；协议层错误（JSON 不合法、越权、超限）才使用 4xx 状态码
      const message = error instanceof Error ? error.message : String(error)
      sendJson(res, 200, { ok: false, error: message }, cors)
    }
  }

  const handleEvents = (
    req: IncomingMessage,
    res: ServerResponse,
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
      }
    }
    const unregister = hub.register(clientId, channel)
    const heartbeat = setInterval(() => {
      if (open) res.write(': ping\n\n')
    }, heartbeatMs)
    heartbeat.unref()
    const cleanup = (): void => {
      if (!open) return
      open = false
      clearInterval(heartbeat)
      unregister()
    }
    // 浏览器关闭标签页或断网时清理连接表与定时器
    res.on('close', cleanup)
    req.on('error', cleanup)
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
    const stream = createReadStream(located.filePath)
    stream.on('error', () => res.destroy())
    stream.pipe(res)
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
    assertRequestAllowed(req, allowedOrigins)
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
    if (pathname === RPC_PATH) {
      if (method !== 'POST') return methodNotAllowed(res, cors, 'POST')
      return handleRpc(req, res, cors)
    }
    if (pathname === EVENTS_PATH) {
      if (method !== 'GET') return methodNotAllowed(res, cors, 'GET')
      const clientId = url.searchParams.get(CLIENT_ID_QUERY)
      if (!clientId || !CLIENT_ID_PATTERN.test(clientId))
        return sendJson(res, 400, { ok: false, error: '缺少有效的 clientId 参数' }, cors)
      return handleEvents(req, res, clientId, cors)
    }
    if (pathname === ASSETS_PATH) {
      if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed(res, cors, 'GET, HEAD')
      return handleAsset(req, res, url, cors)
    }
    sendJson(res, 404, { ok: false, error: '接口不存在' }, cors)
  }

  const server: Server = createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error)
      if (error instanceof RpcError) {
        sendJson(
          res,
          error.status,
          { ok: false, error: error.message },
          corsHeaders(req, allowedOrigins)
        )
        return
      }
      log(
        `服务端内部错误：${error instanceof Error ? (error.stack ?? error.message) : String(error)}`
      )
      sendJson(res, 500, { ok: false, error: '服务端内部错误' })
    })
  })

  const port = options.port ?? 0
  const host = options.host ?? '127.0.0.1'
  await new Promise<void>((resolveListen, rejectListen) => {
    const onError = (error: Error): void => {
      server.off('listening', onListening)
      rejectListen(error)
    }
    const onListening = (): void => {
      server.off('error', onError)
      resolveListen()
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(port, host)
  })
  const address = server.address()
  const actualPort = typeof address === 'object' && address ? address.port : port
  const displayHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host

  return {
    port: actualPort,
    origin: `http://${displayHost}:${actualPort}`,
    runtime,
    catalog,
    assetCount: Object.keys(manifest.assets).length,
    catalogSynced: sync.synced,
    close: async () => {
      await new Promise<void>((resolveClose) => {
        server.close(() => resolveClose())
        // 立刻断开保活与 SSE 连接，否则 close 回调要等它们自然超时
        server.closeAllConnections()
      })
      try {
        database.close()
      } catch {
        // 连接已关闭
      }
    }
  }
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
