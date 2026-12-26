import type { AiAskResult, AiImageInput, AiMessage, AiProtocol } from '../../../shared/contracts'
import { safeParseJson as safeParse } from '../../utils/common'
import {
  anthropicEndpoint,
  googleEndpoint,
  isDeepSeekEndpoint,
  openAiChatEndpoint,
  responsesEndpoint,
  type RequestSpec,
  type StoredAiConfig
} from './network'

/** 模型返回明确的不支持图像/多模态错误时，统一转化为可操作的中文引导 */
export const VISION_UNSUPPORTED_MESSAGE = '当前模型不支持图片输入，请切换或单独配置支持视觉的模型'

/** VLM 探活用 1x1 PNG（合法最小图片，只为验证服务端接受图像载荷） */
export const VISION_PROBE_IMAGE: AiImageInput = {
  mimeType: 'image/png',
  dataUrl:
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
}

// 视觉请求防爆上限：单次最多 3 页图（与按页精校页数上限一致），
// 单张 data URL 上限 600 万字符（约 4.5 MB 原始字节，2000px JPEG 页图远低于此）
export const MAX_VISION_IMAGES_PER_REQUEST = 3
export const MAX_VISION_IMAGE_DATAURL_CHARS = 6_000_000

function hasImages(messages: AiMessage[]): boolean {
  return messages.some((message) => (message.images?.length ?? 0) > 0)
}

function rawBase64Of(dataUrl: string): string {
  const comma = dataUrl.indexOf(',')
  return comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl
}

export function validateVisionMessages(messages: AiMessage[]): void {
  let count = 0
  for (const message of messages) {
    for (const image of message.images ?? []) {
      count += 1
      if (count > MAX_VISION_IMAGES_PER_REQUEST)
        throw new Error(`单次视觉请求最多携带 ${MAX_VISION_IMAGES_PER_REQUEST} 张页面图片`)
      if (typeof image.dataUrl !== 'string' || !image.dataUrl.startsWith('data:image/'))
        throw new Error('图片载荷必须是 data:image 开头的 data URL')
      if (image.dataUrl.length > MAX_VISION_IMAGE_DATAURL_CHARS)
        throw new Error('单张页面图片超过大小上限，请降低渲染分辨率后重试')
    }
  }
}

/** openai-chat 消息内容：无图保持原字符串；有图转 text + image_url 内容数组。
 *  detail: 'high' 只加在官方 DeepSeek/OpenAI 端点（统计表小字更清晰），
 *  其余 OpenAI 兼容端点不强加未知扩展字段，避免个别实现直接报 400 */
function openAiVisionContent(
  message: AiMessage,
  useHighDetail: boolean
): string | Array<Record<string, unknown>> {
  const images = message.images ?? []
  if (!images.length) return message.content
  return [
    { type: 'text', text: message.content },
    ...images.map((image) => ({
      type: 'image_url',
      image_url: { url: image.dataUrl, ...(useHighDetail ? { detail: 'high' } : {}) }
    }))
  ]
}

export function isVisionUnsupportedError(detail: string): boolean {
  return /image|multimodal|vision|modalit|视觉|图片|图像|多模态/i.test(detail)
}

function systemText(messages: AiMessage[]): string {
  return messages
    .filter((message) => message.role === 'system')
    .map((message) => message.content)
    .join('\n\n')
}

function sanitizePlainMessages(messages: AiMessage[]): AiMessage[] {
  const needsStrip = messages.some((message) =>
    Object.keys(message).some((key) => key !== 'role' && key !== 'content')
  )
  return needsStrip
    ? messages.map((message) => ({ role: message.role, content: message.content }))
    : messages
}

/** 构造各协议的请求体（导出供单测断言多模态/纯文本与流式开关） */
export function requestSpec(
  config: StoredAiConfig,
  messages: AiMessage[],
  apiKey: string,
  options?: { stream?: boolean }
): RequestSpec {
  const stream = Boolean(options?.stream)
  const commonHeaders: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(stream ? { Accept: 'text/event-stream, application/json' } : {})
  }
  switch (config.protocol) {
    case 'openai-responses':
      return {
        endpoint: responsesEndpoint(config),
        headers: { ...commonHeaders, Authorization: `Bearer ${apiKey}` },
        body: {
          model: config.model,
          input: hasImages(messages)
            ? messages.map((message) => ({
                role: message.role,
                content: message.images?.length
                  ? [
                      { type: 'input_text', text: message.content },
                      ...message.images.map((image) => ({
                        type: 'input_image',
                        image_url: image.dataUrl
                      }))
                    ]
                  : message.content
              }))
            : sanitizePlainMessages(messages),
          temperature: config.temperature,
          max_output_tokens: config.maxTokens,
          ...(stream ? { stream: true } : {})
        }
      }
    case 'anthropic-messages':
      return {
        endpoint: anthropicEndpoint(config),
        headers: { ...commonHeaders, 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
        body: {
          model: config.model,
          system: systemText(messages) || undefined,
          messages: messages
            .filter((message) => message.role !== 'system')
            .map((message) => ({
              role: message.role,
              content: message.images?.length
                ? [
                    ...message.images.map((image) => ({
                      type: 'image',
                      source: {
                        type: 'base64',
                        media_type: image.mimeType,
                        data: rawBase64Of(image.dataUrl)
                      }
                    })),
                    { type: 'text', text: message.content }
                  ]
                : message.content
            })),
          temperature: config.temperature,
          max_tokens: config.maxTokens,
          ...(stream ? { stream: true } : {})
        }
      }
    case 'google-generate-content':
      return {
        endpoint: googleEndpoint(config, stream),
        headers: { ...commonHeaders, 'x-goog-api-key': apiKey },
        body: {
          systemInstruction: systemText(messages)
            ? { parts: [{ text: systemText(messages) }] }
            : undefined,
          contents: messages
            .filter((message) => message.role !== 'system')
            .map((message) => ({
              role: message.role === 'assistant' ? 'model' : 'user',
              parts: [
                ...(message.images ?? []).map((image) => ({
                  inlineData: { mimeType: image.mimeType, data: rawBase64Of(image.dataUrl) }
                })),
                { text: message.content }
              ]
            })),
          generationConfig: { temperature: config.temperature, maxOutputTokens: config.maxTokens }
        }
      }
    case 'ollama-openai':
    case 'openai-chat': {
      const useHighDetail = isDeepSeekEndpoint(config.baseUrl) || config.provider === 'openai'
      return {
        endpoint: openAiChatEndpoint(config),
        headers: { ...commonHeaders, ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
        body: {
          model: config.model,
          messages: hasImages(messages)
            ? messages.map((message) => ({
                role: message.role,
                content: openAiVisionContent(message, useHighDetail)
              }))
            : sanitizePlainMessages(messages),
          temperature: config.temperature,
          max_tokens: isDeepSeekEndpoint(config.baseUrl)
            ? Math.min(config.maxTokens, 8192)
            : config.maxTokens,
          stream,
          // DeepSeek V4 系列默认开启思考模式，推理会占用输出预算导致内容为空或 JSON 截断，按官方参数关闭
          ...(isDeepSeekEndpoint(config.baseUrl) ? { thinking: { type: 'disabled' } } : {})
        }
      }
    }
  }
}

export function responseError(payload: Record<string, unknown>, raw: string): string {
  const error = payload.error
  if (typeof error === 'string') return error
  if (error && typeof error === 'object') {
    const message = (error as Record<string, unknown>).message
    if (typeof message === 'string') return message
  }
  return raw.slice(0, 300) || '未知错误'
}

export function textFromResponse(protocol: AiProtocol, payload: Record<string, unknown>): string {
  if (protocol === 'openai-responses') {
    if (typeof payload.output_text === 'string') return payload.output_text
    const output = Array.isArray(payload.output) ? payload.output : []
    return output
      .flatMap((item) =>
        item &&
        typeof item === 'object' &&
        (item as Record<string, unknown>).type !== 'reasoning' &&
        Array.isArray((item as Record<string, unknown>).content)
          ? ((item as Record<string, unknown>).content as unknown[])
          : []
      )
      .flatMap((part) =>
        part &&
        typeof part === 'object' &&
        (part as Record<string, unknown>).type !== 'reasoning_text' &&
        (part as Record<string, unknown>).type !== 'thinking' &&
        typeof (part as Record<string, unknown>).text === 'string'
          ? [(part as Record<string, unknown>).text as string]
          : []
      )
      .join('\n')
  }
  if (protocol === 'anthropic-messages') {
    return (Array.isArray(payload.content) ? payload.content : [])
      .flatMap((part) => {
        if (!part || typeof part !== 'object') return []
        const type = (part as Record<string, unknown>).type
        if (type === 'thinking' || type === 'redacted_thinking') return []
        return typeof (part as Record<string, unknown>).text === 'string'
          ? [(part as Record<string, unknown>).text as string]
          : []
      })
      .join('\n')
  }
  if (protocol === 'google-generate-content') {
    const candidates = Array.isArray(payload.candidates) ? payload.candidates : []
    const first = candidates[0]
    if (!first || typeof first !== 'object') return ''
    const content = (first as Record<string, unknown>).content
    if (!content || typeof content !== 'object') return ''
    const parts = (content as Record<string, unknown>).parts
    return (Array.isArray(parts) ? parts : [])
      .flatMap((part) =>
        part &&
        typeof part === 'object' &&
        (part as Record<string, unknown>).thought !== true &&
        typeof (part as Record<string, unknown>).text === 'string'
          ? [(part as Record<string, unknown>).text as string]
          : []
      )
      .join('')
  }
  const choices = Array.isArray(payload.choices)
    ? (payload.choices as Array<Record<string, unknown>>)
    : []
  const message =
    choices[0]?.message && typeof choices[0].message === 'object'
      ? (choices[0].message as Record<string, unknown>)
      : undefined
  if (typeof message?.content === 'string') return message.content
  if (Array.isArray(message?.content)) {
    return (message.content as unknown[])
      .flatMap((part) =>
        part &&
        typeof part === 'object' &&
        typeof (part as Record<string, unknown>).text === 'string'
          ? [(part as Record<string, unknown>).text as string]
          : []
      )
      .join('')
  }
  return ''
}

export function usageFromResponse(
  protocol: AiProtocol,
  payload: Record<string, unknown>
): AiAskResult['usage'] {
  const source = protocol === 'google-generate-content' ? payload.usageMetadata : payload.usage
  if (!source || typeof source !== 'object') return undefined
  const usage = source as Record<string, unknown>
  const prompt = Number(
    usage.prompt_tokens ?? usage.input_tokens ?? usage.promptTokenCount ?? usage.inputTokens
  )
  const completion = Number(
    usage.completion_tokens ??
      usage.output_tokens ??
      usage.candidatesTokenCount ??
      usage.outputTokens
  )
  const total = Number(usage.total_tokens ?? usage.totalTokenCount ?? usage.totalTokens)
  return {
    promptTokens: Number.isFinite(prompt) && prompt > 0 ? prompt : undefined,
    completionTokens: Number.isFinite(completion) && completion > 0 ? completion : undefined,
    totalTokens: Number.isFinite(total) && total > 0 ? total : undefined
  }
}

function extractTextContentField(value: unknown): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) {
    return (value as unknown[])
      .flatMap((part) =>
        part &&
        typeof part === 'object' &&
        typeof (part as Record<string, unknown>).text === 'string'
          ? [(part as Record<string, unknown>).text as string]
          : []
      )
      .join('')
  }
  return ''
}

/** 从各协议的单帧 SSE JSON 中提取增量文本、可选 token 用量与完成/思考状态（导出供单测直接验证） */
export function extractStreamDelta(
  protocol: AiProtocol,
  payload: Record<string, unknown>
): {
  delta: string
  usage?: AiAskResult['usage']
  finishReason?: string
  sawReasoning?: boolean
} {
  if (protocol === 'openai-responses') {
    const delta =
      payload.type === 'response.output_text.delta' && typeof payload.delta === 'string'
        ? payload.delta
        : ''
    const responseObj =
      (payload.type === 'response.completed' || payload.type === 'response.incomplete') &&
      payload.response &&
      typeof payload.response === 'object'
        ? (payload.response as Record<string, unknown>)
        : payload
    const finishReason =
      payload.type === 'response.incomplete' || responseObj.status === 'incomplete'
        ? 'length'
        : undefined
    return { delta, usage: usageFromResponse(protocol, responseObj), finishReason }
  }
  if (protocol === 'anthropic-messages') {
    let delta = ''
    let finishReason: string | undefined
    let sawReasoning = false
    if (
      payload.type === 'content_block_delta' &&
      payload.delta &&
      typeof payload.delta === 'object'
    ) {
      const deltaObj = payload.delta as Record<string, unknown>
      if (deltaObj.type === 'text_delta' && typeof deltaObj.text === 'string') {
        delta = deltaObj.text
      } else if (deltaObj.type === 'thinking_delta') {
        sawReasoning = true
      }
    }
    if (payload.delta && typeof payload.delta === 'object') {
      const stopReason = (payload.delta as Record<string, unknown>).stop_reason
      if (typeof stopReason === 'string' && stopReason) {
        finishReason = stopReason
      }
    }
    const usageSource =
      payload.message && typeof payload.message === 'object'
        ? (payload.message as Record<string, unknown>)
        : payload
    return {
      delta,
      usage: usageFromResponse(protocol, usageSource),
      finishReason,
      sawReasoning: sawReasoning || undefined
    }
  }
  if (protocol === 'google-generate-content') {
    const candidates = Array.isArray(payload.candidates)
      ? (payload.candidates as Array<Record<string, unknown>>)
      : []
    const first = candidates[0]
    const contentObj =
      first?.content && typeof first.content === 'object'
        ? (first.content as Record<string, unknown>)
        : undefined
    const parts = Array.isArray(contentObj?.parts) ? (contentObj.parts as unknown[]) : []
    const sawReasoning = parts.some(
      (part) =>
        part && typeof part === 'object' && (part as Record<string, unknown>).thought === true
    )
    const finishReason = typeof first?.finishReason === 'string' ? first.finishReason : undefined
    return {
      delta: textFromResponse(protocol, payload),
      usage: usageFromResponse(protocol, payload),
      finishReason,
      sawReasoning: sawReasoning || undefined
    }
  }
  const choices = Array.isArray(payload.choices)
    ? (payload.choices as Array<Record<string, unknown>>)
    : []
  const deltaObj =
    choices[0]?.delta && typeof choices[0].delta === 'object'
      ? (choices[0].delta as Record<string, unknown>)
      : undefined
  const messageObj =
    choices[0]?.message && typeof choices[0].message === 'object'
      ? (choices[0].message as Record<string, unknown>)
      : undefined
  let delta = deltaObj ? extractTextContentField(deltaObj.content) : ''
  if (!delta && !deltaObj && messageObj) {
    delta = extractTextContentField(messageObj.content)
  }
  const finishReason =
    typeof choices[0]?.finish_reason === 'string' ? choices[0].finish_reason : undefined
  const sawReasoning = Boolean(
    deltaObj?.reasoning_content ||
    deltaObj?.reasoning ||
    messageObj?.reasoning_content ||
    messageObj?.reasoning
  )
  return {
    delta,
    usage: usageFromResponse(protocol, payload),
    finishReason,
    sawReasoning: sawReasoning || undefined
  }
}

/** 解析 ReadableStream SSE 分片（处理 UTF-8 跨块解码、半行拼接与 [DONE] 终止） */
export async function consumeSseStream(
  protocol: AiProtocol,
  body: ReadableStream<Uint8Array>,
  onDelta: (delta: string) => void,
  options?: { onActivity?: () => void }
): Promise<{
  content: string
  usage?: AiAskResult['usage']
  finishReason?: string
  sawReasoning?: boolean
}> {
  const reader = body.getReader()
  const decoder = new TextDecoder('utf-8')
  let buffer = ''
  let content = ''
  let mergedUsage: AiAskResult['usage']
  let finishReason: string | undefined
  let sawReasoning = false
  let streamFinished = false

  let eventDataBuffer = ''

  const processDataString = (data: string): boolean => {
    if (!data) return false
    if (data === '[DONE]') {
      streamFinished = true
      return true
    }
    const payload = safeParse<Record<string, unknown> | null>(data, null)
    if (!payload) return false
    if (payload.error || payload.type === 'error' || payload.type === 'response.failed') {
      const errorSource =
        payload.type === 'response.failed' &&
        payload.response &&
        typeof payload.response === 'object'
          ? (payload.response as Record<string, unknown>)
          : payload
      const fallbackMsg = typeof payload.message === 'string' ? payload.message : data
      throw new Error(`模型服务返回错误：${responseError(errorSource, fallbackMsg)}`)
    }
    const {
      delta,
      usage,
      finishReason: frameFinishReason,
      sawReasoning: frameReasoning
    } = extractStreamDelta(protocol, payload)
    if (frameFinishReason) finishReason = frameFinishReason
    if (frameReasoning) sawReasoning = true
    if (usage) {
      mergedUsage = {
        promptTokens: usage.promptTokens ?? mergedUsage?.promptTokens,
        completionTokens: usage.completionTokens ?? mergedUsage?.completionTokens,
        totalTokens: usage.totalTokens ?? mergedUsage?.totalTokens
      }
    }
    if (delta) {
      content += delta
      onDelta(delta)
    }
    return false
  }

  const handleSseLine = (rawLine: string): boolean => {
    const line = rawLine.trimEnd()
    if (!line) {
      if (!eventDataBuffer) return false
      const buffered = eventDataBuffer
      eventDataBuffer = ''
      return processDataString(buffered)
    }
    if (line.startsWith(':') || !line.startsWith('data:')) return false
    const chunk = line.slice(5).trimStart()
    if (!chunk) return false
    if (chunk === '[DONE]') {
      eventDataBuffer = ''
      return processDataString('[DONE]')
    }
    if (safeParse<Record<string, unknown> | null>(chunk, null)) {
      // 新 chunk 本身已构成合法 JSON：丢弃残留非完整缓冲并立即分发
      eventDataBuffer = ''
      return processDataString(chunk)
    }
    if (!eventDataBuffer) {
      // 仅对以 { 或 [ 开头但被换行拆分的 JSON 分片启用多行拼接，防非 JSON 心跳污染缓冲
      if (chunk.startsWith('{') || chunk.startsWith('[')) {
        eventDataBuffer = chunk
      }
      return false
    }
    const candidate = `${eventDataBuffer}\n${chunk}`
    if (safeParse<Record<string, unknown> | null>(candidate, null)) {
      eventDataBuffer = ''
      return processDataString(candidate)
    }
    eventDataBuffer = candidate
    return false
  }

  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) {
        streamFinished = true
        break
      }
      if (value?.byteLength) {
        options?.onActivity?.()
      }
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n')
      let newlineIndex = buffer.indexOf('\n')
      while (newlineIndex >= 0) {
        const line = buffer.slice(0, newlineIndex)
        buffer = buffer.slice(newlineIndex + 1)
        if (handleSseLine(line)) {
          await reader.cancel().catch(() => {})
          return {
            content,
            usage: mergedUsage,
            finishReason,
            sawReasoning: sawReasoning || undefined
          }
        }
        newlineIndex = buffer.indexOf('\n')
      }
    }
    buffer += decoder.decode().replace(/\r\n/g, '\n')
    for (const line of buffer.split('\n')) {
      if (handleSseLine(line)) {
        await reader.cancel().catch(() => {})
        break
      }
    }
    if (eventDataBuffer) {
      const rest = eventDataBuffer
      eventDataBuffer = ''
      processDataString(rest)
    }
  } finally {
    if (!streamFinished) {
      await reader.cancel().catch(() => {})
    }
    reader.releaseLock()
  }
  return {
    content,
    usage: mergedUsage,
    finishReason,
    sawReasoning: sawReasoning || undefined
  }
}
