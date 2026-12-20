// Node 服务端集成测试：用临时目录与夹具题库走通真实 HTTP 链路
// （访客鉴权、白名单 RPC、SSE 事件精确路由与票据、附件取图与路径穿越防护、题库重新发布、静态托管、来源校验）。
// 账号流程、多用户隔离与 AI 策略见 server-auth.test.ts
import { copyFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { AesGcmSecretCipher } from '../src/main/services/secret-cipher'
import { ASSET_MANIFEST_FILE } from '../src/main/services/bank/assets'
import { buildBank } from '../src/server/build-bank'
import { EventHub } from '../src/server/events'
import {
  createWorkbenchServer,
  sanitizeClientError,
  type WorkbenchServerHandle,
  type WorkbenchServerOptions
} from '../src/server/http-server'
import { createFakeUserServices, type FakeUserServices } from './support/fake-user-services'
import { PNG_BYTES, type FixtureVault, createFixtureVault } from './support/server-bank-fixture'
import {
  api,
  connectEventsRaw,
  connectEventsWithTicket,
  createGuest,
  openEvents,
  requestTicket,
  resultOf,
  rpc,
  waitFor
} from './support/server-test-client'

/** 测试用固定主密钥：与任何环境变量、数据目录无关 */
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

type Started = {
  handle: WorkbenchServerHandle
  dataDir: string
  /** 最近一次装配的替身（同一个访客只会装配一次） */
  spies: () => FakeUserServices
}

describe('Node 服务端', () => {
  let fixture: FixtureVault
  let bankDir: string
  let sharedDataDir: string
  let staticDir: string
  const handles: WorkbenchServerHandle[] = []
  let dataDirCounter = 0

  beforeAll(() => {
    fixture = createFixtureVault()
    bankDir = join(fixture.dir, 'bank')
    sharedDataDir = join(fixture.dir, 'data')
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
      publicHosts?: string[]
      maxBodyBytes?: number
      bankDir?: string
    } = {}
  ): Promise<Started> {
    let latest: FakeUserServices | undefined
    const dataDir = options.freshDataDir
      ? join(fixture.dir, `data-${++dataDirCounter}`)
      : sharedDataDir
    const serverOptions: WorkbenchServerOptions = {
      bankDir: options.bankDir ?? bankDir,
      dataDir,
      port: 0,
      cipher: testCipher,
      aiPolicy: { mode: 'byok', guestDailyLimit: 5, userDailyLimit: 30 },
      heartbeatMs: 40,
      maxBodyBytes: options.maxBodyBytes,
      staticDir: options.staticDir === null ? undefined : (options.staticDir ?? staticDir),
      allowedOrigins: options.allowedOrigins ?? [],
      publicHosts: options.publicHosts ?? [],
      log: () => {},
      // 每个用户首次访问时装配一套替身；测试里同一个访客只对应最近装配的那一套
      createServices: (database) => {
        latest = createFakeUserServices(database)
        return latest.factory(database, '')
      }
    }
    const handle = await createWorkbenchServer(serverOptions)
    handles.push(handle)
    return {
      handle,
      dataDir,
      spies: () => {
        if (!latest) throw new Error('还没有用户访问过服务端')
        return latest
      }
    }
  }

  async function health(origin: string): Promise<Record<string, any>> {
    const response = await fetch(`${origin}/api/health`)
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    return (await response.json()) as Record<string, any>
  }

  /** 关掉到目前为止启动的全部服务端实例；close 可重复调用 */
  async function closeAllServers(): Promise<void> {
    await Promise.all(handles.map((handle) => handle.close()))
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
  })

  it('未带令牌的接口请求一律 401，不会落到任何用户的学习库上', async () => {
    const { handle } = await startServer({ freshDataDir: true })
    for (const [path, init] of [
      ['/api/rpc', { method: 'POST', body: { method: 'dashboard.get' } }],
      ['/api/events/ticket', { method: 'POST', headers: { 'X-Tizhou-Client-Id': 'tab' } }],
      ['/api/auth/me', { method: 'GET' }],
      ['/api/auth/logout', { method: 'POST' }],
      ['/api/offline-packs', { method: 'GET' }]
    ] as const) {
      const response = await api(handle.origin, path, init)
      expect(response.status, path).toBe(401)
      expect(response.body.ok, path).toBe(false)
      expect(response.body.code, path).toBe('unauthorized')
    }
    // 伪造或乱填的令牌同样是 401
    const forged = await rpc(handle.origin, 'not-a-real-token', 'dashboard.get')
    expect(forged.status).toBe(401)
    expect(forged.body.code).toBe('unauthorized')
    // 没有任何用户学习库被创建
    expect(handle.openUserDatabases).toBe(0)
  })

  describe('POST /api/rpc', () => {
    it('bootstrap 返回当前用户的工作台数据、设置、只读题库信息与服务端运行时标记', async () => {
      const { handle } = await startServer({ freshDataDir: true })
      const guest = await createGuest(handle.origin)
      const bootstrap = resultOf<Record<string, any>>(
        await rpc(handle.origin, guest.token, 'bootstrap', undefined, {
          'X-Tizhou-Client-Id': 'tab-1'
        })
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
        },
        // byok 策略下访客还没保存自己的 Key：AI 暂不可用，也不限额
        ai: { mode: 'byok', keySource: 'none', dailyLimit: null, usedToday: 0 }
      })
      // 响应是统一信封
      const raw = await rpc(handle.origin, guest.token, 'vault.active')
      expect(raw.body).toEqual({ ok: true, result: raw.body.result })
    })

    it('白名单外的桌面专属方法一律 403，且不产生任何副作用', async () => {
      const { handle } = await startServer({ freshDataDir: true })
      const guest = await createGuest(handle.origin)
      for (const [method, params] of DESKTOP_ONLY_METHODS) {
        const response = await rpc(handle.origin, guest.token, method, params)
        expect(response.status, method).toBe(403)
        expect(response.body.ok, method).toBe(false)
        expect(String(response.body.error)).toContain('网页端不可用')
      }
      // vault.connect 没有被真正执行：活动题库仍是发布的那一个
      const vault = resultOf<Record<string, any>>(
        await rpc(handle.origin, guest.token, 'vault.active')
      )
      expect(vault.id).toBe(handle.catalog.bankId)
      expect(vault.questionCount).toBe(4)
    })

    it('未知方法与不存在的接口路径分别回 403 与 404', async () => {
      const { handle } = await startServer({ freshDataDir: true })
      const guest = await createGuest(handle.origin)
      expect((await rpc(handle.origin, guest.token, 'no.suchMethod')).status).toBe(403)
      const response = await fetch(`${handle.origin}/api/nope`, {
        headers: { Authorization: `Bearer ${guest.token}` }
      })
      expect(response.status).toBe(404)
      expect(response.headers.get('content-type')).toContain('application/json')
      expect(((await response.json()) as Record<string, unknown>).ok).toBe(false)
    })

    it('请求体不合法时回 400 / 415 / 413，不带信封以外的内容', async () => {
      const { handle } = await startServer({ freshDataDir: true, maxBodyBytes: 256 })
      const guest = await createGuest(handle.origin)
      const raw = async (body: string, contentType = 'application/json') => {
        const response = await fetch(`${handle.origin}/api/rpc`, {
          method: 'POST',
          headers: {
            'Content-Type': contentType,
            Authorization: `Bearer ${guest.token}`
          },
          body
        })
        return [response.status, (await response.json()) as Record<string, unknown>] as const
      }
      // 强制 JSON 内容类型：text/plain 的跨站「简单请求」不会触发预检，必须在这里挡掉
      expect(await raw('{broken')).toEqual([400, { ok: false, error: '请求体不是合法的 JSON' }])
      expect(await raw('[1,2]')).toEqual([400, { ok: false, error: '请求体必须是 JSON 对象' }])
      expect(await raw('{}')).toEqual([400, { ok: false, error: '缺少有效的 method 字段' }])
      expect(await raw('{"method":"dashboard.get","params":[]}')).toEqual([
        400,
        { ok: false, error: 'params 必须是对象' }
      ])
      expect((await raw('{}', 'text/plain'))[0]).toBe(415)
      expect(
        (
          await raw(JSON.stringify({ method: 'note.save', params: { content: 'x'.repeat(600) } }))
        )[0]
      ).toBe(413)
    })

    it('学习数据可写并进入工作台，只落在该用户自己的学习库里；业务处理器抛错时以 200 + ok:false 信封回给发起方', async () => {
      const { handle, dataDir } = await startServer({ freshDataDir: true })
      const guest = await createGuest(handle.origin)
      const questions = resultOf<Array<Record<string, any>>>(
        await rpc(handle.origin, guest.token, 'vault.search')
      )
      expect(questions).toHaveLength(4)
      const target = questions.find((question) => question.id.endsWith(':q-plain'))!
      const submitted = resultOf<Record<string, any>>(
        await rpc(handle.origin, guest.token, 'attempt.submit', {
          questionId: target.id,
          answer: ['故意答错'],
          durationSeconds: 9,
          mode: 'practice'
        })
      )
      expect(submitted.correct).toBe(false)
      const dashboard = resultOf<Record<string, any>>(
        await rpc(handle.origin, guest.token, 'dashboard.get')
      )
      expect(dashboard.todayAttempts).toBe(1)
      expect(dashboard.wrongQuestions).toBe(1)
      expect(dashboard.totalQuestions).toBe(4)

      // 学习库按用户一文件；题库表不在其中（题目来自全体用户共享的只读题库）。
      // 连接打开期间 WAL 模式还会有 -wal / -shm 边车文件，这里只看主文件
      expect(
        readdirSync(join(dataDir, 'users')).filter((name) => name.endsWith('.sqlite'))
      ).toEqual([`${guest.identity.userId}.sqlite`])
      const user = new DatabaseSync(join(dataDir, 'users', `${guest.identity.userId}.sqlite`), {
        readOnly: true
      })
      try {
        const tables = (
          user
            .prepare(
              "SELECT name FROM main.sqlite_master WHERE type='table' AND name IN ('questions','documents','vault_registry','attempts','wrong_questions')"
            )
            .all() as Array<{ name: string }>
        ).map((row) => row.name)
        expect(tables.sort()).toEqual(['attempts', 'wrong_questions'])
        expect(user.prepare('SELECT COUNT(*) AS count FROM attempts').get()).toEqual({ count: 1 })
      } finally {
        user.close()
      }

      // 业务处理器抛出的提示是预期内失败：HTTP 200 + ok:false 信封，浏览器控制台不会出现资源加载失败
      const failure = await rpc(handle.origin, guest.token, 'exam.createPaper', {
        paper: '不存在的试卷'
      })
      expect(failure.status).toBe(200)
      expect(failure.body).toEqual({
        ok: false,
        error: '该试卷在当前知识库中可用题目不足（联考去重后残余过少），无法整卷组卷'
      })
      // handler 抛错不会把服务端带崩：后续请求照常
      expect((await rpc(handle.origin, guest.token, 'settings.get')).status).toBe(200)
    })

    it('离线补传幂等：同一 clientMutationId 重复提交（含并发）只记一次作答', async () => {
      const { handle } = await startServer({ freshDataDir: true })
      const guest = await createGuest(handle.origin)
      const questions = resultOf<Array<Record<string, any>>>(
        await rpc(handle.origin, guest.token, 'vault.search')
      )
      const question = questions.find((item) => item.id.endsWith(':q-plain'))!
      const attempt = {
        questionId: question.id,
        answer: ['离线作答'],
        durationSeconds: 3,
        mode: 'practice' as const,
        clientMutationId: 'device-A:0001'
      }
      const first = resultOf<Record<string, any>>(
        await rpc(handle.origin, guest.token, 'attempt.submit', attempt)
      )
      const replays = await Promise.all(
        [1, 2, 3].map(() => rpc(handle.origin, guest.token, 'attempt.submit', attempt))
      )
      for (const replay of replays) expect(resultOf(replay)).toEqual(first)
      const report = resultOf<Record<string, any>>(
        await rpc(handle.origin, guest.token, 'reports.get', { range: 'all' })
      )
      expect(report.totalAttempts).toBe(1)
      expect(
        resultOf<Record<string, any>>(await rpc(handle.origin, guest.token, 'dashboard.get'))
          .wrongQuestions
      ).toBe(1)
    })
  })

  describe('GET /api/events（SSE）', () => {
    it('ai-stream 事件只送达发起请求的标签页，其他标签页收不到', async () => {
      const { handle, spies } = await startServer({ freshDataDir: true })
      const guest = await createGuest(handle.origin)
      const tabA = await openEvents(handle.origin, guest.token, 'tab-a')
      const tabB = await openEvents(handle.origin, guest.token, 'tab-b')
      await Promise.all([tabA.opened, tabB.opened])
      expect(tabA.frames[0]).toEqual({ comment: 'connected' })

      const streamed = resultOf<Record<string, unknown>>(
        await rpc(
          handle.origin,
          guest.token,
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
      expect(spies().askStream).toHaveBeenCalledTimes(1)
      await Promise.all([tabA.close(), tabB.close()])
    })

    it('agent-event 与带 requestId 的 constructed.evaluate 同样只回到发起方', async () => {
      const { handle, spies } = await startServer({ freshDataDir: true })
      const guest = await createGuest(handle.origin)
      const tabA = await openEvents(handle.origin, guest.token, 'tab-a')
      const tabB = await openEvents(handle.origin, guest.token, 'tab-b')
      await Promise.all([tabA.opened, tabB.opened])

      await rpc(
        handle.origin,
        guest.token,
        'agent.run',
        { requestId: 'req-agent', messages: [{ role: 'user', content: '帮我诊断' }] },
        { 'X-Tizhou-Client-Id': 'tab-b' }
      )
      await waitFor(() => tabB.frames.filter((frame) => frame.event === 'agent-event').length >= 2)
      await rpc(
        handle.origin,
        guest.token,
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
      expect(spies().agentRun).toHaveBeenCalledTimes(1)
      expect(spies().evaluateConstructed).toHaveBeenCalledTimes(1)
      await Promise.all([tabA.close(), tabB.close()])
    })

    it('settings-updated 通知同一用户的全部在线标签页；心跳保活；连接断开后清理连接表', async () => {
      const { handle } = await startServer({ freshDataDir: true })
      const guest = await createGuest(handle.origin)
      const tabA = await openEvents(handle.origin, guest.token, 'tab-a')
      const tabB = await openEvents(handle.origin, guest.token, 'tab-b')
      await Promise.all([tabA.opened, tabB.opened])
      expect((await health(handle.origin)).connections).toBe(2)

      resultOf(
        await rpc(
          handle.origin,
          guest.token,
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

    it('票据 30 秒内有效、只能用一次、绑定用户与标签页；长期令牌放进地址栏不被接受', async () => {
      const { handle } = await startServer({ freshDataDir: true })
      const alice = await createGuest(handle.origin)
      // 没有票据：401，不建立长连接
      expect((await connectEventsRaw(handle.origin, '?clientId=tab-a')).status).toBe(401)
      // 长期登录令牌不能充当票据：地址栏里出现什么都不认
      expect(
        (
          await connectEventsRaw(
            handle.origin,
            `?clientId=tab-a&ticket=${encodeURIComponent(alice.token)}`
          )
        ).status
      ).toBe(401)
      // 非法 clientId：400
      for (const query of ['?clientId=', '?clientId=bad%20id', '?clientId=' + 'x'.repeat(200)]) {
        expect((await connectEventsRaw(handle.origin, query)).status, query).toBe(400)
      }

      const ticket = await requestTicket(handle.origin, alice.token, 'tab-a')
      expect(ticket.status).toBe(200)
      const remainingMs = ticket.body.expiresAt - Date.now()
      expect(remainingMs).toBeGreaterThan(15_000)
      expect(remainingMs).toBeLessThanOrEqual(30_000)
      // 票据响应里不夹带登录令牌
      expect(Object.keys(ticket.body).sort()).toEqual(['expiresAt', 'ok', 'ticket'])

      const connected = await connectEventsWithTicket(handle.origin, 'tab-a', ticket.body.ticket)
      expect(connected.status).toBe(200)
      await connected.connection!.opened
      // 同一张票据再用一次：401
      expect(
        (await connectEventsWithTicket(handle.origin, 'tab-a', ticket.body.ticket)).status
      ).toBe(401)
      // 票据在别的标签页标识下兑不出连接，且兑换失败同样把它作废
      const other = await requestTicket(handle.origin, alice.token, 'tab-a')
      expect(
        (await connectEventsWithTicket(handle.origin, 'tab-b', other.body.ticket)).status
      ).toBe(401)
      expect(
        (await connectEventsWithTicket(handle.origin, 'tab-a', other.body.ticket)).status
      ).toBe(401)
      // 已建立的连接不受影响
      expect((await health(handle.origin)).connections).toBe(1)
      await connected.connection!.close()
    })

    it('缺少或非法的 X-Tizhou-Client-Id 时换不到票据', async () => {
      const { handle } = await startServer({ freshDataDir: true })
      const guest = await createGuest(handle.origin)
      const missing = await api(handle.origin, '/api/events/ticket', {
        method: 'POST',
        token: guest.token
      })
      expect(missing.status).toBe(400)
      for (const clientId of ['', 'bad id']) {
        expect((await requestTicket(handle.origin, guest.token, clientId)).status, clientId).toBe(
          400
        )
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
      expect(response.headers.get('cache-control')).toBe('public, max-age=31536000, immutable')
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

  describe('题库重新发布', () => {
    it('题库变化后重启：题目随新题库更新，用户学习数据保留，已下架题目的错题与收藏被清理', async () => {
      const first = await startServer()
      const guest = await createGuest(first.handle.origin)
      const questions = resultOf<Array<Record<string, any>>>(
        await rpc(first.handle.origin, guest.token, 'vault.search')
      )
      const plain = questions.find((question) => question.id.endsWith(':q-plain'))!
      const image = questions.find((question) => question.id.endsWith(':q-image'))!
      for (const question of [plain, image]) {
        resultOf(
          await rpc(first.handle.origin, guest.token, 'attempt.submit', {
            questionId: question.id,
            answer: ['答错'],
            durationSeconds: 5,
            mode: 'practice'
          })
        )
      }
      resultOf(
        await rpc(first.handle.origin, guest.token, 'favorite.set', {
          questionId: plain.id,
          favorite: true
        })
      )
      resultOf(
        await rpc(first.handle.origin, guest.token, 'favorite.set', {
          questionId: image.id,
          favorite: true
        })
      )
      // 服务端运行期间全程持有题库的只读句柄：重建题库前必须把所有实例都停掉（Windows 上被占用的文件无法替换）
      await closeAllServers()

      // 题库重新发布：移走 q-plain 一题
      fixture.remove('xingce/q-plain.md')
      const rebuilt = buildBank({ vaultPath: fixture.root, outDir: bankDir })
      expect(rebuilt.questions).toBe(3)
      const changed = await startServer()
      const remaining = resultOf<Array<Record<string, any>>>(
        await rpc(changed.handle.origin, guest.token, 'vault.search')
      )
      expect(remaining.map((question) => question.id).sort()).toEqual(
        questions
          .filter((question) => question.id !== plain.id)
          .map((question) => question.id)
          .sort()
      )
      expect(
        resultOf<Record<string, any>>(await rpc(changed.handle.origin, guest.token, 'vault.active'))
          .questionCount
      ).toBe(3)
      // 作答历史保留；已下架题目的错题与收藏被清理，仍在题库里的原样保留
      const dashboard = resultOf<Record<string, any>>(
        await rpc(changed.handle.origin, guest.token, 'dashboard.get')
      )
      expect(dashboard.todayAttempts).toBe(2)
      expect(dashboard.wrongQuestions).toBe(1)
      expect(
        resultOf<Array<Record<string, any>>>(
          await rpc(changed.handle.origin, guest.token, 'questions.library', { tab: 'favorite' })
        ).map((item) => item.question.id)
      ).toEqual([image.id])
      await changed.handle.close()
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

    it('sw.js 与 build-info.json 回 no-cache：PWA 更新探测不被一小时缓存拖住', async () => {
      writeFileSync(join(staticDir, 'sw.js'), '// service worker', 'utf8')
      writeFileSync(join(staticDir, 'build-info.json'), '{"sourceHash":"abc123"}', 'utf8')
      const { handle } = await startServer({ freshDataDir: true })
      const sw = await fetch(`${handle.origin}/sw.js`)
      expect(sw.status).toBe(200)
      expect(sw.headers.get('content-type')).toBe('text/javascript; charset=utf-8')
      expect(sw.headers.get('cache-control')).toBe('no-cache')
      const info = await fetch(`${handle.origin}/build-info.json`)
      expect(info.status).toBe(200)
      expect(info.headers.get('content-type')).toBe('application/json; charset=utf-8')
      expect(info.headers.get('cache-control')).toBe('no-cache')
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
      // 来源合法但没有令牌：401（不是 403），与「来源不被允许」区分开
      expect(sameOrigin.status).toBe(401)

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
      // 跨站的访客创建同样被来源校验挡住
      const crossSiteGuest = await fetch(`${handle.origin}/api/auth/guest`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
        body: '{}'
      })
      expect(crossSiteGuest.status).toBe(403)
    })

    it('Host 不是本机回环主机名或白名单主机时拒绝：挡住 DNS 重绑定；Vite 开发代理的主机名放行', async () => {
      const { handle } = await startServer({ freshDataDir: true })
      const guest = await createGuest(handle.origin)
      const json = { 'Content-Type': 'application/json', Authorization: `Bearer ${guest.token}` }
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

      const guest = await createGuest(handle.origin)
      const actual = await fetch(`${handle.origin}/api/rpc`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://app.example',
          Authorization: `Bearer ${guest.token}`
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

    it('Capacitor WebView 默认放行且配合 TIZHOU_PUBLIC_HOSTS 支持独立域名/局域网后端访问与 SSE CORS', async () => {
      const { handle } = await startServer({
        freshDataDir: true,
        publicHosts: ['api.tizhou.example.com', '192.168.1.10:8787']
      })
      const guest = await createGuest(handle.origin)
      const json = {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${guest.token}`
      }
      const body = JSON.stringify({ method: 'dashboard.get' })

      // iOS Capacitor (capacitor://localhost) 访问独立域名后端
      const iosRpc = await rawRequest(handle.origin, {
        method: 'POST',
        headers: { ...json, Host: 'api.tizhou.example.com', Origin: 'capacitor://localhost' },
        body
      })
      expect(iosRpc.status).toBe(200)
      expect(iosRpc.headers['access-control-allow-origin']).toBe('capacitor://localhost')

      // Android Capacitor (https://localhost) 访问局域网 IP 后端
      const androidRpc = await rawRequest(handle.origin, {
        method: 'POST',
        headers: { ...json, Host: '192.168.1.10:8787', Origin: 'https://localhost' },
        body
      })
      expect(androidRpc.status).toBe(200)
      expect(androidRpc.headers['access-control-allow-origin']).toBe('https://localhost')

      // 未列入 publicHosts 的 Host 即使带着合法 Capacitor Origin 仍被 403 拒绝
      const unknownHost = await rawRequest(handle.origin, {
        method: 'POST',
        headers: { ...json, Host: 'evil.example.com', Origin: 'capacitor://localhost' },
        body
      })
      expect(unknownHost.status).toBe(403)

      // SSE 跨源票据换取与建连响应带 CORS 头
      const ticketResp = await rawRequest(handle.origin, {
        path: '/api/events/ticket',
        method: 'POST',
        headers: {
          ...json,
          Host: 'api.tizhou.example.com',
          Origin: 'capacitor://localhost',
          'X-Tizhou-Client-Id': 'cap-client-1'
        }
      })
      expect(ticketResp.status).toBe(200)
      expect(ticketResp.headers['access-control-allow-origin']).toBe('capacitor://localhost')
      const ticket = (JSON.parse(ticketResp.body) as { ticket: string }).ticket
      expect(ticket).toBeTruthy()
    })
  })

  describe('启动时的题库产物校验', () => {
    it('题库与附件清单不匹配、清单被篡改、题库缺失或题库夹带用户表时拒绝启动', async () => {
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

      // 题库文件里被塞进了一张用户表（可能夹带学习者数据或密钥）：全体用户共用这份文件，绝不能带着它启动
      const taintedDir = join(fixture.dir, 'bank-tainted')
      copyDirectory(bankDir, taintedDir)
      const tainted = new DatabaseSync(join(taintedDir, 'catalog.sqlite'))
      tainted.exec(
        'CREATE TABLE ai_config (id INTEGER PRIMARY KEY, payload_json TEXT, encrypted_key TEXT)'
      )
      tainted.close()
      await expect(startServer({ freshDataDir: true, bankDir: taintedDir })).rejects.toThrow(
        '非题库表'
      )
    })
  })

  afterAll(async () => {
    for (const handle of handles) {
      await handle.close().catch(() => {})
    }
  })
})

describe('server:build-bank 与运行中的服务端', () => {
  it.skipIf(process.platform !== 'win32')(
    'Windows 上题库文件被服务端占用时，构建给出「先停止服务端」的明确提示（仅 Windows 会拒绝替换被占用的文件）',
    async () => {
      const fixture = createFixtureVault()
      const bankDir = join(fixture.dir, 'bank')
      const dataDir = join(fixture.dir, 'data')
      try {
        buildBank({ vaultPath: fixture.root, outDir: bankDir })
        const handle = await createWorkbenchServer({
          bankDir,
          dataDir,
          port: 0,
          cipher: testCipher,
          aiPolicy: { mode: 'byok', guestDailyLimit: 5, userDailyLimit: 30 },
          log: () => {}
        })
        try {
          expect(() => buildBank({ vaultPath: fixture.root, outDir: bankDir })).toThrow(
            '请先停止服务端'
          )
        } finally {
          await handle.close()
        }
        // 停掉服务端后可以正常重建
        expect(buildBank({ vaultPath: fixture.root, outDir: bankDir }).questions).toBe(4)
      } finally {
        fixture.cleanup()
      }
    }
  )
})

describe('EventHub 单用户 SSE 连接上限', () => {
  it('超过单用户连接上限时自动淘汰并关闭最早连接，不影响其他用户', () => {
    const hub = new EventHub(2)
    const closed: string[] = []
    const makeChannel = (id: string) => ({
      write: () => true,
      close: () => {
        closed.push(id)
      }
    })
    hub.register('user-a', 'tab-1', makeChannel('a1'))
    hub.register('user-a', 'tab-2', makeChannel('a2'))
    hub.register('user-b', 'tab-1', makeChannel('b1'))
    expect(hub.connectionCountOf('user-a')).toBe(2)
    expect(hub.connectionCountOf('user-b')).toBe(1)

    // 第 3 条连接挤掉最早的 a1
    hub.register('user-a', 'tab-3', makeChannel('a3'))
    expect(closed).toEqual(['a1'])
    expect(hub.connectionCountOf('user-a')).toBe(2)
    expect(hub.connectionCountOf('user-b')).toBe(1)
  })
})

describe('sanitizeClientError 内部异常脱敏', () => {
  it('拦截运行时异常与 SQLite/路径细节，保留面向用户的业务提示', () => {
    const logged: string[] = []
    const log = (line: string) => logged.push(line)

    expect(sanitizeClientError(new TypeError('Cannot read properties of undefined'), log)).toBe(
      '服务暂时异常，请稍后重试'
    )
    expect(
      sanitizeClientError(new Error('ERR_SQLITE_ERROR: UNIQUE constraint failed: users.id'), log)
    ).toBe('服务暂时异常，请稍后重试')
    expect(sanitizeClientError(new Error('database disk image is malformed'), log)).toBe(
      '服务暂时异常，请稍后重试'
    )
    expect(
      sanitizeClientError(new Error('failed to open C:/tizhou-demo/server-data/auth.sqlite'), log)
    ).toBe('服务暂时异常，请稍后重试')
    expect(sanitizeClientError(new Error('ENOENT: /usr/local/lib/missing'), log)).toBe(
      '服务暂时异常，请稍后重试'
    )
    expect(logged.length).toBe(5)

    expect(sanitizeClientError(new Error('当前筛选条件下没有可用题目'), log)).toBe(
      '当前筛选条件下没有可用题目'
    )
    expect(sanitizeClientError(new Error('确认文字不匹配'), log)).toBe('确认文字不匹配')
  })
})

describe('Markdown 数学公式检测与 remark-math + rehype-katex 渲染链路', () => {
  it('检测单行、多行块级公式与 math 代码块，并能通过 sanitize + katex 渲染出公式 HTML', async () => {
    const { mightContainMath, SANITIZE_SCHEMA } =
      await import('../src/renderer/src/components/MarkdownContent')
    expect(mightContainMath('行内公式 $x^2 + 1$')).toBe(true)
    expect(mightContainMath('$$\n\\frac{1}{2}\n$$')).toBe(true)
    expect(mightContainMath('```math\nE = mc^2\n```')).toBe(true)
    expect(mightContainMath('普通语文题目，价格 100 元')).toBe(false)

    const [
      { createElement },
      { renderToStaticMarkup },
      { default: ReactMarkdown },
      { default: remarkMath },
      { default: rehypeRaw },
      { default: rehypeSanitize },
      { default: rehypeKatex }
    ] = await Promise.all([
      import('react'),
      import('react-dom/server'),
      import('react-markdown'),
      import('remark-math'),
      import('rehype-raw'),
      import('rehype-sanitize'),
      import('rehype-katex')
    ])
    const html = renderToStaticMarkup(
      createElement(
        ReactMarkdown,
        {
          remarkPlugins: [remarkMath],
          rehypePlugins: [rehypeRaw, [rehypeSanitize, SANITIZE_SCHEMA], rehypeKatex]
        },
        '行内 $x^2$ 与块级：\n\n$$\n\\frac{1}{2}\n$$'
      )
    )
    expect(html).toContain('class="katex"')
    expect(html).toContain('class="katex-display"')
  })
})

describe('GET /api/android-release 移动端版本清单', () => {
  it('默认无清单返回 available: false；写入清单实时生效且拒绝非法下载地址；放行 Capacitor 来源', async () => {
    const fixture = createFixtureVault()
    const bankDir = join(fixture.dir, 'bank')
    const dataDir = join(fixture.dir, 'data')
    buildBank({ vaultPath: fixture.root, outDir: bankDir })
    const handle = await createWorkbenchServer({
      bankDir,
      dataDir,
      port: 0,
      cipher: testCipher,
      aiPolicy: { mode: 'byok', guestDailyLimit: 5, userDailyLimit: 30 },
      log: () => {}
    })
    try {
      // 1. 无文件时安全返回 available: false
      const emptyRes = await fetch(`${handle.origin}/api/android-release`, {
        headers: { Origin: 'https://localhost' }
      })
      expect(emptyRes.status).toBe(200)
      expect(emptyRes.headers.get('cache-control')).toBe('no-store')
      expect(emptyRes.headers.get('access-control-allow-origin')).toBe('https://localhost')
      expect(await emptyRes.json()).toEqual({ ok: true, available: false })

      // 1b. 兼容旧版安卓 APK 检查更新携带 Cache-Control 触发的 CORS 预检
      const preflightRes = await fetch(`${handle.origin}/api/android-release`, {
        method: 'OPTIONS',
        headers: {
          Origin: 'https://localhost',
          'Access-Control-Request-Method': 'GET',
          'Access-Control-Request-Headers': 'cache-control'
        }
      })
      expect(preflightRes.status).toBe(204)
      expect(preflightRes.headers.get('access-control-allow-origin')).toBe('https://localhost')
      const allowedHeaders = (
        preflightRes.headers.get('access-control-allow-headers') ?? ''
      ).toLowerCase()
      expect(allowedHeaders).toContain('cache-control')

      // 2. 写入合法 android-release.json 后实时热生效
      const manifestPath = join(dataDir, 'android-release.json')
      writeFileSync(
        manifestPath,
        JSON.stringify({
          version: '1.0.64-preview',
          minAndroid: 'Android 8.0+',
          fileName: 'tizhou-v1.0.64-android-preview.apk',
          downloadUrl: 'https://tizhou.nghqqa.cn/downloads/tizhou-v1.0.64-android-preview.apk',
          sizeHint: '5.0 MB',
          releaseNotes: '- 新增移动端应用内检查更新'
        }),
        'utf8'
      )
      const activeRes = await fetch(`${handle.origin}/api/android-release`)
      expect(activeRes.status).toBe(200)
      expect(await activeRes.json()).toMatchObject({
        ok: true,
        available: true,
        release: {
          version: '1.0.64-preview',
          fileName: 'tizhou-v1.0.64-android-preview.apk',
          sizeHint: '5.0 MB'
        }
      })

      // 3. 写入危险协议下载链接时被服务端校验拦截，安全退回 available: false
      writeFileSync(
        manifestPath,
        JSON.stringify({
          version: '1.0.65-preview',
          fileName: 'evil.apk',
          downloadUrl: 'javascript:alert(1)'
        }),
        'utf8'
      )
      const invalidRes = await fetch(`${handle.origin}/api/android-release`)
      expect(invalidRes.status).toBe(200)
      expect(await invalidRes.json()).toEqual({ ok: true, available: false })

      // 4. 非 GET/HEAD 请求拦截
      const postRes = await fetch(`${handle.origin}/api/android-release`, { method: 'POST' })
      expect(postRes.status).toBe(405)
    } finally {
      await handle.close()
      fixture.cleanup()
    }
  })
})
