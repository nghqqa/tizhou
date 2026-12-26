import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import type { AiProtocol, AiProvider, AiProviderInfo } from '../../../shared/contracts'

/** 已存模型配置（不含密钥）：导出供单测构造多模态请求体 */
export interface StoredAiConfig {
  provider: AiProvider
  protocol: AiProtocol
  baseUrl: string
  model: string
  temperature: number
  maxTokens: number
}

export interface RequestSpec {
  endpoint: string
  headers: Record<string, string>
  body: Record<string, unknown>
}

export const PROVIDERS: AiProviderInfo[] = [
  {
    id: 'deepseek',
    name: 'DeepSeek',
    protocol: 'openai-chat',
    defaultBaseUrl: 'https://api.deepseek.com',
    defaultModel: 'deepseek-v4-flash',
    local: false,
    apiKeyRequired: true
  },
  {
    id: 'moonshot',
    name: 'Moonshot Kimi',
    protocol: 'openai-chat',
    defaultBaseUrl: 'https://api.moonshot.cn/v1',
    defaultModel: 'kimi-k2.5',
    local: false,
    apiKeyRequired: true
  },
  {
    id: 'minimax',
    name: 'MiniMax',
    protocol: 'openai-chat',
    defaultBaseUrl: 'https://api.minimaxi.com/v1',
    defaultModel: 'MiniMax-M2.7',
    local: false,
    apiKeyRequired: true
  },
  {
    id: 'qwen',
    name: '通义千问',
    protocol: 'openai-chat',
    defaultBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    defaultModel: 'qwen-plus',
    local: false,
    apiKeyRequired: true
  },
  {
    id: 'zhipu',
    name: '智谱 GLM',
    protocol: 'openai-chat',
    defaultBaseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    defaultModel: 'glm-4.7-flash',
    local: false,
    apiKeyRequired: true
  },
  {
    id: 'doubao',
    name: '豆包 Ark',
    protocol: 'openai-chat',
    defaultBaseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    defaultModel: 'doubao-seed-1-6-250615',
    local: false,
    apiKeyRequired: true
  },
  {
    id: 'openai',
    name: 'OpenAI',
    protocol: 'openai-responses',
    defaultBaseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-5-mini',
    local: false,
    apiKeyRequired: true
  },
  {
    id: 'anthropic',
    name: 'Anthropic',
    protocol: 'anthropic-messages',
    defaultBaseUrl: 'https://api.anthropic.com',
    defaultModel: 'claude-sonnet-4-6',
    local: false,
    apiKeyRequired: true
  },
  {
    id: 'google',
    name: 'Google Gemini',
    protocol: 'google-generate-content',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com',
    defaultModel: 'gemini-3.6-flash',
    local: false,
    apiKeyRequired: true
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    protocol: 'openai-chat',
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'openai/gpt-5-mini',
    local: false,
    apiKeyRequired: true
  },
  {
    id: 'ollama',
    name: 'Ollama 本地服务',
    protocol: 'ollama-openai',
    defaultBaseUrl: 'http://127.0.0.1:11434',
    defaultModel: 'qwen3:8b',
    local: true,
    apiKeyRequired: false
  },
  {
    id: 'lmstudio',
    name: 'LM Studio 本地服务',
    protocol: 'openai-chat',
    defaultBaseUrl: 'http://127.0.0.1:1234/v1',
    defaultModel: 'local-model',
    local: true,
    apiKeyRequired: false
  },
  {
    id: 'openai-compatible',
    name: '自定义 OpenAI 兼容服务',
    protocol: 'openai-chat',
    defaultBaseUrl: 'https://api.example.com/v1',
    defaultModel: 'model-name',
    local: false,
    apiKeyRequired: true
  }
]

export function providerInfo(provider: AiProvider): AiProviderInfo {
  return PROVIDERS.find((item) => item.id === provider) ?? PROVIDERS[0]!
}

/** 服务类型是否属于「本机模型」（Ollama、LM Studio）：只允许回环地址，在服务器上不能由用户指定 */
export function isLocalProvider(provider: AiProvider): boolean {
  return providerInfo(provider).local
}

export function normalizeHostname(hostname: string): string {
  return hostname.replace(/^\[/, '').replace(/\]$/, '').toLowerCase()
}

export function hostnameOf(baseUrl: string): string {
  try {
    return normalizeHostname(new URL(baseUrl).hostname)
  } catch {
    return ''
  }
}

export async function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms)
      })
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export function isPrivateAddress(address: string): boolean {
  const normalized = normalizeHostname(address)
  if (normalized === '::' || normalized === '::1') return true
  if (/^(fc|fd)/i.test(normalized) || /^fe[89ab]/i.test(normalized)) return true
  let mapped = normalized.match(/^(?:0+:){0,5}(?:::)?ffff:(\d+\.\d+\.\d+\.\d+)$/i)?.[1]
  if (!mapped) {
    const hexMapped = normalized.match(/^(?:0+:){0,5}(?:::)?ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i)
    if (hexMapped) {
      const hi = Number.parseInt(hexMapped[1]!, 16)
      const lo = Number.parseInt(hexMapped[2]!, 16)
      mapped = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`
    }
  }
  const ipv4 = mapped ?? (isIP(normalized) === 4 ? normalized : '')
  if (!ipv4) return false
  const [a = -1, b = -1] = ipv4.split('.').map(Number)
  // 198.18.0.0/15 是 RFC 2544 基准测试网段，也是 Clash 等代理 fake-ip 模式的默认网段，需放行以兼容代理环境
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    a >= 224
  )
}

export function parseBaseUrl(value: string, provider: AiProvider): URL {
  const trimmed = value.trim().replace(/\/+$/, '')
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error('模型服务地址不是有效 URL')
  }
  if (parsed.username || parsed.password) throw new Error('模型服务地址不能包含用户名或密码')
  const info = providerInfo(provider)
  const host = normalizeHostname(parsed.hostname)
  if (info.local) {
    if (!['localhost', '127.0.0.1', '::1'].includes(host))
      throw new Error('本地模型只允许连接本机回环地址')
    if (!['http:', 'https:'].includes(parsed.protocol))
      throw new Error('本地模型地址必须使用 http:// 或 https://')
  } else {
    if (parsed.protocol !== 'https:') throw new Error('远程模型服务必须使用 HTTPS')
    if (host === 'localhost' || host.endsWith('.localhost') || isPrivateAddress(host))
      throw new Error('远程模型服务不能指向本机或私有网络')
  }
  return parsed
}

export function redactSecrets(text: string): string {
  return text
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, 'sk-[REDACTED]')
    .replace(/\bAIza[A-Za-z0-9_-]{12,}/g, 'AIza[REDACTED]')
}

export async function verifyNetworkTarget(value: string, provider: AiProvider): Promise<void> {
  const parsed = parseBaseUrl(value, provider)
  if (providerInfo(provider).local) return
  const results = await withTimeout(
    lookup(parsed.hostname, { all: true, verbatim: true }),
    8_000,
    '域名解析超时，请检查网络连接'
  )
  if (!results.length || results.some((result) => isPrivateAddress(result.address)))
    throw new Error('模型域名解析到了不可访问的私有或保留地址')
}

export function appendEndpoint(baseUrl: string, suffix: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/${suffix.replace(/^\/+/, '')}`
}

export function isDeepSeekEndpoint(baseUrl: string): boolean {
  try {
    return /(^|\.)deepseek\.com$/i.test(normalizeHostname(new URL(baseUrl).hostname))
  } catch {
    return false
  }
}

export function openAiChatEndpoint(config: StoredAiConfig): string {
  if (/\/chat\/completions$/i.test(config.baseUrl)) return config.baseUrl
  if (/\/(v1|v3|v4)$/i.test(config.baseUrl))
    return appendEndpoint(config.baseUrl, 'chat/completions')
  if (config.provider === 'ollama') return appendEndpoint(config.baseUrl, 'v1/chat/completions')
  return appendEndpoint(config.baseUrl, 'chat/completions')
}

export function responsesEndpoint(config: StoredAiConfig): string {
  if (/\/responses$/i.test(config.baseUrl)) return config.baseUrl
  return appendEndpoint(config.baseUrl, 'responses')
}

export function anthropicEndpoint(config: StoredAiConfig): string {
  if (/\/messages$/i.test(config.baseUrl)) return config.baseUrl
  return appendEndpoint(config.baseUrl, /\/v1$/i.test(config.baseUrl) ? 'messages' : 'v1/messages')
}

export function googleEndpoint(config: StoredAiConfig, stream = false): string {
  const root = /\/v1beta$/i.test(config.baseUrl)
    ? config.baseUrl
    : appendEndpoint(config.baseUrl, 'v1beta')
  const action = stream ? 'streamGenerateContent?alt=sse' : 'generateContent'
  return appendEndpoint(root, `models/${encodeURIComponent(config.model)}:${action}`)
}
