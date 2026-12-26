import type {
  AiAskInput,
  AiAskResult,
  AiConfigInput,
  AiConfigView,
  AiMessage,
  AiProtocol,
  AiProvider,
  AiProviderInfo,
  VlmConfigInput,
  VlmConfigView,
  VlmModelMode
} from '../../shared/contracts'
import { DEFAULT_AI_CONFIG } from '../../shared/defaults'
import { basePromptForPurpose, FEATURE_PROMPTS } from '../../shared/prompts'
import { now, safeParseJson as safeParse } from '../utils/common'
import {
  appendEndpoint,
  hostnameOf,
  parseBaseUrl,
  PROVIDERS,
  providerInfo,
  redactSecrets,
  verifyNetworkTarget,
  type StoredAiConfig
} from './ai/network'
import {
  consumeSseStream,
  isVisionUnsupportedError,
  requestSpec,
  responseError,
  textFromResponse,
  usageFromResponse,
  validateVisionMessages,
  VISION_PROBE_IMAGE,
  VISION_UNSUPPORTED_MESSAGE
} from './ai/protocol'
import {
  isToolsUnsupportedError,
  parseToolTurnResponse,
  toolRequestSpec,
  ToolsUnsupportedError,
  type AgentToolDefinition,
  type ToolTurnMessage,
  type ToolTurnResult
} from './ai/tools'
import { DatabaseService } from './database'
import type { SecretCipher } from './secret-cipher'

export {
  isLocalProvider,
  parseBaseUrl,
  PROVIDERS,
  providerInfo,
  type StoredAiConfig
} from './ai/network'
export {
  consumeSseStream,
  extractStreamDelta,
  MAX_VISION_IMAGE_DATAURL_CHARS,
  MAX_VISION_IMAGES_PER_REQUEST,
  requestSpec
} from './ai/protocol'
export {
  extractFallbackToolCalls,
  isToolsUnsupportedError,
  parseToolTurnResponse,
  toolRequestSpec,
  ToolsUnsupportedError,
  type AgentToolDefinition,
  type ParsedToolCall,
  type ToolTurnMessage,
  type ToolTurnResult
} from './ai/tools'

/** vlm_config.payload_json：开关与（custom 模式的）视觉模型元数据；密钥单独加密存列 */
interface StoredVlmMeta {
  enabled: boolean
  mode: VlmModelMode
  provider?: AiProvider
  protocol?: AiProtocol
  baseUrl?: string
  model?: string
}

/**
 * 模型访问策略：服务端用它决定「当前用户用谁的 Key、哪个模型配置」，以及允许用户保存什么配置。
 * 桌面端不提供，一切沿用用户自己的配置；提供后由策略接管，明文 Key 永远不出服务端
 */
export interface AiAccessPolicy {
  /** 对外展示的模型配置（不含 Key 明文） */
  viewConfig(userConfig: AiConfigView): AiConfigView
  /** 实际发请求时用的配置与 Key；返回 undefined 表示沿用用户自己的配置与 Key */
  resolveTarget(userConfig: AiConfigView): { config: StoredAiConfig; apiKey: string } | undefined
  /** 保存用户自己的配置前校验：平台统一提供模型时拒绝保存，并挡住服务器上不该由用户指定的服务类型 */
  assertCanSave(input: AiConfigInput): void
}

export class AiService {
  private readonly activeStreams = new Map<string, AbortController>()
  private readonly userCancelled = new Set<string>()
  private readonly cancelExpiryTimers = new Map<string, ReturnType<typeof setTimeout>>()

  constructor(
    private readonly database: DatabaseService,
    private readonly cipher: SecretCipher,
    private readonly access?: AiAccessPolicy
  ) {}

  /** 释放：中止全部进行中的流式请求并清掉取消记号的过期定时器。用户工作区被换出或注销时调用 */
  dispose(): void {
    // 先记下「已取消」再中止：进行中的流式请求会以「已中止」收场，而不是报成请求超时。
    // 取消记号由各请求自己的收尾代码清除，这里不能提前清空
    for (const requestId of this.activeStreams.keys()) this.userCancelled.add(requestId)
    for (const controller of this.activeStreams.values()) controller.abort()
    this.activeStreams.clear()
    for (const timer of this.cancelExpiryTimers.values()) clearTimeout(timer)
    this.cancelExpiryTimers.clear()
  }

  providers(): AiProviderInfo[] {
    return PROVIDERS.map((provider) => ({ ...provider }))
  }

  /** 用户自己保存在学习库里的模型配置（没有访问策略时也就是对外展示的配置） */
  private readStoredConfig(): AiConfigView {
    const record = this.database.getAiRecord()
    if (!record) return { ...DEFAULT_AI_CONFIG }
    const fallback = this.toStored(DEFAULT_AI_CONFIG)
    const raw = safeParse<Partial<StoredAiConfig>>(record.payload_json, fallback)
    const info = providerInfo(raw.provider ?? fallback.provider)
    const stored: StoredAiConfig = {
      provider: raw.provider ?? fallback.provider,
      protocol: raw.protocol ?? info.protocol,
      baseUrl: raw.baseUrl ?? info.defaultBaseUrl,
      model: raw.model ?? info.defaultModel,
      temperature: raw.temperature ?? fallback.temperature,
      maxTokens: raw.maxTokens ?? fallback.maxTokens
    }
    return {
      ...stored,
      hasApiKey: typeof record.encrypted_key === 'string' && record.encrypted_key.length > 0,
      verified: Boolean(record.verified),
      lastCheckedAt: record.last_checked_at ? String(record.last_checked_at) : undefined,
      lastError: record.last_error ? redactSecrets(String(record.last_error)) : undefined
    }
  }

  getConfig(): AiConfigView {
    const userConfig = this.readStoredConfig()
    return this.access ? this.access.viewConfig(userConfig) : userConfig
  }

  saveConfig(input: AiConfigInput): AiConfigView {
    this.access?.assertCanSave(input)
    const previous = this.getConfig()
    const baseUrl = parseBaseUrl(input.baseUrl, input.provider).toString().replace(/\/$/, '')
    const config: StoredAiConfig = {
      provider: input.provider,
      protocol: input.protocol,
      baseUrl,
      model: input.model.trim(),
      temperature: Math.max(0, Math.min(2, input.temperature)),
      maxTokens: Math.max(256, Math.min(32768, Math.round(input.maxTokens)))
    }
    if (!config.model) throw new Error('模型名称不能为空')
    const encryptedKey = this.encryptApiKey(input.apiKey)
    const targetSwitched =
      previous.provider !== config.provider || hostnameOf(previous.baseUrl) !== hostnameOf(baseUrl)
    const clearKey = !encryptedKey && targetSwitched
    this.database.saveAiRecord(
      JSON.stringify(config),
      encryptedKey,
      false,
      undefined,
      undefined,
      clearKey
    )
    return this.getConfig()
  }

  clearCredential(): AiConfigView {
    this.database.clearAiCredential()
    return this.getConfig()
  }

  // ---- VLM 按页精校：开关、视觉模型配置与多模态请求 ----

  getVlmConfig(): VlmConfigView {
    const record = this.database.getVlmRecord()
    const stored = safeParse<Partial<StoredVlmMeta>>(record?.payload_json ?? '', {})
    const main = this.getConfig()
    return {
      enabled: Boolean(stored.enabled),
      mode: stored.mode === 'custom' ? 'custom' : 'reuse-main',
      provider: stored.provider,
      protocol: stored.protocol,
      baseUrl: stored.baseUrl,
      model: stored.model,
      hasApiKey: Boolean(record?.encrypted_key),
      verified: Boolean(record?.verified),
      lastCheckedAt: record?.last_checked_at ? String(record.last_checked_at) : undefined,
      lastError: record?.last_error ? redactSecrets(String(record.last_error)) : undefined,
      mainProvider: main.provider,
      mainModel: main.model
    }
  }

  saveVlmConfig(input: VlmConfigInput): VlmConfigView {
    if (this.access) {
      const checkMode: VlmModelMode = input.mode === 'custom' ? 'custom' : 'reuse-main'
      this.access.assertCanSave({
        provider: checkMode === 'custom' ? (input.provider ?? 'openai') : 'openai',
        protocol: checkMode === 'custom' ? (input.protocol ?? 'openai-chat') : 'openai-chat',
        baseUrl:
          checkMode === 'custom'
            ? (input.baseUrl ?? 'https://api.openai.com/v1')
            : 'https://api.openai.com/v1',
        model: checkMode === 'custom' ? (input.model ?? 'gpt-4o') : 'gpt-4o',
        temperature: 0.2,
        maxTokens: 2048
      })
    }
    const prevRecord = this.database.getVlmRecord()
    const previous = safeParse<Partial<StoredVlmMeta>>(prevRecord?.payload_json ?? '', {})
    const mode: VlmModelMode = input.mode === 'custom' ? 'custom' : 'reuse-main'
    const meta: StoredVlmMeta = { enabled: Boolean(input.enabled), mode }
    if (mode === 'custom') {
      const provider = input.provider ?? previous.provider
      const protocol = input.protocol ?? previous.protocol
      const baseUrl = input.baseUrl ?? previous.baseUrl
      const model = input.model ?? previous.model
      if (!provider || !protocol || !baseUrl || !baseUrl.trim() || !model || !model.trim())
        throw new Error('自定义视觉模型需要提供服务类型、协议、地址与模型名称')
      // 与主模型同一套 SSRF/HTTPS 校验
      meta.provider = provider
      meta.protocol = protocol
      meta.baseUrl = parseBaseUrl(baseUrl, provider).toString().replace(/\/$/, '')
      meta.model = model.trim()
    } else if (previous.provider && previous.protocol && previous.baseUrl && previous.model) {
      // 复用主模型：保留已保存的自定义配置，切回 custom 时无需重填
      meta.provider = previous.provider
      meta.protocol = previous.protocol
      meta.baseUrl = previous.baseUrl
      meta.model = previous.model
    }
    const encryptedKey = this.encryptApiKey(input.apiKey)
    const customTargetSwitched =
      mode === 'custom' &&
      ((Boolean(previous.provider) && previous.provider !== meta.provider) ||
        (Boolean(previous.baseUrl) && hostnameOf(previous.baseUrl!) !== hostnameOf(meta.baseUrl!)))
    const clearKey = !encryptedKey && customTargetSwitched
    const unchangedModel =
      !encryptedKey &&
      !clearKey &&
      mode === (previous.mode ?? 'reuse-main') &&
      (mode === 'reuse-main' ||
        (meta.provider === previous.provider &&
          meta.protocol === previous.protocol &&
          meta.baseUrl === previous.baseUrl &&
          meta.model === previous.model))
    const verified = unchangedModel ? Boolean(prevRecord?.verified) : false
    const lastCheckedAt =
      unchangedModel && prevRecord?.last_checked_at ? String(prevRecord.last_checked_at) : undefined
    const lastError =
      unchangedModel && prevRecord?.last_error
        ? redactSecrets(String(prevRecord.last_error))
        : undefined
    this.database.saveVlmRecord(
      JSON.stringify(meta),
      encryptedKey,
      verified,
      lastCheckedAt,
      lastError,
      clearKey
    )
    return this.getVlmConfig()
  }

  clearVlmCredential(): VlmConfigView {
    this.database.clearVlmCredential()
    return this.getVlmConfig()
  }

  /** VLM 探活：带一张 1x1 测试图走真实多模态请求；纯文本模型的报错转化为清晰中文引导。
   *  总开关未开启时也允许提前探活（只校验配置并请求，不静默翻转开关）；
   *  探活结果只更新 verified/lastError，payload_json 保持用户已保存的开关状态 */
  async testVlm(timeoutMs = 40_000): Promise<VlmConfigView> {
    const storedMeta = (): string => {
      const payload = this.database.getVlmRecord()?.payload_json
      return typeof payload === 'string' && payload.trim()
        ? payload
        : // 表为空时的 fallback 必须保持关闭：探活通过不等于用户同意开启外发
          JSON.stringify({ enabled: false, mode: 'reuse-main' })
    }
    try {
      const target = this.resolveVisionTarget(false)
      const result = await this.askVision(
        {
          messages: [
            { role: 'system', content: FEATURE_PROMPTS.connectivity },
            { role: 'user', content: '执行连接测试，只回复 OK。', images: [VISION_PROBE_IMAGE] }
          ]
        },
        {
          provider: target.config.provider,
          protocol: target.config.protocol,
          baseUrl: target.config.baseUrl,
          model: target.config.model,
          temperature: target.config.temperature,
          maxTokens: target.config.maxTokens,
          apiKey: target.apiKey || undefined
        },
        timeoutMs
      )
      if (!result.content.trim())
        throw new Error('模型已连接，但未返回内容，请确认该模型支持图片输入')
      this.database.saveVlmRecord(storedMeta(), null, true, now())
    } catch (error) {
      const message = error instanceof Error ? error.message : '连接失败'
      this.database.saveVlmRecord(storedMeta(), null, false, now(), message)
    }
    return this.getVlmConfig()
  }

  /** 多模态请求：完整复用 ask 的 SSRF 校验、协议分发与错误脱敏。
   *  override 供测试/特殊调用方显式指定模型；生产路径走 VLM 配置解析。 */
  async askVision(
    input: { messages: AiMessage[] },
    override?: AiConfigInput,
    timeoutMs = 120_000
  ): Promise<AiAskResult> {
    if (!input.messages.length) throw new Error('消息不能为空')
    let config: StoredAiConfig
    let apiKey: string
    if (override) {
      config = {
        provider: override.provider,
        protocol: override.protocol,
        baseUrl: parseBaseUrl(override.baseUrl, override.provider).toString().replace(/\/$/, ''),
        model: override.model,
        temperature: Math.max(0, Math.min(2, override.temperature)),
        maxTokens: Math.max(256, Math.min(32768, Math.round(override.maxTokens)))
      }
      apiKey = override.apiKey?.trim() ?? ''
    } else {
      const target = this.resolveVisionTarget(true)
      config = target.config
      apiKey = target.apiKey
    }
    validateVisionMessages(input.messages)
    if (providerInfo(config.provider).apiKeyRequired && !apiKey)
      throw new Error('请先在模型设置中保存 API Key')
    return this.executeRequest(config, input.messages, apiKey, { timeoutMs, visionMode: true })
  }

  /** 解析当前生效的视觉模型：reuse-main 直接复用全局配置；custom 读 vlm_config 存储。
   *  requireEnabled=false 供 testVlm 在开关未开启时提前探活（只校验配置，不要求先打开开关） */
  private resolveVisionTarget(requireEnabled: boolean): { config: StoredAiConfig; apiKey: string } {
    const view = this.getVlmConfig()
    if (requireEnabled && !view.enabled)
      throw new Error('VLM 按页精校未开启，请先在模型设置中打开该开关')
    if (view.mode === 'reuse-main') {
      const { config, apiKey } = this.resolveRuntimeTarget()
      // reuse-main 探活/精校都复用主模型：主模型密钥必须先就位
      if (providerInfo(config.provider).apiKeyRequired && !apiKey)
        throw new Error(
          requireEnabled
            ? '请先在模型设置中保存 API Key'
            : 'reuse-main 模式将复用主模型，请先在模型设置中保存主模型 API Key'
        )
      return { config, apiKey }
    }
    if (!view.provider || !view.protocol || !view.baseUrl || !view.model)
      throw new Error('视觉模型配置不完整，请在模型设置中补全服务地址与模型名称')
    const record = this.database.getVlmRecord()
    const stored = safeParse<Partial<StoredAiConfig>>(record?.payload_json ?? '', {})
    const config: StoredAiConfig = {
      provider: view.provider,
      protocol: view.protocol,
      baseUrl: view.baseUrl,
      model: view.model,
      temperature: typeof stored.temperature === 'number' ? stored.temperature : 0.2,
      maxTokens: typeof stored.maxTokens === 'number' ? Math.max(1024, stored.maxTokens) : 8192
    }
    return { config, apiKey: this.readKeyFromRecord(record, '视觉模型') }
  }

  private encryptApiKey(apiKey?: string): string | null {
    const trimmed = apiKey?.trim()
    if (!trimmed) return null
    if (!this.cipher.isAvailable()) throw new Error('当前系统安全存储不可用，API Key 未保存')
    return this.cipher.encrypt(trimmed)
  }

  private readKeyFromRecord(
    record: ReturnType<DatabaseService['getVlmRecord']>,
    label: string
  ): string {
    if (!record?.encrypted_key || typeof record.encrypted_key !== 'string') return ''
    if (!this.cipher.isAvailable())
      throw new Error(`当前系统安全存储不可用，无法读取${label} API Key`)
    try {
      return this.cipher.decrypt(record.encrypted_key)
    } catch {
      throw new Error(`${label ? `${label} ` : ''}API Key 无法解密，请重新保存`)
    }
  }

  async discoverModels(): Promise<string[]> {
    const { config, apiKey } = this.resolveRuntimeTarget()
    if (providerInfo(config.provider).apiKeyRequired && !apiKey) throw new Error('请先保存 API Key')
    await verifyNetworkTarget(config.baseUrl, config.provider)
    const cleanBase = config.baseUrl.replace(
      /\/(?:chat\/completions|responses|messages|models)$/i,
      ''
    )
    let endpoint: string
    const headers: Record<string, string> = { Accept: 'application/json' }
    if (config.protocol === 'google-generate-content') {
      const root = /\/v1beta$/i.test(cleanBase) ? cleanBase : appendEndpoint(cleanBase, 'v1beta')
      endpoint = appendEndpoint(root, 'models')
      headers['x-goog-api-key'] = apiKey
    } else {
      endpoint = appendEndpoint(
        cleanBase,
        /\/(v1|v3|v4)$/i.test(cleanBase) ? 'models' : 'v1/models'
      )
      if (config.protocol === 'anthropic-messages') {
        headers['x-api-key'] = apiKey
        headers['anthropic-version'] = '2023-06-01'
      } else if (apiKey) headers.Authorization = `Bearer ${apiKey}`
    }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 15_000)
    let response: Response
    try {
      response = await fetch(endpoint, { headers, signal: controller.signal, redirect: 'error' })
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') {
        throw new Error('获取模型列表超时，请检查网络或服务地址')
      }
      throw error
    } finally {
      clearTimeout(timer)
    }
    const raw = await response.text()
    const payload = safeParse<Record<string, unknown>>(raw, {})
    if (!response.ok)
      throw new Error(`模型列表返回 ${response.status}：${responseError(payload, raw)}`)
    const values = config.protocol === 'google-generate-content' ? payload.models : payload.data
    return [
      ...new Set(
        (Array.isArray(values) ? values : []).flatMap((item) => {
          if (!item || typeof item !== 'object') return []
          const key = config.protocol === 'google-generate-content' ? 'name' : 'id'
          const value = (item as Record<string, unknown>)[key]
          return typeof value === 'string' ? [value.replace(/^models\//, '')] : []
        })
      )
    ].sort((a, b) => a.localeCompare(b))
  }

  async test(): Promise<AiConfigView> {
    let verified = true
    let failure: string | undefined
    try {
      const result = await this.ask(
        {
          messages: [
            { role: 'system', content: FEATURE_PROMPTS.connectivity },
            { role: 'user', content: '执行连接测试。' }
          ],
          purpose: 'chat'
        },
        20_000
      )
      if (result.content.trim() !== 'OK')
        throw new Error('模型已连接，但未按连接测试协议返回 OK，请检查模型兼容性')
    } catch (error) {
      verified = false
      failure = error instanceof Error ? error.message : '连接失败'
    }
    // 探活结果记在用户自己的配置上。请求走的是平台配置时（托管或回落），不能把平台的模型信息写进用户库，
    // 也不能把平台 Key 的探活结果冒充成用户自己配置的状态
    if (this.usesOwnConfig()) {
      const view = this.readStoredConfig()
      this.database.saveAiRecord(
        JSON.stringify(this.toStored(view)),
        null,
        verified,
        now(),
        failure
      )
    }
    return this.getConfig()
  }

  /** 实际发请求用的配置与 Key：没有访问策略（桌面端）或用户自带 Key 时用自己的，否则用平台配置 */
  private resolveRuntimeTarget(): { config: StoredAiConfig; apiKey: string } {
    const userConfig = this.readStoredConfig()
    return (
      this.access?.resolveTarget(userConfig) ?? {
        config: this.toStored(userConfig),
        apiKey: this.readApiKey()
      }
    )
  }

  /** 发请求时用的是不是用户自己保存的配置 */
  private usesOwnConfig(): boolean {
    return this.access?.resolveTarget(this.readStoredConfig()) === undefined
  }

  private prepareAskContext(input: AiAskInput): {
    config: StoredAiConfig
    apiKey: string
    messages: AiMessage[]
  } {
    const { config, apiKey } = this.resolveRuntimeTarget()
    if (providerInfo(config.provider).apiKeyRequired && !apiKey)
      throw new Error('请先在模型设置中保存 API Key')
    if (input.messages.length === 0) throw new Error('消息不能为空')
    const messages: AiMessage[] = [
      { role: 'system', content: basePromptForPurpose(input.purpose) },
      ...input.messages
    ]
    // 知识整理与申论批改需输出大段结构化 JSON，按目的设置安全 maxTokens 下限避免中途截断
    let minTokensForPurpose = config.maxTokens
    if (input.purpose === 'knowledge') {
      minTokensForPurpose = 16384
    } else if (input.purpose === 'evaluate') {
      minTokensForPurpose =
        config.protocol === 'openai-responses' || config.protocol === 'google-generate-content'
          ? 8192
          : 4096
    }
    const effective: StoredAiConfig =
      minTokensForPurpose > config.maxTokens
        ? { ...config, maxTokens: minTokensForPurpose }
        : config
    return { config: effective, apiKey, messages }
  }

  private clearCancelExpiry(requestId: string): void {
    const expiry = this.cancelExpiryTimers.get(requestId)
    if (expiry) {
      clearTimeout(expiry)
      this.cancelExpiryTimers.delete(requestId)
    }
  }

  cancelStream(requestId: string): boolean {
    const controller = this.activeStreams.get(requestId)
    this.userCancelled.add(requestId)
    this.clearCancelExpiry(requestId)
    const expiry = setTimeout(() => {
      this.userCancelled.delete(requestId)
      this.cancelExpiryTimers.delete(requestId)
    }, 60_000)
    expiry.unref?.()
    this.cancelExpiryTimers.set(requestId, expiry)
    if (!controller) return false
    controller.abort()
    this.activeStreams.delete(requestId)
    return true
  }

  async ask(input: AiAskInput, timeoutMs = 60_000): Promise<AiAskResult> {
    const { config, apiKey, messages } = this.prepareAskContext(input)
    return this.executeRequest(config, messages, apiKey, { timeoutMs, requestId: input.requestId })
  }

  async askStream(
    input: AiAskInput & { requestId: string },
    callbacks: { onChunk: (delta: string) => void },
    timeoutMs = 120_000
  ): Promise<AiAskResult & { aborted?: boolean }> {
    const { config, apiKey, messages } = this.prepareAskContext(input)
    if (this.userCancelled.has(input.requestId)) {
      this.userCancelled.delete(input.requestId)
      this.clearCancelExpiry(input.requestId)
      return { content: '', provider: config.provider, model: config.model, aborted: true }
    }
    const controller = new AbortController()
    this.activeStreams.set(input.requestId, controller)
    let idleTimer: ReturnType<typeof setTimeout> | undefined
    const resetIdleTimer = (): void => {
      if (idleTimer) clearTimeout(idleTimer)
      idleTimer = setTimeout(() => controller.abort(), timeoutMs)
    }
    resetIdleTimer()
    const hardCapTimer = setTimeout(() => controller.abort(), Math.max(timeoutMs * 2, 240_000))
    let accumulated = ''
    let finishReason: string | undefined
    const emitDelta = (delta: string): void => {
      if (!delta) return
      accumulated += delta
      callbacks.onChunk(delta)
    }
    try {
      await verifyNetworkTarget(config.baseUrl, config.provider)
      if (controller.signal.aborted || this.userCancelled.has(input.requestId)) {
        if (this.userCancelled.has(input.requestId)) {
          return {
            content: '',
            provider: config.provider,
            model: config.model,
            aborted: true
          }
        }
        throw new Error('模型请求超时，请检查网络或服务地址')
      }
      const request = requestSpec(config, messages, apiKey, { stream: true })
      const response = await fetch(request.endpoint, {
        method: 'POST',
        headers: request.headers,
        body: JSON.stringify(request.body),
        signal: controller.signal,
        redirect: 'error'
      })
      resetIdleTimer()
      if (!response.ok) {
        const raw = await response.text()
        const payload = safeParse<Record<string, unknown>>(raw, {})
        throw new Error(`模型服务返回 ${response.status}：${responseError(payload, raw)}`)
      }
      const contentType = (response.headers.get('content-type') ?? '').toLowerCase()
      let usage: AiAskResult['usage']
      let sawReasoning = false
      if (contentType.includes('text/event-stream') && response.body) {
        const streamed = await consumeSseStream(config.protocol, response.body, emitDelta, {
          onActivity: resetIdleTimer
        })
        usage = streamed.usage
        finishReason = streamed.finishReason
        sawReasoning = Boolean(streamed.sawReasoning)
      } else {
        const raw = await response.text()
        resetIdleTimer()
        if (/^data:/m.test(raw.trimStart())) {
          const singleChunkStream = new ReadableStream<Uint8Array>({
            start(streamController) {
              streamController.enqueue(new TextEncoder().encode(raw))
              streamController.close()
            }
          })
          const streamed = await consumeSseStream(config.protocol, singleChunkStream, emitDelta, {
            onActivity: resetIdleTimer
          })
          usage = streamed.usage
          finishReason = streamed.finishReason
          sawReasoning = Boolean(streamed.sawReasoning)
        } else {
          const payload = safeParse<Record<string, unknown>>(raw, {})
          const content = textFromResponse(config.protocol, payload)
          usage = usageFromResponse(config.protocol, payload)
          if (content) emitDelta(content)
          else {
            const choices = Array.isArray(payload.choices)
              ? (payload.choices as Array<Record<string, unknown>>)
              : []
            const candidates = Array.isArray(payload.candidates)
              ? (payload.candidates as Array<Record<string, unknown>>)
              : []
            finishReason =
              (choices[0]?.finish_reason as string | undefined) ??
              (candidates[0]?.finishReason as string | undefined) ??
              (typeof payload.stop_reason === 'string' ? payload.stop_reason : undefined)
            if (payload.status === 'incomplete') finishReason = 'length'
          }
        }
      }
      if (!accumulated.trim() && !this.userCancelled.has(input.requestId)) {
        const truncated =
          finishReason === 'length' ||
          finishReason === 'MAX_TOKENS' ||
          finishReason === 'max_tokens' ||
          sawReasoning
        if (truncated) {
          throw new Error(
            '模型输出被最大长度截断（可能因思考过程占满预算），请在模型设置中调大最大输出长度或关闭思考模型'
          )
        }
        throw new Error('模型返回了空内容')
      }
      return {
        content: accumulated,
        provider: config.provider,
        model: config.model,
        usage,
        ...(finishReason ? { finishReason } : {}),
        ...(this.userCancelled.has(input.requestId) ? { aborted: true } : {})
      }
    } catch (error) {
      if (
        (error instanceof Error && error.name === 'AbortError') ||
        this.userCancelled.has(input.requestId)
      ) {
        if (this.userCancelled.has(input.requestId)) {
          return {
            content: accumulated,
            provider: config.provider,
            model: config.model,
            ...(finishReason ? { finishReason } : {}),
            aborted: true
          }
        }
        throw new Error('模型请求超时，请检查网络或服务地址')
      }
      throw error
    } finally {
      if (idleTimer) clearTimeout(idleTimer)
      clearTimeout(hardCapTimer)
      if (this.activeStreams.get(input.requestId) === controller) {
        this.activeStreams.delete(input.requestId)
      }
      this.userCancelled.delete(input.requestId)
      this.clearCancelExpiry(input.requestId)
    }
  }

  private async executeRequest(
    config: StoredAiConfig,
    messages: AiMessage[],
    apiKey: string,
    options: { timeoutMs: number; visionMode?: boolean; requestId?: string }
  ): Promise<AiAskResult> {
    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, options.timeoutMs)
    if (options.requestId) {
      if (this.userCancelled.has(options.requestId)) {
        clearTimeout(timer)
        this.userCancelled.delete(options.requestId)
        this.clearCancelExpiry(options.requestId)
        return { content: '', provider: config.provider, model: config.model, aborted: true }
      }
      this.activeStreams.set(options.requestId, controller)
    }
    try {
      await verifyNetworkTarget(config.baseUrl, config.provider)
      if (options.requestId && this.userCancelled.has(options.requestId)) {
        return { content: '', provider: config.provider, model: config.model, aborted: true }
      }
      const request = requestSpec(config, messages, apiKey)
      const response = await fetch(request.endpoint, {
        method: 'POST',
        headers: request.headers,
        body: JSON.stringify(request.body),
        signal: controller.signal,
        redirect: 'error'
      })
      const raw = await response.text()
      const payload = safeParse<Record<string, unknown>>(raw, {})
      if (!response.ok) {
        const detail = responseError(payload, raw)
        // 纯文本模型的典型报错（image/multimodal/vision 等）转为可操作引导，不泄漏原始堆栈
        if (options.visionMode && isVisionUnsupportedError(detail))
          throw new Error(VISION_UNSUPPORTED_MESSAGE)
        throw new Error(`模型服务返回 ${response.status}：${detail}`)
      }
      const content = textFromResponse(config.protocol, payload)
      const choices = Array.isArray(payload.choices)
        ? (payload.choices as Array<Record<string, unknown>>)
        : []
      const candidates = Array.isArray(payload.candidates)
        ? (payload.candidates as Array<Record<string, unknown>>)
        : []
      let finishReason =
        (choices[0]?.finish_reason as string | undefined) ??
        (candidates[0]?.finishReason as string | undefined) ??
        (typeof payload.stop_reason === 'string' ? payload.stop_reason : undefined)
      if (!finishReason && payload.status === 'incomplete') finishReason = 'length'
      if (!content.trim()) {
        if (
          finishReason === 'length' ||
          finishReason === 'MAX_TOKENS' ||
          finishReason === 'max_tokens' ||
          payload.status === 'incomplete'
        )
          throw new Error(
            '模型输出被最大长度截断（可能因思考过程占满预算），请在模型设置中调大最大输出长度或关闭思考模型'
          )
        throw new Error('模型返回了空内容')
      }
      return {
        content,
        provider: config.provider,
        model: config.model,
        ...(finishReason ? { finishReason } : {}),
        usage: usageFromResponse(config.protocol, payload)
      }
    } catch (error) {
      if (options.requestId && this.userCancelled.has(options.requestId)) {
        return { content: '', provider: config.provider, model: config.model, aborted: true }
      }
      if (timedOut || (error instanceof Error && error.name === 'AbortError')) {
        throw new Error('模型请求超时，请检查网络或服务地址')
      }
      throw error
    } finally {
      clearTimeout(timer)
      if (options.requestId) {
        if (this.activeStreams.get(options.requestId) === controller) {
          this.activeStreams.delete(options.requestId)
        }
        this.userCancelled.delete(options.requestId)
        this.clearCancelExpiry(options.requestId)
      }
    }
  }

  /** 执行单轮带工具定义的对话请求，并在端点不支持原生工具时抛出 ToolsUnsupportedError */
  async askToolTurn(
    messages: ToolTurnMessage[],
    tools: AgentToolDefinition[],
    options?: { requestId?: string; timeoutMs?: number; toolChoice?: 'auto' | 'none' }
  ): Promise<ToolTurnResult> {
    const { config, apiKey } = this.resolveRuntimeTarget()
    if (providerInfo(config.provider).apiKeyRequired && !apiKey) {
      throw new Error('请先配置并保存模型 API Key')
    }

    const timeoutMs = options?.timeoutMs ?? 90_000
    const requestId = options?.requestId
    const controller = new AbortController()
    if (requestId) {
      if (this.userCancelled.has(requestId)) {
        this.userCancelled.delete(requestId)
        return {
          content: '',
          toolCalls: [],
          provider: config.provider,
          model: config.model,
          aborted: true
        }
      }
      this.activeStreams.set(requestId, controller)
    }

    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, timeoutMs)
    try {
      await verifyNetworkTarget(config.baseUrl, config.provider)
      if (requestId && (this.userCancelled.has(requestId) || controller.signal.aborted)) {
        this.userCancelled.delete(requestId)
        this.clearCancelExpiry(requestId)
        return {
          content: '',
          toolCalls: [],
          provider: config.provider,
          model: config.model,
          aborted: true
        }
      }

      const spec = toolRequestSpec(
        config,
        apiKey,
        messages,
        tools,
        options?.toolChoice ? { toolChoice: options.toolChoice } : undefined
      )

      const response = await fetch(spec.endpoint, {
        method: 'POST',
        headers: spec.headers,
        body: JSON.stringify(spec.body),
        signal: controller.signal,
        redirect: 'error'
      })
      const raw = await response.text()
      const payload = safeParse<Record<string, unknown>>(raw, {})
      if (!response.ok || payload.error) {
        const message = responseError(payload, raw)
        if (tools.length > 0 && isToolsUnsupportedError(response.status, `${message}\n${raw}`)) {
          throw new ToolsUnsupportedError(
            `当前模型端点不支持原生工具调用（${response.status}）：${message}`
          )
        }
        throw new Error(
          response.ok
            ? `模型服务返回错误：${message}`
            : `模型服务返回 ${response.status}：${message}`
        )
      }
      const parsed = parseToolTurnResponse(config.protocol, payload)
      return {
        ...parsed,
        provider: config.provider,
        model: config.model
      }
    } catch (error) {
      if (requestId && this.userCancelled.has(requestId)) {
        this.userCancelled.delete(requestId)
        return {
          content: '',
          toolCalls: [],
          provider: config.provider,
          model: config.model,
          aborted: true
        }
      }
      if (timedOut) {
        throw new Error('模型请求超时，请检查网络或服务地址')
      }
      if (controller.signal.aborted || (error instanceof Error && error.name === 'AbortError')) {
        if (requestId) {
          return {
            content: '',
            toolCalls: [],
            provider: config.provider,
            model: config.model,
            aborted: true
          }
        }
        throw new Error('模型请求超时，请检查网络或服务地址')
      }
      throw error
    } finally {
      if (timer) clearTimeout(timer)
      if (requestId) {
        if (this.activeStreams.get(requestId) === controller) {
          this.activeStreams.delete(requestId)
        }
        this.userCancelled.delete(requestId)
        this.clearCancelExpiry(requestId)
      }
    }
  }

  private toStored(view: AiConfigView): StoredAiConfig {
    return {
      provider: view.provider,
      protocol: view.protocol,
      baseUrl: view.baseUrl,
      model: view.model,
      temperature: view.temperature,
      maxTokens: view.maxTokens
    }
  }

  private readApiKey(): string {
    return this.readKeyFromRecord(this.database.getAiRecord(), '')
  }
}
