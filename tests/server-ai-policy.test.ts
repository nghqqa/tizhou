// 服务端 AI 策略单测：用真实的 AiService 配合拦截掉的模型请求，验证 byok / managed / hybrid 三种模式下
// 「用谁的配置、发哪个 Key、允许用户改什么、额度怎么算」，以及平台 Key 与用户 Key 的明文永不出现在输出里
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DatabaseService } from '../src/main/services/database'
import { AesGcmSecretCipher } from '../src/main/services/secret-cipher'
import { AiService } from '../src/main/services/ai'
import { VaultService } from '../src/main/services/vault'
import { AI_ENV, AiPolicy, resolveAiPolicy } from '../src/server/ai-policy'

// 模型域名的解析结果：TEST-NET-3 网段的公网地址，不会被判成私有网络，也不需要真的联网
vi.mock('node:dns/promises', () => ({
  lookup: vi.fn(async () => [{ address: '203.0.113.10', family: 4 }])
}))

const PLATFORM_KEY = 'platform-secret-key-7788'
const USER_KEY = 'sk-user-own-key-4242'
const platform = {
  provider: 'openai-compatible' as const,
  protocol: 'openai-chat' as const,
  baseUrl: 'https://platform.example.com/v1',
  model: 'platform-model',
  apiKey: PLATFORM_KEY,
  temperature: 0.3,
  maxTokens: 1024
}
const USER_CONFIG = {
  provider: 'openai-compatible' as const,
  protocol: 'openai-chat' as const,
  baseUrl: 'https://api.example.com/v1',
  model: 'user-model',
  apiKey: USER_KEY,
  temperature: 0.3,
  maxTokens: 1024
}

interface Captured {
  url: string
  authorization: string | undefined
  body: Record<string, unknown>
}

/** 拦截发往模型服务的请求：记录地址与 Authorization 头，返回一个合法的 OpenAI 对话响应 */
function captureModelRequests(): Captured[] {
  const captured: Captured[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      captured.push({
        url: String(input),
        authorization: new Headers(init?.headers).get('Authorization') ?? undefined,
        body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      })
      return new Response(
        JSON.stringify({
          id: 'chatcmpl-test',
          choices: [
            { index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }
          ],
          usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 }
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    })
  )
  return captured
}

describe('resolveAiPolicy（环境变量解析）', () => {
  const base = {
    [AI_ENV.provider]: platform.provider,
    [AI_ENV.protocol]: platform.protocol,
    [AI_ENV.baseUrl]: platform.baseUrl,
    [AI_ENV.model]: platform.model,
    [AI_ENV.apiKey]: PLATFORM_KEY
  }

  it('默认 byok：不要求平台模型；访客与注册用户的每日限额有默认值', () => {
    expect(resolveAiPolicy({})).toEqual({ mode: 'byok', guestDailyLimit: 5, userDailyLimit: 30 })
    expect(resolveAiPolicy({ [AI_ENV.mode]: 'hybrid', ...base })).toMatchObject({
      mode: 'hybrid',
      guestDailyLimit: 5,
      userDailyLimit: 30,
      platform: { model: 'platform-model', baseUrl: 'https://platform.example.com/v1' }
    })
    expect(
      resolveAiPolicy({
        [AI_ENV.mode]: 'managed',
        ...base,
        [AI_ENV.guestDailyLimit]: '8',
        [AI_ENV.userDailyLimit]: '80'
      })
    ).toMatchObject({ guestDailyLimit: 8, userDailyLimit: 80 })
  })

  it('managed / hybrid 缺少平台模型的地址、模型名或 Key 时拒绝；模式名与数值不合法也拒绝', () => {
    for (const mode of ['managed', 'hybrid']) {
      expect(() => resolveAiPolicy({ [AI_ENV.mode]: mode })).toThrow(AI_ENV.baseUrl)
      expect(() => resolveAiPolicy({ [AI_ENV.mode]: mode, ...base, [AI_ENV.model]: '' })).toThrow(
        AI_ENV.model
      )
      expect(() => resolveAiPolicy({ [AI_ENV.mode]: mode, ...base, [AI_ENV.apiKey]: ' ' })).toThrow(
        AI_ENV.apiKey
      )
    }
    expect(() => resolveAiPolicy({ [AI_ENV.mode]: 'free-for-all' })).toThrow(
      '只能是 byok、managed 或 hybrid'
    )
    expect(() => resolveAiPolicy({ [AI_ENV.guestDailyLimit]: '0' })).toThrow('正整数')
    expect(() => resolveAiPolicy({ [AI_ENV.userDailyLimit]: '-1' })).toThrow('正整数')
    // 只有配置了平台模型（managed / hybrid，或 byok 下顺带配置）时才校验服务类型
    expect(resolveAiPolicy({ [AI_ENV.provider]: 'not-a-provider' })).toMatchObject({ mode: 'byok' })
    expect(() =>
      resolveAiPolicy({ [AI_ENV.mode]: 'managed', ...base, [AI_ENV.provider]: 'not-a-provider' })
    ).toThrow('受支持的服务类型')
    expect(() =>
      resolveAiPolicy({ [AI_ENV.mode]: 'managed', ...base, [AI_ENV.temperature]: 'warm' })
    ).toThrow('数字')
    expect(() =>
      resolveAiPolicy({ [AI_ENV.mode]: 'managed', ...base, [AI_ENV.maxTokens]: '10' })
    ).toThrow('256')
  })

  it('平台模型的接口地址同样要过 SSRF 校验；平台自己可以用本机模型服务（用户不可以）', () => {
    expect(() =>
      resolveAiPolicy({
        [AI_ENV.mode]: 'managed',
        ...base,
        [AI_ENV.baseUrl]: 'https://10.0.0.5/v1'
      })
    ).toThrow('无效')
    expect(() =>
      resolveAiPolicy({
        [AI_ENV.mode]: 'managed',
        ...base,
        [AI_ENV.baseUrl]: 'http://platform.example.com/v1'
      })
    ).toThrow('无效')
    expect(
      resolveAiPolicy({
        [AI_ENV.mode]: 'managed',
        [AI_ENV.provider]: 'ollama',
        [AI_ENV.baseUrl]: 'http://127.0.0.1:11434',
        [AI_ENV.model]: 'llama3',
        [AI_ENV.apiKey]: 'local'
      })
    ).toMatchObject({ platform: { provider: 'ollama', baseUrl: 'http://127.0.0.1:11434' } })
  })
})

describe('AiPolicy 与 AiService', () => {
  let directory: string
  let database: DatabaseService
  const cipher = new AesGcmSecretCipher(Buffer.alloc(32, 3))
  let captured: Captured[]
  const usage = new Map<string, number>()

  const serviceFor = (mode: 'byok' | 'managed' | 'hybrid', userId = 'user-1'): AiService =>
    new AiService(
      database,
      cipher,
      new AiPolicy(
        { mode, platform, guestDailyLimit: 5, userDailyLimit: 30 },
        (id) => usage.get(id) ?? 0
      ).forUser(database)
    )
  const policyFor = (mode: 'byok' | 'managed' | 'hybrid'): AiPolicy =>
    new AiPolicy(
      { mode, platform, guestDailyLimit: 5, userDailyLimit: 30 },
      (id) => usage.get(id) ?? 0
    )

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'tizhou-ai-policy-'))
    database = new DatabaseService(
      join(directory, 'workbench.sqlite'),
      directory,
      join(directory, 'backups')
    )
    new VaultService(database).ensureBuiltinVault()
    captured = captureModelRequests()
    usage.clear()
  })

  afterEach(() => {
    database.close()
    vi.unstubAllGlobals()
    rmSync(directory, { recursive: true, force: true })
  })

  it('byok：一切沿用用户自己的配置与 Key，不占平台额度', async () => {
    const service = serviceFor('byok')
    service.saveConfig(USER_CONFIG)
    expect(service.getConfig()).toMatchObject({ model: 'user-model', hasApiKey: true })
    expect(service.getConfig().keySource).toBeUndefined()
    expect(
      await service.ask({ messages: [{ role: 'user', content: '你好' }], purpose: 'chat' })
    ).toMatchObject({
      content: 'OK',
      provider: 'openai-compatible',
      model: 'user-model'
    })
    expect(captured).toHaveLength(1)
    expect(captured[0]!.url).toBe('https://api.example.com/v1/chat/completions')
    expect(captured[0]!.authorization).toBe(`Bearer ${USER_KEY}`)
    expect(JSON.stringify(captured)).not.toContain(PLATFORM_KEY)
    const policy = policyFor('byok')
    expect(policy.keySource(database)).toBe('user')
    expect(policy.usesPlatformKey(database)).toBe(false)
    expect(policy.viewFor({ userId: 'u', kind: 'guest', createdAt: '' }, database)).toEqual({
      mode: 'byok',
      keySource: 'user',
      dailyLimit: null,
      usedToday: 0
    })
  })

  it('managed：对外只展示平台模型，请求带平台 Key，用户不能改配置；平台信息不写进用户库', async () => {
    const service = serviceFor('managed')
    const view = service.getConfig()
    expect(view).toMatchObject({
      model: 'platform-model',
      hasApiKey: true,
      verified: true,
      keySource: 'platform'
    })
    expect(JSON.stringify(view)).not.toContain(PLATFORM_KEY)
    // 网页端没有模型配置入口，也没有 Key 明文可拿
    expect(Object.keys(view)).not.toContain('apiKey')

    const result = await service.ask({
      messages: [{ role: 'user', content: '你好' }],
      purpose: 'chat'
    })
    expect(result).toMatchObject({ content: 'OK', model: 'platform-model' })
    expect(captured[0]!.url).toBe('https://platform.example.com/v1/chat/completions')
    expect(captured[0]!.authorization).toBe(`Bearer ${PLATFORM_KEY}`)
    expect(JSON.stringify(result)).not.toContain(PLATFORM_KEY)

    expect(() => service.saveConfig(USER_CONFIG)).toThrow('平台统一提供模型')
    // 用户库里没有落下任何模型配置或 Key
    expect(database.getAiRecord()).toBeUndefined()
    // 探活结果属于平台，不冒充成用户配置的状态写进用户库
    expect(await service.test()).toMatchObject({ model: 'platform-model', verified: true })
    expect(database.getAiRecord()).toBeUndefined()
    // 模型列表查询同样用平台 Key
    await service.discoverModels()
    expect(captured.at(-1)!.url).toBe('https://platform.example.com/v1/models')
    expect(captured.at(-1)!.authorization).toBe(`Bearer ${PLATFORM_KEY}`)

    const policy = policyFor('managed')
    expect(policy.viewFor({ userId: 'guest-1', kind: 'guest', createdAt: '' }, database)).toEqual({
      mode: 'managed',
      keySource: 'platform',
      dailyLimit: 5,
      usedToday: 0
    })
    usage.set('user-9', 12)
    expect(
      policy.viewFor({ userId: 'user-9', kind: 'user', createdAt: '' }, database)
    ).toMatchObject({
      dailyLimit: 30,
      usedToday: 12
    })
  })

  it('hybrid：有自带 Key 时用自己的（不占额度），没有时回落平台；清掉 Key 后回到平台', async () => {
    const service = serviceFor('hybrid')
    const policy = policyFor('hybrid')
    expect(service.getConfig()).toMatchObject({ model: 'platform-model', keySource: 'platform' })
    expect(policy.keySource(database)).toBe('platform')

    service.saveConfig({ ...USER_CONFIG, apiKey: undefined })
    // 只保存了模型配置、没带 Key：仍然回落平台（没有 Key 的配置发不出请求）
    expect(policy.keySource(database)).toBe('platform')

    service.saveConfig(USER_CONFIG)
    expect(service.getConfig()).toMatchObject({ model: 'user-model', hasApiKey: true })
    expect(service.getConfig().keySource).toBeUndefined()
    expect(policy.keySource(database)).toBe('user')
    await service.ask({ messages: [{ role: 'user', content: '你好' }], purpose: 'chat' })
    expect(captured.at(-1)!.authorization).toBe(`Bearer ${USER_KEY}`)

    service.clearCredential()
    expect(policy.keySource(database)).toBe('platform')
    expect(service.getConfig()).toMatchObject({ model: 'platform-model', keySource: 'platform' })
    await service.ask({ messages: [{ role: 'user', content: '你好' }], purpose: 'chat' })
    expect(captured.at(-1)!.authorization).toBe(`Bearer ${PLATFORM_KEY}`)
    expect(captured.at(-1)!.url).toBe('https://platform.example.com/v1/chat/completions')
  })

  it('网页端不能保存指向本机模型服务的配置，服务器不会替用户访问自己的端口', () => {
    for (const mode of ['byok', 'hybrid'] as const) {
      const service = serviceFor(mode)
      expect(() =>
        service.saveConfig({
          provider: 'ollama',
          protocol: 'ollama-openai',
          baseUrl: 'http://127.0.0.1:11434',
          model: 'llama3',
          temperature: 0.3,
          maxTokens: 1024
        })
      ).toThrow('本机模型服务')
    }
    expect(captured).toHaveLength(0)
    expect(database.getAiRecord()).toBeUndefined()
  })

  it('用户的 Key 经主密钥加密后落库；换了主密钥就读不回来，而不是把密文当明文用', async () => {
    const service = serviceFor('byok')
    service.saveConfig(USER_CONFIG)
    const stored = String(database.getAiRecord()!.encrypted_key)
    expect(stored).toMatch(/^aesgcm:v1:/)
    expect(stored).not.toContain(USER_KEY)
    expect(cipher.decrypt(stored)).toBe(USER_KEY)
    // 另一个用户（或另一台服务器）拿着别的主密钥打开同一份库：解密失败，得到明确的错误而不是乱码请求
    const stranger = new AiService(
      database,
      new AesGcmSecretCipher(Buffer.alloc(32, 9)),
      policyFor('byok').forUser(database)
    )
    await expect(
      stranger.ask({ messages: [{ role: 'user', content: '你好' }], purpose: 'chat' })
    ).rejects.toThrow('无法解密')
    expect(captured).toHaveLength(0)
  })

  it('dispose 中止全部进行中的流式请求：挂在未结束的模型响应上也能立即收场', async () => {
    // 模型服务发来一帧之后就不再结束：没有 dispose 的话这次请求会一直挂着。
    // 替身要像真实的 fetch 一样响应中止信号：signal 一中止，响应流就报错
    vi.stubGlobal(
      'fetch',
      vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
        const signal = init?.signal ?? null
        return Promise.resolve(
          new Response(
            new ReadableStream<Uint8Array>({
              start(streamController) {
                streamController.enqueue(
                  new TextEncoder().encode('data: {"choices":[{"delta":{"content":"片"}}]}\n\n')
                )
                signal?.addEventListener('abort', () =>
                  streamController.error(
                    new DOMException('This operation was aborted', 'AbortError')
                  )
                )
              }
            }),
            { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
          )
        )
      })
    )
    const service = serviceFor('byok')
    service.saveConfig(USER_CONFIG)
    const chunks: string[] = []
    const streaming = service.askStream(
      { messages: [{ role: 'user', content: '你好' }], purpose: 'chat', requestId: 'stream-1' },
      { onChunk: (delta) => chunks.push(delta) }
    )
    const deadline = Date.now() + 3000
    while (chunks.length === 0 && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 10))
    expect(chunks).toEqual(['片'])

    service.dispose()
    const settled = await Promise.race([
      streaming.then(
        (result) => result,
        (error: unknown) => error
      ),
      new Promise((resolve) => setTimeout(() => resolve('still-pending'), 3000))
    ])
    expect(settled).not.toBe('still-pending')
    expect(settled).toMatchObject({ aborted: true })
  })
})
