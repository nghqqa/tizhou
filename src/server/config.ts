import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { resolveAiPolicy, type AiPolicyConfig } from './ai-policy'
import type { AuthServerOptions } from './http-server'
import { flagString, type CliFlags } from './cli'

/** Node 服务端的默认端口与监听地址：默认只监听本机回环地址，对外服务需显式 --host 0.0.0.0 */
export const DEFAULT_SERVER_PORT = 8787
export const DEFAULT_SERVER_HOST = '127.0.0.1'

/** 服务端数据目录（相对启动目录）：auth.sqlite、users/<userId>.sqlite、backups/ 与数据目录主密钥 secret.key */
export const DEFAULT_DATA_DIR = 'server-data'
/** 题库发布产物目录（相对启动目录）：server:build-bank 的默认输出，也是服务端默认读取的位置 */
export const DEFAULT_BANK_DIR = 'server-data/catalog'
/** 网页端构建产物目录：存在时由服务端单端口托管（生产部署与开发模式一致） */
export const DEFAULT_STATIC_DIR = 'dist-web'
/** 启动目录下的环境变量文件：存在时在读取任何配置之前加载（Node 原生 loadEnvFile，不引入依赖） */
export const DOT_ENV_FILE = '.env'

export const SERVER_ENV = {
  port: 'TIZHOU_PORT',
  host: 'TIZHOU_HOST',
  dataDir: 'TIZHOU_DATA_DIR',
  bankDir: 'TIZHOU_BANK_DIR',
  staticDir: 'TIZHOU_STATIC_DIR',
  /** 允许跨域访问服务端的网页来源，逗号分隔；不设置时只允许同源与默认 Capacitor WebView 来源 */
  webOrigins: 'TIZHOU_WEB_ORIGIN',
  /** 允许作为请求 Host 头访问服务端的公开主机名（可选带端口），逗号分隔；
   *  用于独立域名后端（api.tizhou.com）或局域网 IP（192.168.1.5:8787）接收 Capacitor App / 跨域请求 */
  publicHosts: 'TIZHOU_PUBLIC_HOSTS',
  sessionTtlDays: 'TIZHOU_SESSION_TTL_DAYS',
  guestTtlDays: 'TIZHOU_GUEST_TTL_DAYS',
  recoveryCodeTtlDays: 'TIZHOU_RECOVERY_CODE_TTL_DAYS',
  guestRetentionDays: 'TIZHOU_GUEST_RETENTION_DAYS',
  guestRateLimit: 'TIZHOU_AUTH_RATE_LIMIT',
  attemptRateLimit: 'TIZHOU_AUTH_ATTEMPT_RATE_LIMIT',
  maxOpenUsers: 'TIZHOU_MAX_OPEN_USERS',
  trustProxy: 'TIZHOU_TRUST_PROXY'
} as const

export interface ServerConfig {
  host: string
  port: number
  /** 服务端数据目录（绝对路径） */
  dataDir: string
  /** 题库发布产物目录（绝对路径）：catalog.sqlite + asset-manifest.json + assets/ */
  bankDir: string
  /** 网页端静态产物目录；undefined 表示不托管静态站点（纯接口模式） */
  staticDir: string | undefined
  /** 允许跨域访问的来源列表（形如 https://tizhou.example.com 或 capacitor://localhost），不含通配符 */
  allowedOrigins: string[]
  /** 允许作为 Host 头访问服务端的公开主机白名单（形如 api.tizhou.com 或 192.168.1.5:8787），不含协议与通配符 */
  publicHosts: string[]
  /** AI 策略（TIZHOU_AI_MODE 与 TIZHOU_AI_PLATFORM_*） */
  aiPolicy: AiPolicyConfig
  /** 账号、会话与限流参数；未设置的项为 undefined，由服务端取默认值 */
  auth: AuthServerOptions
}

function parsePort(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw === '') return fallback
  if (!/^\d{1,5}$/.test(raw)) throw new Error(`端口必须是 0 到 65535 的整数：${raw}`)
  const port = Number(raw)
  if (port > 65535) throw new Error(`端口必须是 0 到 65535 的整数：${raw}`)
  return port
}

function parseOrigins(raw: string | undefined): string[] {
  if (!raw) return []
  return raw
    .split(',')
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0)
    .map((origin) => {
      let parsed: URL
      try {
        parsed = new URL(origin)
      } catch {
        throw new Error(`${SERVER_ENV.webOrigins} 里存在非法来源：${origin}`)
      }
      // 放行 http(s) 与 capacitor 自定义 scheme；只接受「协议 + 主机 + 可选端口」的纯来源，拒绝路径与通配符
      const isHttp = parsed.protocol === 'http:' || parsed.protocol === 'https:'
      const isCapacitor = parsed.protocol === 'capacitor:'
      const validHttp = isHttp && parsed.origin === origin
      const validCapacitor =
        isCapacitor &&
        parsed.host.length > 0 &&
        !parsed.username &&
        !parsed.password &&
        (parsed.pathname === '' || parsed.pathname === '/') &&
        !parsed.search &&
        !parsed.hash &&
        `${parsed.protocol}//${parsed.host}` === origin
      if (!validHttp && !validCapacitor)
        throw new Error(
          `${SERVER_ENV.webOrigins} 里的来源必须形如 https://tizhou.example.com 或 capacitor://localhost（不含路径、斜杠或通配符）：${origin}`
        )
      return origin
    })
}

function parsePublicHosts(raw: string | undefined): string[] {
  if (!raw) return []
  const hosts = raw
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry.length > 0)
    .map((entry) => {
      if (entry.includes('://') || entry.includes('/') || entry.includes('*') || /\s/.test(entry)) {
        throw new Error(
          `${SERVER_ENV.publicHosts} 里的主机必须形如 api.tizhou.com 或 192.168.1.5:8787（不含协议、路径或通配符）：${entry}`
        )
      }
      let parsed: URL
      try {
        parsed = new URL(`http://${entry}`)
      } catch {
        throw new Error(`${SERVER_ENV.publicHosts} 里存在非法主机：${entry}`)
      }
      const normalizedWithDefaultPort = parsed.port
        ? parsed.host.toLowerCase()
        : parsed.hostname.toLowerCase()
      const explicitPort80 =
        entry.endsWith(':80') && parsed.hostname.toLowerCase() + ':80' === entry
      if (
        !parsed.hostname ||
        parsed.username ||
        parsed.password ||
        parsed.pathname !== '/' ||
        parsed.search ||
        parsed.hash ||
        (normalizedWithDefaultPort !== entry && !explicitPort80)
      ) {
        throw new Error(
          `${SERVER_ENV.publicHosts} 里的主机必须形如 api.tizhou.com 或 192.168.1.5:8787（不含协议、路径或通配符）：${entry}`
        )
      }
      return entry
    })
  return [...new Set(hosts)]
}

function positiveNumber(env: NodeJS.ProcessEnv, name: string, integer = false): number | undefined {
  const raw = env[name]?.trim()
  if (raw === undefined || raw === '') return undefined
  const value = Number(raw)
  const valid = Number.isFinite(value) && value > 0 && (!integer || Number.isInteger(value))
  if (!valid) throw new Error(`${name} 必须是${integer ? '正整数' : '正数'}：${raw}`)
  return value
}

function parseAuthOptions(env: NodeJS.ProcessEnv): AuthServerOptions {
  const trustProxy = env[SERVER_ENV.trustProxy]?.trim()
  if (trustProxy !== undefined && trustProxy !== '' && trustProxy !== '0' && trustProxy !== '1')
    throw new Error(`${SERVER_ENV.trustProxy} 只能是 0 或 1：${trustProxy}`)
  return {
    sessionTtlDays: positiveNumber(env, SERVER_ENV.sessionTtlDays),
    guestTtlDays: positiveNumber(env, SERVER_ENV.guestTtlDays),
    recoveryCodeTtlDays: positiveNumber(env, SERVER_ENV.recoveryCodeTtlDays),
    guestRetentionDays: positiveNumber(env, SERVER_ENV.guestRetentionDays),
    guestPerMinute: positiveNumber(env, SERVER_ENV.guestRateLimit, true),
    attemptsPerMinute: positiveNumber(env, SERVER_ENV.attemptRateLimit, true),
    maxOpenUsers: positiveNumber(env, SERVER_ENV.maxOpenUsers, true),
    trustProxy: trustProxy === undefined || trustProxy === '' ? undefined : trustProxy === '1'
  }
}

/**
 * 加载启动目录下的 .env（如果存在），返回是否加载了文件。
 * 已在环境里设置的变量优先，文件只补缺（Node 原生 loadEnvFile 的规则）。
 * 文件不存在是正常情况；其他读取错误（格式不对、无权限）如实抛出，避免带着半套配置启动
 */
export function loadDotEnv(directory: string = process.cwd()): boolean {
  const path = resolve(directory, DOT_ENV_FILE)
  if (!existsSync(path)) return false
  try {
    process.loadEnvFile(path)
  } catch (error) {
    throw new Error(
      `环境变量文件 ${path} 无法加载：${error instanceof Error ? error.message : String(error)}`
    )
  }
  return true
}

/** 命令行 > 环境变量 > 默认值 */
export function resolveServerConfig(
  flags: CliFlags,
  env: NodeJS.ProcessEnv = process.env
): ServerConfig {
  const webFlag = flagString(flags, 'web')
  const defaultStatic = existsSync(resolve(DEFAULT_STATIC_DIR)) ? DEFAULT_STATIC_DIR : undefined
  // --web 显式传空字符串表示关闭静态托管（纯接口模式）；环境变量为空或没设置时照旧自动检测 dist-web
  const staticDir =
    webFlag === '' ? undefined : webFlag || env[SERVER_ENV.staticDir]?.trim() || defaultStatic
  const port = parsePort(flagString(flags, 'port') ?? env[SERVER_ENV.port], DEFAULT_SERVER_PORT)
  return {
    host: flagString(flags, 'host') ?? env[SERVER_ENV.host] ?? DEFAULT_SERVER_HOST,
    port,
    dataDir: resolve(flagString(flags, 'data') ?? env[SERVER_ENV.dataDir] ?? DEFAULT_DATA_DIR),
    bankDir: resolve(flagString(flags, 'bank') ?? env[SERVER_ENV.bankDir] ?? DEFAULT_BANK_DIR),
    staticDir: staticDir === undefined ? undefined : resolve(staticDir),
    allowedOrigins: parseOrigins(flagString(flags, 'origins') ?? env[SERVER_ENV.webOrigins]),
    publicHosts: parsePublicHosts(flagString(flags, 'public-hosts') ?? env[SERVER_ENV.publicHosts]),
    aiPolicy: resolveAiPolicy(env),
    auth: parseAuthOptions(env)
  }
}
