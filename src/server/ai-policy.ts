import type { AiConfigInput, AiConfigView, AiProtocol, AiProvider } from '../shared/contracts'
import type { AiMode, AiPolicyView, AuthIdentity } from '../shared/server-protocol'
import {
  type AiAccessPolicy,
  isLocalProvider,
  parseBaseUrl,
  providerInfo,
  type StoredAiConfig
} from '../main/services/ai'
import type { DatabaseService } from '../main/services/database'

/** AI 环境变量 */
export const AI_ENV = {
  mode: 'TIZHOU_AI_MODE',
  provider: 'TIZHOU_AI_PLATFORM_PROVIDER',
  protocol: 'TIZHOU_AI_PLATFORM_PROTOCOL',
  baseUrl: 'TIZHOU_AI_PLATFORM_BASE_URL',
  model: 'TIZHOU_AI_PLATFORM_MODEL',
  apiKey: 'TIZHOU_AI_PLATFORM_API_KEY',
  temperature: 'TIZHOU_AI_PLATFORM_TEMPERATURE',
  maxTokens: 'TIZHOU_AI_PLATFORM_MAX_TOKENS',
  guestDailyLimit: 'TIZHOU_AI_GUEST_DAILY_LIMIT',
  userDailyLimit: 'TIZHOU_AI_USER_DAILY_LIMIT'
} as const

/** 平台统一配置的模型：Key 只存在于服务端进程的环境变量里，绝不下发 */
export interface PlatformModelConfig {
  provider: AiProvider
  protocol: AiProtocol
  baseUrl: string
  model: string
  apiKey: string
  temperature: number
  maxTokens: number
}

export interface AiPolicyConfig {
  mode: AiMode
  /** 平台模型配置；byok 模式下可以为空 */
  platform?: PlatformModelConfig
  /** 使用平台 Key 时的每日调用上限，访客与注册用户分别配置 */
  guestDailyLimit: number
  userDailyLimit: number
}

const AI_MODES: readonly AiMode[] = ['byok', 'managed', 'hybrid']
const DEFAULTS = {
  provider: 'openai-compatible',
  temperature: 0.3,
  maxTokens: 4096,
  guestDailyLimit: 5,
  userDailyLimit: 30
} as const

function positiveInteger(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name]?.trim()
  if (raw === undefined || raw === '') return fallback
  if (!/^\d{1,7}$/.test(raw) || Number(raw) < 1) throw new Error(`${name} 必须是正整数：${raw}`)
  return Number(raw)
}

/** 从环境变量解析 AI 策略。managed 与 hybrid 必须提供平台模型，缺了直接拒绝启动 */
export function resolveAiPolicy(env: NodeJS.ProcessEnv): AiPolicyConfig {
  const rawMode = env[AI_ENV.mode]?.trim() || 'byok'
  if (!(AI_MODES as readonly string[]).includes(rawMode))
    throw new Error(`${AI_ENV.mode} 只能是 byok、managed 或 hybrid：${rawMode}`)
  const mode = rawMode as AiMode
  const guestDailyLimit = positiveInteger(env, AI_ENV.guestDailyLimit, DEFAULTS.guestDailyLimit)
  const userDailyLimit = positiveInteger(env, AI_ENV.userDailyLimit, DEFAULTS.userDailyLimit)
  const rawKey = env[AI_ENV.apiKey]?.trim()
  if (mode === 'byok' && !rawKey && !env[AI_ENV.baseUrl] && !env[AI_ENV.model])
    return { mode, guestDailyLimit, userDailyLimit }

  const providerRaw = env[AI_ENV.provider]?.trim() || DEFAULTS.provider
  const provider = parseProvider(providerRaw)
  const protocolRaw = env[AI_ENV.protocol]?.trim()
  const protocol = (protocolRaw || providerInfo(provider).protocol) as AiProtocol
  if (
    ![
      'openai-chat',
      'openai-responses',
      'anthropic-messages',
      'google-generate-content',
      'ollama-openai'
    ].includes(protocol)
  )
    throw new Error(`${AI_ENV.protocol} 不是受支持的模型协议：${protocolRaw}`)
  const baseUrlRaw = env[AI_ENV.baseUrl]?.trim()
  if (!baseUrlRaw) throw new Error(`${AI_ENV.baseUrl} 未设置：${mode} 模式需要平台模型的接口地址`)
  let baseUrl: URL
  try {
    baseUrl = parseBaseUrl(baseUrlRaw, provider)
  } catch (error) {
    throw new Error(
      `${AI_ENV.baseUrl} 无效：${error instanceof Error ? error.message : String(error)}`
    )
  }
  const model = env[AI_ENV.model]?.trim()
  if (!model) throw new Error(`${AI_ENV.model} 未设置：${mode} 模式需要平台模型名称`)
  if (!rawKey) throw new Error(`${AI_ENV.apiKey} 未设置：${mode} 模式需要平台模型的 API Key`)
  const temperatureRaw = env[AI_ENV.temperature]?.trim()
  const temperature =
    temperatureRaw === undefined || temperatureRaw === ''
      ? DEFAULTS.temperature
      : Number(temperatureRaw)
  if (!Number.isFinite(temperature))
    throw new Error(`${AI_ENV.temperature} 必须是数字：${temperatureRaw}`)
  const maxTokensRaw = env[AI_ENV.maxTokens]?.trim()
  const maxTokens =
    maxTokensRaw === undefined || maxTokensRaw === '' ? DEFAULTS.maxTokens : Number(maxTokensRaw)
  if (!Number.isInteger(maxTokens) || maxTokens < 256)
    throw new Error(`${AI_ENV.maxTokens} 必须是不小于 256 的整数：${maxTokensRaw}`)
  return {
    mode,
    guestDailyLimit,
    userDailyLimit,
    platform: {
      provider,
      protocol,
      baseUrl: baseUrl.toString().replace(/\/+$/, ''),
      model,
      apiKey: rawKey,
      temperature: Math.max(0, Math.min(2, temperature)),
      maxTokens: Math.min(32768, maxTokens)
    }
  }
}

function parseProvider(raw: string): AiProvider {
  const known = providerInfo(raw as AiProvider)
  if (known.id !== raw) throw new Error(`${AI_ENV.provider} 不是受支持的服务类型：${raw}`)
  return known.id
}

/**
 * 服务端 AI 策略：决定每个用户「用谁的 Key、哪个模型、每天能用多少次」。
 * 平台 Key 只在这个模块里被读取，经 AiService 直接发往模型服务，不会出现在任何响应或日志中
 */
export class AiPolicy {
  constructor(
    readonly config: AiPolicyConfig,
    private readonly usedToday: (userId: string) => number
  ) {
    // managed 与 hybrid 迟早要用平台模型：缺了就在启动时拒绝，而不是等某个用户第一次用 AI 才报错
    if (config.mode !== 'byok' && !config.platform)
      throw new Error(
        `AI 模式为 ${config.mode}，但没有配置平台模型（TIZHOU_AI_PLATFORM_*），无法启动`
      )
  }

  private hasUserKey(database: DatabaseService): boolean {
    const encrypted = database.getAiRecord()?.encrypted_key
    return typeof encrypted === 'string' && encrypted.length > 0
  }

  /** 当前用户实际使用谁的 Key */
  keySource(database: DatabaseService): AiPolicyView['keySource'] {
    switch (this.config.mode) {
      case 'managed':
        return 'platform'
      case 'hybrid':
        return this.hasUserKey(database) ? 'user' : 'platform'
      default:
        return this.hasUserKey(database) ? 'user' : 'none'
    }
  }

  /** 这次请求会不会花平台的 Key */
  usesPlatformKey(database: DatabaseService): boolean {
    return this.keySource(database) === 'platform'
  }

  dailyLimitFor(kind: AuthIdentity['kind']): number {
    return kind === 'guest' ? this.config.guestDailyLimit : this.config.userDailyLimit
  }

  viewFor(identity: AuthIdentity, database: DatabaseService): AiPolicyView {
    const keySource = this.keySource(database)
    const usedToday = this.usedToday(identity.userId)
    return {
      mode: this.config.mode,
      keySource,
      dailyLimit: keySource === 'platform' ? this.dailyLimitFor(identity.kind) : null,
      usedToday: keySource === 'platform' ? usedToday : 0
    }
  }

  /** 绑定到某个用户学习库的访问策略，交给该用户的 AiService */
  forUser(database: DatabaseService): AiAccessPolicy {
    const config = this.config
    const platformTarget = (): { config: StoredAiConfig; apiKey: string } | undefined => {
      const platform = config.platform
      if (!platform) return undefined
      return {
        config: {
          provider: platform.provider,
          protocol: platform.protocol,
          baseUrl: platform.baseUrl,
          model: platform.model,
          temperature: platform.temperature,
          maxTokens: platform.maxTokens
        },
        apiKey: platform.apiKey
      }
    }
    const platformView = (): AiConfigView => {
      const target = platformTarget()
      if (!target) throw new Error('平台模型未配置')
      // 平台 Key 一直在服务端手里，对用户而言恒为「已配置、可用」；探活状态属于平台，不冒充成用户的
      return { ...target.config, hasApiKey: true, verified: true, keySource: 'platform' }
    }
    const usesPlatform = (): boolean => this.keySource(database) === 'platform'
    return {
      viewConfig: (userConfig) => (usesPlatform() ? platformView() : userConfig),
      resolveTarget: () => (usesPlatform() ? platformTarget() : undefined),
      assertCanSave: (input: AiConfigInput) => {
        if (config.mode === 'managed')
          throw new Error('本服务由平台统一提供模型，无需也不支持配置个人 API Key')
        // 本机模型服务只允许回环地址：放在服务器上，等于让任何登录用户指挥服务器访问它自己的任意端口
        if (isLocalProvider(input.provider))
          throw new Error('网页端不能连接本机模型服务，请选择云端模型服务')
      }
    }
  }
}
