import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { flagString, type CliFlags } from './cli'

/** Node 服务端的默认端口与监听地址：默认只监听本机回环地址。
 *  本阶段没有登录鉴权（Phase 3 才引入账号与隔离），对外暴露必须由部署者显式 --host 0.0.0.0 */
export const DEFAULT_SERVER_PORT = 8787
export const DEFAULT_SERVER_HOST = '127.0.0.1'

/** 服务端数据目录（相对启动目录）：用户库 workbench.sqlite、backups/、数据目录主密钥 secret.key */
export const DEFAULT_DATA_DIR = 'server-data'
/** 题库发布产物目录（相对启动目录）：server:build-bank 的默认输出，也是服务端默认读取的位置 */
export const DEFAULT_BANK_DIR = 'server-data/catalog'
/** 网页端构建产物目录：存在时由服务端单端口托管（生产部署与开发模式一致） */
export const DEFAULT_STATIC_DIR = 'dist-web'

export const SERVER_ENV = {
  port: 'TIZHOU_PORT',
  host: 'TIZHOU_HOST',
  dataDir: 'TIZHOU_DATA_DIR',
  bankDir: 'TIZHOU_BANK_DIR',
  staticDir: 'TIZHOU_STATIC_DIR',
  /** 允许跨域访问服务端的网页来源，逗号分隔；不设置时只允许同源（开发代理与单端口部署都是同源） */
  webOrigins: 'TIZHOU_WEB_ORIGIN'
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
  /** 允许跨域访问的来源列表（形如 https://tizhou.example.com），不含通配符 */
  allowedOrigins: string[]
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
      // 只接受「协议 + 主机 + 端口」的纯来源：带路径或通配符的写法永远比对不上，等于静默失效，直接拒绝
      if (!/^https?:$/.test(parsed.protocol) || parsed.origin !== origin)
        throw new Error(
          `${SERVER_ENV.webOrigins} 里的来源必须形如 https://tizhou.example.com（不含路径、斜杠或通配符）：${origin}`
        )
      return origin
    })
}

/** 命令行 > 环境变量 > 默认值 */
export function resolveServerConfig(
  flags: CliFlags,
  env: NodeJS.ProcessEnv = process.env
): ServerConfig {
  const staticFlag = flagString(flags, 'web') ?? env[SERVER_ENV.staticDir]
  const defaultStatic = existsSync(resolve(DEFAULT_STATIC_DIR)) ? DEFAULT_STATIC_DIR : undefined
  const staticDir = staticFlag !== undefined && staticFlag !== '' ? staticFlag : defaultStatic
  const port = parsePort(flagString(flags, 'port') ?? env[SERVER_ENV.port], DEFAULT_SERVER_PORT)
  return {
    host: flagString(flags, 'host') ?? env[SERVER_ENV.host] ?? DEFAULT_SERVER_HOST,
    port,
    dataDir: resolve(flagString(flags, 'data') ?? env[SERVER_ENV.dataDir] ?? DEFAULT_DATA_DIR),
    bankDir: resolve(flagString(flags, 'bank') ?? env[SERVER_ENV.bankDir] ?? DEFAULT_BANK_DIR),
    staticDir: staticDir === undefined ? undefined : resolve(staticDir),
    allowedOrigins: parseOrigins(flagString(flags, 'origins') ?? env[SERVER_ENV.webOrigins])
  }
}
