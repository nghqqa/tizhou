// Node 服务端集成测试：用临时目录与夹具题库走通真实 HTTP 链路
// （白名单 RPC、SSE 事件精确路由、附件取图与路径穿越防护、题库同步、静态托管、来源校验）。
import { copyFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { AgentStreamEvent } from '../src/shared/contracts'
import { AesGcmSecretCipher } from '../src/main/services/secret-cipher'
import { StudyService } from '../src/main/services/study'
import type { BusinessContext } from '../src/main/ipc/types'
import { ASSET_MANIFEST_FILE } from '../src/server/bank/assets'
import { buildBank } from '../src/server/build-bank'
import { createWorkbenchServer, type WorkbenchServerHandle } from '../src/server/http-server'

import { PNG_BYTES, type FixtureVault, createFixtureVault } from './support/server-bank-fixture'

const testCipher = new AesGcmSecretCipher(Buffer.alloc(32, 7))

/** 桌面专属方法抽样：无论参数如何，服务端都必须回 403 且不执行任何副作用 */
const DESKTOP_ONLY_METHODS = [
  ['vault.connect', { path: 'C:\\Windows' }],
  ['vault.reindex', undefined],
  ['vault.list', undefined],
  ['vault.switch', { id: 'builtin-vault' }],
  ['vault.rollback', { snapshotId: 'x' }],
  ['vault.asset', { sourceFilePath: 'a.md', assetPath: 'a.png' }],
  ['questions.update', { id: 'x' }],
  [
    'questions.library.export',
    { tab: 'wrong', includeAnswers: true, includeNotes: true, format: 'pdf' }
  ],
  ['reports.exportMarkdown', { range: '7d' }],
  ['reports.exportObsidian', { range: '7d' }],
  ['ai.vlmConfig.save', { enabled: true, mode: 'custom' }],
  ['knowledgeBuilder.job.start', {}],
  ['knowledgeBuilder.publish', { jobId: 'x' }],
  ['obsidian.backup', undefined],
  ['app.update.install', undefined],
  ['folder.pick', { title: 'x' }],
  ['backup.restore', { path: 'x' }],
  ['migration.import', { sourcePath: 'x' }],
  ['diagnostics.run', undefined],
  ['runtime.status', undefined],
  ['window.fullscreen.toggle', undefined]
] as const

interface RpcResponse {
  status: number
  body: Record<string, unknown>
}

async function rpc(
  origin: string,
  method: string,
  params?: unknown,
  headers: Record<string, string> = {}
): Promise<RpcResponse> {
  const response = await fetch(`${origin}/api/rpc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(params === undefined ? { method } : { method, params })
  })
  const body = (await response.json()) as Record<string, unknown>
  return { status: response.status, body }
}

function resultOf<T = Record<string, unknown>>(response: RpcResponse): T {
  expect(response.status, JSON.stringify(response.body)).toBe(200)
  expect(response.body.ok).toBe(true)
  return response.body.result as T
}

interface SseFrame {
  event?: string
  data?: string
  comment?: string
}

function parseSseFrame(raw: string): SseFrame {
  const frame: SseFrame = {}
  for (const line of raw.split('\n')) {
    if (line.startsWith(':')) frame.comment = line.slice(1).trim()
    else if (line.startsWith('event:')) frame.event = line.slice(6).trim()
    else if (line.startsWith('data:')) frame.data = line.slice(5).trim()
  }
  return frame
}

interface SseConnection {
  frames: SseFrame[]
  opened: Promise<void>
  close: () => Promise<void>
}

/** 用 fetch 直接读 SSE 流：EventSource 的解析规则（空行分帧、冒号注释、event/data 行）在这里手工实现 */
async function openEvents(origin: string, clientId: string): Promise<SseConnection> {
  const controller = new AbortController()
  const frames: SseFrame[] = []
  let markOpened: () => void = () => {}
  const opened = new Promise<void>((resolve) => {
    markOpened = resolve
  })
  const response = await fetch(`${origin}/api/events?clientId=${encodeURIComponent(clientId)}`, {
    signal: controller.signal,
    headers: { Accept: 'text/event-stream' }
  })
  expect(response.status).toBe(200)
  expect(response.headers.get('content-type')).toBe('text/event-stream; charset=utf-8')
  const reader = response.body!.getReader()
  const decoder = new TextDecoder()
  const pump = (async (): Promise<void> => {
    let buffer = ''
    try {
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        let index = buffer.indexOf('\n\n')
        while (index >= 0) {
          frames.push(parseSseFrame(buffer.slice(0, index)))
          buffer = buffer.slice(index + 2)
          markOpened()
          index = buffer.indexOf('\n\n')
        }
      }
    } catch {
      // 调用方 abort 时读取中断，属正常结束
    }
  })()
  return {
    frames,
    opened,
    close: async () => {
      controller.abort()
      await pump
    }
  }
}

async function waitFor<T>(
  probe: () => T | undefined | false | Promise<T | undefined | false>,
  timeoutMs = 4000
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await probe()
    if (value) return value
    if (Date.now() > deadline) throw new Error('等待条件超时')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

/** 用 node:http 发原始请求：fetch 不允许改写 Host 头，而验证 DNS 重绑定与开发代理场景恰恰需要自定义 Host */
function rawRequest(
  origin: string,
  options: { method: string; headers: Record<string, string>; path?: string; body?: string }
): Promise<{ status: number; headers: Record<string, string>; body: string }> {
  const { hostname, port } = new URL(origin)
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      {
        hostname,
        port,
        method: options.method,
        path: options.path ?? '/api/rpc',
        headers: options.headers
      },
      (response) => {
        const chunks: Buffer[] = []
        response.on('data', (chunk: Buffer) => chunks.push(chunk))
        response.on('end', () =>
          resolve({
            status: response.statusCode ?? 0,
            headers: Object.fromEntries(
              Object.entries(response.headers).map(([key, value]) => [key, String(value)])
            ),
            body: Buffer.concat(chunks).toString('utf8')
          })
        )
      }
    )
    request.on('error', reject)
    request.end(options.body)
  })
}

/** 递归复制目录（不跟随符号链接）：Node 在 Windows 上对含中文路径的 cpSync 有已知问题 */
function copyDirectory(source: string, target: string): void {
  mkdirSync(target, { recursive: true })
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    const from = join(source, entry.name)
    const to = join(target, entry.name)
    if (entry.isDirectory()) copyDirectory(from, to)
    else if (entry.isFile()) copyFileSync(from, to)
  }
}

interface FakeServices {
  ai: unknown
  study: StudyService
  agent: unknown
  askStream: ReturnType<typeof vi.fn>
  agentRun: ReturnType<typeof vi.fn>
  evaluateConstructed: ReturnType<typeof vi.spyOn>
}

/** 每个服务端实例一套可观测的替身：AI 与 Agent 的流式输出在测试里同步产生，便于断言事件路由 */
function createFakeServices(): FakeServices {
  const askStream = vi.fn(
    async (_params: { requestId?: string }, callbacks: { onChunk: (delta: string) => void }) => {
      callbacks.onChunk('你好')
      callbacks.onChunk('，世界')
      return { content: '你好，世界', provider: 'fake', model: 'fake-model' }
    }
  )
  const ai = {
    askStream,
    cancelStream: vi.fn(() => true),
    getConfig: () => ({
      provider: 'openai',
      protocol: 'openai-chat',
      baseUrl: '',
      model: 'fake-model',
      temperature: 0.3,
      maxTokens: 1024,
      hasApiKey: false,
      verified: false
    })
  }
  const study = new StudyService({} as never, ai as never)
  const evaluateConstructed = vi
    .spyOn(study, 'evaluateConstructed')
    .mockImplementation(async (input: { promptId?: string; requestId?: string }, options) => {
      options?.onChunk?.('批改片段')
      return {
        id: 'eval-1',
        promptId: input.promptId ?? 'p',
        score: 8,
        dimensions: [],
        summary: '不错',
        suggestions: [],
        createdAt: '2026-12-14T00:00:00.000Z',
        provider: 'fake'
      }
    })
  const agentRun = vi.fn(
    async (input: { requestId: string }, emit: (event: AgentStreamEvent) => void) => {
      emit({ requestId: input.requestId, type: 'status', text: '开始分析' })
      emit({ requestId: input.requestId, type: 'chunk', delta: '结论' })
      return {
        content: '结论',
        toolSteps: [],
        proposals: [],
        provider: 'fake',
        model: 'fake-model'
      }
    }
  )
  const agent = { run: agentRun, cancel: vi.fn(() => true), executeAction: vi.fn() }
  return { ai, study, agent, askStream, agentRun, evaluateConstructed }
}

describe('Node 服务端', () => {
  let fixture: FixtureVault
  let bankDir: string
  let dataDir: string
  let staticDir: string
  const handles: WorkbenchServerHandle[] = []
  let dataDirCounter = 0

  beforeAll(() => {
    fixture = createFixtureVault()
    bankDir = join(fixture.dir, 'bank')
    dataDir = join(fixture.dir, 'data')
    staticDir = join(fixture.dir, 'static-web')
    buildBank({ vaultPath: fixture.root, outDir: bankDir })
    mkdirSync(join(staticDir, 'assets'), { recursive: true })
    writeFileSync(
      join(staticDir, 'index.html'),
      '<!doctype html><html><body><div id="root"></div><script type="module" src="./assets/app-abc123.js"></script></body></html>',
      'utf8'
    )
    writeFileSync(join(staticDir, 'assets', 'app-abc123.js'), 'console.log("web")', 'utf8')
    writeFileSync(join(staticDir, 'assets', 'theme.css'), 'body{color:#111}', 'utf8')
  })

  afterAll(() => {
    fixture.cleanup()
  })

  async function startServer(
    options: {
      freshDataDir?: boolean
      staticDir?: string | null
      allowedOrigins?: string[]
      maxBodyBytes?: number
      bankDir?: string
    } = {}
  ): Promise<{ handle: WorkbenchServerHandle; services: FakeServices }> {
    const services = createFakeServices()
    const handle = await createWorkbenchServer({
      bankDir: options.bankDir ?? bankDir,
      dataDir: options.freshDataDir ? join(fixture.dir, `data-${++dataDirCounter}`) : dataDir,
      port: 0,
      cipher: testCipher,
      heartbeatMs: 40,
      maxBodyBytes: options.maxBodyBytes,
      staticDir: options.staticDir === null ? undefined : (options.staticDir ?? staticDir),
      allowedOrigins: options.allowedOrigins ?? [],
      log: () => {},
      services: services as unknown as Pick<BusinessContext, 'ai' | 'study' | 'agent'>
    })
    handles.push(handle)
    return { handle, services }
  }

  async function health(origin: string): Promise<Record<string, any>> {
    const response = await fetch(`${origin}/api/health`)
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    return (await response.json()) as Record<string, any>
  }

  it('GET /api/health 返回服务状态与题库统计', async () => {
    const { handle } = await startServer({ freshDataDir: true })
    const healthData = await health(handle.origin)
    expect(healthData).toMatchObject({
      ok: true,
      status: 'ok',
      version: expect.stringMatching(/^\d+\.\d+\.\d+/),
      bank: { name: 'vault', questionCount: 4, documentCount: 1 }
    })
    expect(healthData.assetCount).toBe(5)
    expect(healthData.uptimeSeconds).toBeGreaterThanOrEqual(0)
    expect(handle.catalogSynced).toBe(true)
  })

  describe('POST /api/rpc', () => {
    it('bootstrap 返回工作台数据、设置、只读题库信息与服务端运行时标记', async () => {
      const { handle } = await startServer({ freshDataDir: true })
      const bootstrap = resultOf<Record<string, any>>(
        await rpc(handle.origin, 'bootstrap', undefined, { 'X-Tizhou-Client-Id': 'tab-1' })
      )
      expect(Object.keys(bootstrap.dashboard)).toContain('todayAttempts')
      expect(bootstrap.settings.dailyTarget).toBeGreaterThan(0)
      expect(bootstrap.vault).toMatchObject({
        id: handle.catalog.bankId,
        name: 'vault',
        path: `catalog://${handle.catalog.bankId}`,
        questionCount: 4,
        documentCount: 1,
        isBuiltin: false
      })
      expect(bootstrap.runtime).toEqual({
        version: handle.runtime.version,
        startedAt: expect.any(String),
        bank: {
          id: handle.catalog.bankId,
          fingerprint: handle.catalog.fingerprint,
          builtAt: handle.catalog.builtAt
        }
      })
      // 响应是统一信封
      const raw = await rpc(handle.origin, 'vault.active')
      expect(raw.body).toEqual({ ok: true, result: raw.body.result })
    })

    it('白名单外的桌面专属方法一律 403，且不产生任何副作用', async () => {
      const { handle } = await startServer({ freshDataDir: true })
      for (const [method, params] of DESKTOP_ONLY_METHODS) {
        const response = await rpc(handle.origin, method, params)
        expect(response.status, method).toBe(403)
        expect(response.body.ok, method).toBe(false)
        expect(String(response.body.error)).toContain('网页端不可用')
      }
      // vault.connect 没有被真正执行：活动题库仍是发布的那一个
      const vault = resultOf<Record<string, any>>(await rpc(handle.origin, 'vault.active'))
      expect(vault.id).toBe(handle.catalog.bankId)
      expect(vault.questionCount).toBe(4)
    })

    it('未知方法与不存在的接口路径分别回 403 与 404', async () => {
      const { handle } = await startServer({ freshDataDir: true })
      expect((await rpc(handle.origin, 'no.suchMethod')).status).toBe(403)
      const response = await fetch(`${handle.origin}/api/nope`)
      expect(response.status).toBe(404)
      expect(response.headers.get('content-type')).toContain('application/json')
      expect(((await response.json()) as Record<string, unknown>).ok).toBe(false)
    })

    it('请求体不合法时回 400 / 415 / 413，不带信封以外的内容', async () => {
      const { handle } = await startServer({ freshDataDir: true, maxBodyBytes: 256 })
      const post = (body: string, contentType = 'application/json'): Promise<Response> =>
        fetch(`${handle.origin}/api/rpc`, {
          method: 'POST',
          headers: { 'Content-Type': contentType },
          body
        })
      const read = async (
        response: Promise<Response>
      ): Promise<[number, Record<string, unknown>]> => {
        const resolved = await response
        return [resolved.status, (await resolved.json()) as Record<string, unknown>]
      }
      // 强制 JSON 内容类型：text/plain 的跨站「简单请求」不会触发预检，必须在这里挡住
      expect(await read(post('{broken'))).toEqual([
        400,
        { ok: false, error: '请求体不是合法的 JSON' }
      ])
      expect(await read(post('[1,2]'))).toEqual([
        400,
        { ok: false, error: '请求体必须是 JSON 对象' }
      ])
      expect(await read(post('{}'))).toEqual([400, { ok: false, error: '缺少有效的 method 字段' }])
      expect(await read(post('{"method":"dashboard.get","params":[]}'))).toEqual([
        400,
        { ok: false, error: 'params 必须是对象' }
      ])
      expect((await read(post('{}', 'text/plain')))[0]).toBe(415)
      expect(
        (
          await read(
            post(JSON.stringify({ method: 'note.save', params: { content: 'x'.repeat(600) } }))
          )
        )[0]
      ).toBe(413)
    })

    it('学习数据可写并进入工作台；业务处理器抛错时以 200 + ok:false 信封回给发起方', async () => {
      const { handle } = await startServer({ freshDataDir: true })
      const questions = resultOf<Array<Record<string, any>>>(
        await rpc(handle.origin, 'vault.search')
      )
      expect(questions).toHaveLength(4)
      const target = questions.find((question) => question.id.endsWith(':q-plain'))!
      const submitted = resultOf<Record<string, any>>(
        await rpc(handle.origin, 'attempt.submit', {
          questionId: target.id,
          answer: ['故意答错'],
          durationSeconds: 9,
          mode: 'practice'
        })
      )
      expect(submitted.correct).toBe(false)
      const dashboard = resultOf<Record<string, any>>(await rpc(handle.origin, 'dashboard.get'))
      expect(dashboard.todayAttempts).toBe(1)
      expect(dashboard.wrongQuestions).toBe(1)
      expect(dashboard.totalQuestions).toBe(4)

      // 业务处理器抛出的提示是预期内失败：HTTP 200 + ok:false 信封，浏览器控制台不会出现资源加载失败
      const failure = await rpc(handle.origin, 'exam.createPaper', { paper: '不存在的试卷' })
      expect(failure.status).toBe(200)
      expect(failure.body).toEqual({
        ok: false,
        error: '该试卷在当前知识库中可用题目不足（联考去重后残余过少），无法整卷组卷'
      })
      // handler 抛错不会把服务端带崩：后续请求照常
      expect((await rpc(handle.origin, 'settings.get')).status).toBe(200)
    })
  })

  describe('GET /api/events（SSE）', () => {
    it('ai-stream 事件只送达发起请求的标签页，其他标签页收不到', async () => {
      const { handle, services } = await startServer({ freshDataDir: true })
      const tabA = await openEvents(handle.origin, 'tab-a')
      const tabB = await openEvents(handle.origin, 'tab-b')
      await Promise.all([tabA.opened, tabB.opened])
      expect(tabA.frames[0]).toEqual({ comment: 'connected' })

      const streamed = resultOf<Record<string, unknown>>(
        await rpc(
          handle.origin,
          'ai.askStream',
          { messages: [{ role: 'user', content: '你好' }], purpose: 'chat', requestId: 'req-ai' },
          { 'X-Tizhou-Client-Id': 'tab-a' }
        )
      )
      expect(streamed.content).toBe('你好，世界')
      const aEvents = await waitFor(() => {
        const events = tabA.frames.filter((frame) => frame.event === 'ai-stream')
        return events.length >= 3 && events
      })
      expect(aEvents.map((frame) => JSON.parse(frame.data!))).toEqual([
        { requestId: 'req-ai', type: 'chunk', delta: '你好' },
        { requestId: 'req-ai', type: 'chunk', delta: '，世界' },
        { requestId: 'req-ai', type: 'done', content: '你好，世界' }
      ])
      // 给 B 留出「如果被错误广播就会到达」的时间
      await new Promise((resolve) => setTimeout(resolve, 120))
      expect(tabB.frames.filter((frame) => frame.event === 'ai-stream')).toEqual([])
      expect(services.askStream).toHaveBeenCalledTimes(1)
      await Promise.all([tabA.close(), tabB.close()])
    })

    it('agent-event 与带 requestId 的 constructed.evaluate 同样只回到发起方', async () => {
      const { handle, services } = await startServer({ freshDataDir: true })
      const tabA = await openEvents(handle.origin, 'tab-a')
      const tabB = await openEvents(handle.origin, 'tab-b')
      await Promise.all([tabA.opened, tabB.opened])

      await rpc(
        handle.origin,
        'agent.run',
        { requestId: 'req-agent', messages: [{ role: 'user', content: '帮我诊断' }] },
        { 'X-Tizhou-Client-Id': 'tab-b' }
      )
      await waitFor(() => tabB.frames.filter((frame) => frame.event === 'agent-event').length >= 2)
      await rpc(
        handle.origin,
        'constructed.evaluate',
        { promptId: 'p-1', title: '大作文', content: '正文', requestId: 'req-eval' },
        { 'X-Tizhou-Client-Id': 'tab-b' }
      )
      const bStream = await waitFor(
        () => tabB.frames.filter((frame) => frame.event === 'ai-stream').length >= 1 && tabB.frames
      )
      expect(JSON.parse(bStream.filter((frame) => frame.event === 'ai-stream')[0]!.data!)).toEqual({
        requestId: 'req-eval',
        type: 'chunk',
        delta: '批改片段'
      })
      await new Promise((resolve) => setTimeout(resolve, 120))
      expect(tabA.frames.filter((frame) => frame.event)).toEqual([])
      expect(services.agentRun).toHaveBeenCalledTimes(1)
      expect(services.evaluateConstructed).toHaveBeenCalledTimes(1)
      await Promise.all([tabA.close(), tabB.close()])
    })

    it('settings-updated 通知所有在线标签页；心跳保活；连接断开后清理连接表', async () => {
      const { handle } = await startServer({ freshDataDir: true })
      const tabA = await openEvents(handle.origin, 'tab-a')
      const tabB = await openEvents(handle.origin, 'tab-b')
      await Promise.all([tabA.opened, tabB.opened])
      expect((await health(handle.origin)).connections).toBe(2)

      resultOf(
        await rpc(
          handle.origin,
          'settings.save',
          { dailyTarget: 45 },
          { 'X-Tizhou-Client-Id': 'tab-a' }
        )
      )
      await Promise.all([
        waitFor(() => tabA.frames.some((frame) => frame.event === 'settings-updated')),
        waitFor(() => tabB.frames.some((frame) => frame.event === 'settings-updated'))
      ])
      expect(
        JSON.parse(tabA.frames.find((frame) => frame.event === 'settings-updated')!.data!)
      ).toMatchObject({ dailyTarget: 45 })

      // 心跳是注释帧，浏览器 EventSource 不会派发，但能维持连接不被中间设备断开
      await waitFor(() => tabA.frames.filter((frame) => frame.comment === 'ping').length >= 2)
      await Promise.all([tabA.close(), tabB.close()])
      await waitFor(async () => (await health(handle.origin)).connections === 0)
    })

    it('缺少或非法的 clientId 回 400，不建立长连接', async () => {
      const { handle } = await startServer({ freshDataDir: true })
      for (const query of [
        '',
        '?clientId=',
        '?clientId=bad%20id',
        '?clientId=' + 'x'.repeat(200)
      ]) {
        const response = await fetch(`${handle.origin}/api/events${query}`)
        expect(response.status, query).toBe(400)
        expect(((await response.json()) as Record<string, unknown>).ok).toBe(false)
      }
    })
  })

  describe('GET /api/assets（只读附件）', () => {
    it('按清单取图：返回正确 Content-Type、缓存头与 ETag，协商命中回 304', async () => {
      const { handle } = await startServer({ freshDataDir: true })
      const url = `${handle.origin}/api/assets?${new URLSearchParams({
        sourceFilePath: 'xingce/q-image.md',
        assetPath: '../attachments/fig1.png'
      })}`
      const response = await fetch(url)
      expect(response.status).toBe(200)
      expect(response.headers.get('content-type')).toBe('image/png')
      expect(response.headers.get('cache-control')).toBe('public, max-age=86400')
      expect(response.headers.get('x-content-type-options')).toBe('nosniff')
      const etag = response.headers.get('etag')
      expect(etag).toMatch(/^"[0-9a-f]{64}"$/)
      expect(Buffer.from(await response.arrayBuffer())).toEqual(PNG_BYTES)

      const revalidated = await fetch(url, { headers: { 'If-None-Match': etag! } })
      expect(revalidated.status).toBe(304)
      const head = await fetch(url, { method: 'HEAD' })
      expect(head.status).toBe(200)
      expect(await head.text()).toBe('')
    })

    it('路径穿越、绝对路径与站外地址一律拒绝（403），格式非法 400，未收录 404', async () => {
      const { handle } = await startServer({ freshDataDir: true })
      const cases: Array<[Record<string, string>, number]> = [
        [{ sourceFilePath: '../../package.json', assetPath: 'package.json' }, 403],
        [{ sourceFilePath: 'xingce/q-image.md', assetPath: '../../../etc/passwd' }, 403],
        [{ sourceFilePath: 'xingce/q-image.md', assetPath: '..%5C..%5Csecret.key' }, 403],
        [{ sourceFilePath: 'xingce/q-image.md', assetPath: '..\\..\\secret.key' }, 403],
        [{ sourceFilePath: '/etc/passwd', assetPath: 'x' }, 403],
        [{ sourceFilePath: 'xingce/q-image.md', assetPath: 'C:\\Windows\\win.ini' }, 403],
        [{ sourceFilePath: 'xingce/q-image.md', assetPath: 'https://evil.example/x.png' }, 403],
        [
          {
            sourceFilePath: 'xingce/q-image.md',
            assetPath: 'attachments%2F..%2F..%2F..%2Fsecret.key'
          },
          403
        ],
        [{ sourceFilePath: 'xingce/q-image.md', assetPath: '%E0%A4%A' }, 400],
        [{ sourceFilePath: 'xingce/q-image.md' }, 400],
        [{ assetPath: '../attachments/fig1.png' }, 400],
        [{ sourceFilePath: 'xingce/q-image.md', assetPath: '../attachments/nope.png' }, 404],
        // 归一化后撞上对象继承属性名：只能当作「清单里没有」，不能把原型上的东西误认成附件条目
        [{ sourceFilePath: 'xingce/q-image.md', assetPath: 'constructor' }, 404],
        [{ sourceFilePath: 'xingce/q-image.md', assetPath: '__proto__' }, 404],
        [{ sourceFilePath: 'xingce/q-image.md', assetPath: 'hasOwnProperty' }, 404]
      ]
      for (const [query, expected] of cases) {
        const response = await fetch(`${handle.origin}/api/assets?${new URLSearchParams(query)}`)
        expect(response.status, JSON.stringify(query)).toBe(expected)
        const body = (await response.json()) as Record<string, unknown>
        expect(body.ok, JSON.stringify(query)).toBe(false)
        expect(typeof body.error).toBe('string')
      }
    })
  })

  describe('题库同步到用户库', () => {
    it('首次启动同步；题库未变时重启不再同步；题库变化后重启重新同步，旧题的用户数据按外键级联、作答历史保留', async () => {
      const first = await startServer()
      expect(first.handle.catalogSynced).toBe(true)
      const questions = resultOf<Array<Record<string, any>>>(
        await rpc(first.handle.origin, 'vault.search')
      )
      const plain = questions.find((question) => question.id.endsWith(':q-plain'))!
      const image = questions.find((question) => question.id.endsWith(':q-image'))!
      for (const question of [plain, image]) {
        resultOf(
          await rpc(first.handle.origin, 'attempt.submit', {
            questionId: question.id,
            answer: ['答错'],
            durationSeconds: 5,
            mode: 'practice'
          })
        )
      }
      await first.handle.close()

      const unchanged = await startServer()
      expect(unchanged.handle.catalogSynced).toBe(false)
      expect(
        resultOf<Record<string, any>>(await rpc(unchanged.handle.origin, 'dashboard.get'))
          .todayAttempts
      ).toBe(2)
      await unchanged.handle.close()

      // 题库重新发布：移走 q-plain 一题
      fixture.remove('xingce/q-plain.md')
      const rebuilt = buildBank({ vaultPath: fixture.root, outDir: bankDir })
      expect(rebuilt.questions).toBe(3)
      const changed = await startServer()
      expect(changed.handle.catalogSynced).toBe(true)
      const remaining = resultOf<Array<Record<string, any>>>(
        await rpc(changed.handle.origin, 'vault.search')
      )
      expect(remaining.map((question) => question.id).sort()).toEqual(
        questions
          .filter((question) => question.id !== plain.id)
          .map((question) => question.id)
          .sort()
      )
      expect(
        resultOf<Record<string, any>>(await rpc(changed.handle.origin, 'vault.active'))
          .questionCount
      ).toBe(3)
      await changed.handle.close()

      const user = new DatabaseSync(join(dataDir, 'workbench.sqlite'), { readOnly: true })
      try {
        const count = (sql: string, ...params: string[]): number =>
          Number((user.prepare(sql).get(...params) as { count: number }).count)
        // 被移除题目的错题记录随题目级联清理，与桌面端重新索引一致；作答历史不依赖题目，全部保留
        expect(count('SELECT COUNT(*) AS count FROM attempts')).toBe(2)
        expect(
          count('SELECT COUNT(*) AS count FROM wrong_questions WHERE question_id = ?', plain.id)
        ).toBe(0)
        expect(
          count('SELECT COUNT(*) AS count FROM wrong_questions WHERE question_id = ?', image.id)
        ).toBe(1)
      } finally {
        user.close()
      }
    })
  })

  describe('静态站点托管', () => {
    it('托管 dist-web：入口页、SPA 回退、带哈希的资产永久缓存、ETag 协商', async () => {
      const { handle } = await startServer({ freshDataDir: true })
      const index = await fetch(`${handle.origin}/`)
      expect(index.status).toBe(200)
      expect(index.headers.get('content-type')).toBe('text/html; charset=utf-8')
      expect(index.headers.get('cache-control')).toBe('no-cache')
      expect(await index.text()).toContain('id="root"')

      const route = await fetch(`${handle.origin}/practice`, { headers: { Accept: 'text/html' } })
      expect(route.status).toBe(200)
      expect(await route.text()).toContain('id="root"')

      const script = await fetch(`${handle.origin}/assets/app-abc123.js`)
      expect(script.headers.get('content-type')).toBe('text/javascript; charset=utf-8')
      expect(script.headers.get('cache-control')).toBe('public, max-age=31536000, immutable')
      expect(script.headers.get('x-content-type-options')).toBe('nosniff')
      const etag = script.headers.get('etag')
      expect(
        (
          await fetch(`${handle.origin}/assets/app-abc123.js`, {
            headers: { 'If-None-Match': etag! }
          })
        ).status
      ).toBe(304)
      const css = await fetch(`${handle.origin}/assets/theme.css`)
      expect(css.headers.get('content-type')).toBe('text/css; charset=utf-8')

      const head = await fetch(`${handle.origin}/`, { method: 'HEAD' })
      expect(head.status).toBe(200)
      expect(await head.text()).toBe('')
    })

    it('越出站点根目录或不存在文件的地址回 404；非 GET/HEAD 回 405', async () => {
      const { handle } = await startServer({ freshDataDir: true })
      // 站点根目录之外确实有一份文件：任何写法都不能把它取出来
      const outsideFile = join(fixture.dir, 'outside-secret.txt')
      writeFileSync(outsideFile, 'top-secret', 'utf8')
      for (const path of [
        '/..%2fpackage.json',
        '/..%2foutside-secret.txt',
        '/assets/..%2f..%2fsecret.txt',
        '/assets%2f..%2f..%2f..%2foutside-secret.txt',
        '/..%5coutside-secret.txt',
        '/missing.png',
        '/assets/nope.js'
      ]) {
        const response = await fetch(`${handle.origin}${path}`, {
          headers: { Accept: 'text/html' }
        })
        expect(response.status, path).toBe(404)
        expect(await response.text(), path).not.toContain('top-secret')
      }
      const post = await fetch(`${handle.origin}/`, { method: 'POST', body: 'x' })
      expect(post.status).toBe(405)
      expect(post.headers.get('allow')).toBe('GET, HEAD')
    })

    it('未配置静态目录时不托管站点，回一句带指引的 404', async () => {
      const { handle } = await startServer({ freshDataDir: true, staticDir: null })
      const response = await fetch(`${handle.origin}/`)
      expect(response.status).toBe(404)
      expect(((await response.json()) as Record<string, unknown>).error).toContain('build:web')
    })
  })

  describe('来源校验与 CORS', () => {
    it('同源请求放行；浏览器里别的站点发来的请求一律 403', async () => {
      const { handle } = await startServer({ freshDataDir: true })
      const sameOrigin = await fetch(`${handle.origin}/api/rpc`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: handle.origin },
        body: JSON.stringify({ method: 'settings.get' })
      })
      expect(sameOrigin.status).toBe(200)

      for (const origin of ['https://evil.example', 'null', 'http://127.0.0.1:1']) {
        const blocked = await fetch(`${handle.origin}/api/rpc`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Origin: origin },
          body: JSON.stringify({ method: 'dashboard.get' })
        })
        expect(blocked.status, origin).toBe(403)
      }
      const healthBlocked = await fetch(`${handle.origin}/api/health`, {
        headers: { Origin: 'https://evil.example' }
      })
      expect(healthBlocked.status).toBe(403)
    })

    it('Host 不是本机回环主机名或白名单主机时拒绝：挡住 DNS 重绑定；Vite 开发代理的主机名放行', async () => {
      const { handle } = await startServer({ freshDataDir: true })
      const json = { 'Content-Type': 'application/json' }
      const body = JSON.stringify({ method: 'dashboard.get' })
      // DNS 重绑定：攻击者的域名解析到本机，页面对自己域名下的请求既是「同源」又带着合法 Origin
      const rebound = await rawRequest(handle.origin, {
        method: 'POST',
        headers: { ...json, Host: 'evil.example:8787', Origin: 'http://evil.example:8787' },
        body
      })
      expect(rebound.status).toBe(403)
      // 只伪造 Host、不带 Origin（非浏览器客户端也会带上 Host）同样拒绝
      const wrongHost = await rawRequest(handle.origin, {
        method: 'POST',
        headers: { ...json, Host: '192.168.1.5:8787' },
        body
      })
      expect(wrongHost.status).toBe(403)

      // 开发模式：Vite 开发服务器把 /api 代理到本服务并保留 Host（localhost:5173），页面来源与之一致
      const proxied = await rawRequest(handle.origin, {
        method: 'POST',
        headers: { ...json, Host: 'localhost:5173', Origin: 'http://localhost:5173' },
        body
      })
      expect(proxied.status).toBe(200)
      expect(JSON.parse(proxied.body).ok).toBe(true)
    })

    it('显式白名单来源：预检放行 X-Tizhou-Client-Id 与 Authorization，实际请求回 CORS 头', async () => {
      const { handle } = await startServer({
        freshDataDir: true,
        allowedOrigins: ['https://app.example']
      })
      const preflight = await fetch(`${handle.origin}/api/rpc`, {
        method: 'OPTIONS',
        headers: {
          Origin: 'https://app.example',
          'Access-Control-Request-Method': 'POST',
          'Access-Control-Request-Headers': 'content-type, x-tizhou-client-id, authorization'
        }
      })
      expect(preflight.status).toBe(204)
      expect(preflight.headers.get('access-control-allow-origin')).toBe('https://app.example')
      expect(preflight.headers.get('access-control-allow-credentials')).toBe('true')
      expect(preflight.headers.get('vary')).toBe('Origin')
      const allowHeaders = (preflight.headers.get('access-control-allow-headers') ?? '')
        .toLowerCase()
        .split(',')
        .map((item) => item.trim())
      expect(allowHeaders).toEqual(
        expect.arrayContaining(['content-type', 'x-tizhou-client-id', 'authorization'])
      )

      const actual = await fetch(`${handle.origin}/api/rpc`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://app.example',
          Authorization: 'Bearer not-checked-in-phase-2'
        },
        body: JSON.stringify({ method: 'dashboard.get' })
      })
      expect(actual.status).toBe(200)
      expect(actual.headers.get('access-control-allow-origin')).toBe('https://app.example')

      const denied = await fetch(`${handle.origin}/api/rpc`, {
        method: 'OPTIONS',
        headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST' }
      })
      expect(denied.status).toBe(403)
      expect(denied.headers.get('access-control-allow-origin')).toBeNull()
    })
  })

  describe('启动时的题库产物校验', () => {
    it('题库与附件清单不匹配、清单被篡改或题库缺失时拒绝启动', async () => {
      const mismatchDir = join(fixture.dir, 'bank-mismatch')
      copyDirectory(bankDir, mismatchDir)
      const manifestPath = join(mismatchDir, ASSET_MANIFEST_FILE)
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, any>
      writeFileSync(
        manifestPath,
        JSON.stringify({ ...manifest, fingerprint: '0'.repeat(64) }),
        'utf8'
      )
      await expect(startServer({ freshDataDir: true, bankDir: mismatchDir })).rejects.toThrow(
        '不匹配'
      )

      const tamperedDir = join(fixture.dir, 'bank-tampered')
      copyDirectory(bankDir, tamperedDir)
      const tamperedPath = join(tamperedDir, ASSET_MANIFEST_FILE)
      const tampered = JSON.parse(readFileSync(tamperedPath, 'utf8')) as {
        assets: Record<string, any>
      }
      tampered.assets['attachments/fig1.png'].file = '../../../package.json'
      writeFileSync(tamperedPath, JSON.stringify(tampered), 'utf8')
      await expect(startServer({ freshDataDir: true, bankDir: tamperedDir })).rejects.toThrow(
        '附件清单条目不合法'
      )

      const missingDir = join(fixture.dir, 'bank-missing')
      mkdirSync(missingDir, { recursive: true })
      await expect(startServer({ freshDataDir: true, bankDir: missingDir })).rejects.toThrow(
        '未找到题库文件'
      )
    })
  })

  afterAll(async () => {
    for (const handle of handles) {
      await handle.close().catch(() => {})
    }
  })
})
