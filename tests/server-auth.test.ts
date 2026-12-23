// 服务端多用户与账号体系集成测试：访客免登录、注册/登录并入访客数据、恢复码换机、注销、
// 多用户数据与 SSE 事件隔离、离线题包、学习库 LRU、限流、AI 配额、闲置访客清理。
// 走真实 HTTP 链路与真实学习库；AI / Agent 默认换成不发网络请求的替身，
// 需要验证「用户自带 Key 的加密与隔离」「hybrid 的配置视图」的用例用真实 AiService（不触发模型请求）。
// AI 策略与模型请求本身的单测见 server-ai-policy.test.ts
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { AuthIdentity } from '../src/shared/server-protocol'
import { AUTH_PATH, RPC_PATH } from '../src/shared/server-protocol'
import { AesGcmSecretCipher } from '../src/main/services/secret-cipher'
import { DatabaseService } from '../src/main/services/database'
import { readCatalogSummary } from '../src/main/services/bank/catalog'
import { type AiPolicyConfig } from '../src/server/ai-policy'
import { buildBank } from '../src/server/build-bank'
import {
  createWorkbenchServer,
  type AuthServerOptions,
  type WorkbenchServerHandle,
  type WorkbenchServerOptions
} from '../src/server/http-server'
import { mergeLearningData } from '../src/server/users/merge'
import { createFakeUserServices, type FakeUserServices } from './support/fake-user-services'
import {
  PARITY_PER_CATEGORY,
  PARITY_SHENLUN_COUNT,
  PARITY_XINGCE_COUNT,
  createParityVault,
  type ParityVault
} from './support/parity-vault'
import { PNG_BYTES, createFixtureVault, type FixtureVault } from './support/server-bank-fixture'
import {
  api,
  connectEventsWithTicket,
  createGuest,
  login,
  me,
  openEvents,
  register,
  requestTicket,
  resultOf,
  rpc,
  waitFor
} from './support/server-test-client'

const testCipher = new AesGcmSecretCipher(Buffer.alloc(32, 11))
const BYOK: AiPolicyConfig = { mode: 'byok', guestDailyLimit: 5, userDailyLimit: 30 }
const DAY_MS = 86_400_000
const PASSWORD = 'correct-horse-battery'

type FakeMap = Map<string, FakeUserServices>

interface Started {
  handle: WorkbenchServerHandle
  dataDir: string
  origin: string
  /** 各用户的替身服务（用真实 AiService 的用例里为空） */
  fakes: FakeMap
  logs: string[]
}

interface StartOptions {
  aiPolicy?: AiPolicyConfig
  auth?: AuthServerOptions
  bankDir?: string
  /** 用真实的 AiService（不注入替身） */
  realAi?: boolean
  log?: (line: string) => void
}

describe('服务端多用户与账号体系', () => {
  let vault: ParityVault
  let bankDir: string
  let bankFingerprint: string
  const handles: WorkbenchServerHandle[] = []
  let counter = 0

  beforeAll(() => {
    vault = createParityVault()
    bankDir = join(vault.dir, 'bank')
    buildBank({ vaultPath: vault.root, outDir: bankDir, bankId: 'auth-bank' })
    bankFingerprint = readCatalogSummary(join(bankDir, 'catalog.sqlite')).fingerprint
  })

  afterAll(async () => {
    for (const handle of handles) await handle.close().catch(() => {})
    vault.cleanup()
  })

  /** 在指定数据目录上起一个服务端；dataDir 缺省时每次新建一个 */
  async function launch(
    dataDir: string,
    options: StartOptions = {},
    fakes: FakeMap = new Map()
  ): Promise<WorkbenchServerHandle> {
    const handle = await createWorkbenchServer({
      bankDir: options.bankDir ?? bankDir,
      dataDir,
      port: 0,
      cipher: testCipher,
      aiPolicy: options.aiPolicy ?? BYOK,
      heartbeatMs: 40,
      allowedOrigins: [],
      auth: options.auth,
      log: options.log ?? (() => {}),
      ...(options.realAi
        ? {}
        : {
            createServices: (database, userId) => {
              const fake = createFakeUserServices(database)
              fakes.set(userId, fake)
              return fake.factory(database, userId)
            }
          })
    } satisfies WorkbenchServerOptions)
    handles.push(handle)
    return handle
  }

  async function start(options: StartOptions = {}): Promise<Started> {
    const dataDir = join(vault.dir, `data-${++counter}`)
    const fakes: FakeMap = new Map()
    const logs: string[] = []
    const handle = await launch(dataDir, { ...options, log: (line) => logs.push(line) }, fakes)
    return { handle, dataDir, origin: handle.origin, fakes, logs }
  }

  const usersDirOf = (started: Started): string => join(started.dataDir, 'users')
  const userFileOf = (started: Started, userId: string): string =>
    join(usersDirOf(started), `${userId}.sqlite`)

  function rowsOf(
    databasePath: string,
    sql: string,
    ...params: unknown[]
  ): Record<string, unknown>[] {
    const db = new DatabaseSync(databasePath, { readOnly: true })
    try {
      return db.prepare(sql).all(...(params as any[])) as Record<string, unknown>[]
    } finally {
      db.close()
    }
  }
  const authRows = (
    started: Started,
    sql: string,
    ...params: unknown[]
  ): Record<string, unknown>[] => rowsOf(join(started.dataDir, 'auth.sqlite'), sql, ...params)
  const userRows = (started: Started, userId: string, sql: string, ...params: unknown[]) =>
    rowsOf(userFileOf(started, userId), sql, ...params)

  type Question = Record<string, any>

  /** 行测客观题列表（每题答案是 A 到 D 之一）。申论题的答案是文字要点，不适合用于判对错的作答 */
  async function questionsOf(started: Started, token: string): Promise<Question[]> {
    const all = resultOf<Question[]>(
      await rpc(started.origin, token, 'vault.search', { limit: 5000 })
    )
    return all.filter((question) => question.subject === 'xingce')
  }

  /** 全部题目数（行测 + 申论） */
  async function questionCount(started: Started, token: string): Promise<number> {
    return resultOf<Question[]>(await rpc(started.origin, token, 'vault.search', { limit: 5000 }))
      .length
  }

  /** 提交一次作答。correct 为真时按题目答案作答，否则给一个不在选项里的答案 */
  async function answer(
    started: Started,
    token: string,
    question: Question,
    correct: boolean
  ): Promise<void> {
    resultOf(
      await rpc(started.origin, token, 'attempt.submit', {
        questionId: question.id,
        answer: correct ? [String(question.answer[0])] : ['不在答案里的选项'],
        durationSeconds: 4,
        mode: 'practice'
      })
    )
  }

  const dashboardOf = async (started: Started, token: string): Promise<Record<string, any>> =>
    resultOf<Record<string, any>>(await rpc(started.origin, token, 'dashboard.get'))

  /** 从注册 / 登录的成功响应里取出令牌；不是 200 时直接让用例失败并带上响应体 */
  const tokenOf = (response: Awaited<ReturnType<typeof api>>): string => {
    expect(response.status, JSON.stringify(response.body)).toBe(200)
    return response.body.token as string
  }

  // ---------------------------------------------------------------- 访客与账号流程

  it('访客免登录直接刷题：数据落在自己的学习库，服务重启后仍在', async () => {
    const started = await start()
    const guest = await createGuest(started.origin)
    expect(guest.identity.kind).toBe('guest')
    expect(await questionCount(started, guest.token)).toBe(
      PARITY_XINGCE_COUNT + PARITY_SHENLUN_COUNT
    )
    const questions = await questionsOf(started, guest.token)
    expect(questions).toHaveLength(PARITY_XINGCE_COUNT)
    await answer(started, guest.token, questions[0]!, false)
    await answer(started, guest.token, questions[1]!, true)
    expect(await dashboardOf(started, guest.token)).toMatchObject({
      todayAttempts: 2,
      wrongQuestions: 1
    })
    expect(existsSync(userFileOf(started, guest.identity.userId))).toBe(true)
    expect((await me(started.origin, guest.token)).body.identity).toEqual(guest.identity)
    await started.handle.close()

    // 同一数据目录重启：令牌仍有效，学习数据原样还在
    const restarted = await launch(started.dataDir)
    expect((await me(restarted.origin, guest.token)).status).toBe(200)
    expect(await dashboardOf({ ...started, origin: restarted.origin }, guest.token)).toMatchObject({
      todayAttempts: 2,
      wrongQuestions: 1
    })
    expect(existsSync(join(started.dataDir, 'auth.sqlite'))).toBe(true)
  })

  it('注册并入访客数据：无重复记录，访客令牌作废、学习库文件删除，注册用户的令牌继续可用', async () => {
    const started = await start()
    const guest = await createGuest(started.origin)
    const questions = await questionsOf(started, guest.token)
    await answer(started, guest.token, questions[0]!, false)
    await answer(started, guest.token, questions[1]!, true)
    await answer(started, guest.token, questions[2]!, false)
    resultOf(
      await rpc(started.origin, guest.token, 'favorite.set', {
        questionId: questions[3]!.id,
        favorite: true
      })
    )
    resultOf(
      await rpc(started.origin, guest.token, 'note.save', {
        questionId: questions[0]!.id,
        content: '访客期间的笔记'
      })
    )
    const guestUserId = guest.identity.userId

    const response = await register(started.origin, 'Alice@example.com', PASSWORD, guest.token)
    expect(response.status, JSON.stringify(response.body)).toBe(200)
    expect(response.body.merged).toBe(true)
    expect(response.body.identity).toMatchObject({ kind: 'user', email: 'alice@example.com' })
    const userToken = response.body.token as string
    const userId = (response.body.identity as AuthIdentity).userId

    // 访客期间的全部学习数据都在注册用户的库里，且只有一份
    const dashboard = await dashboardOf(started, userToken)
    expect(dashboard.todayAttempts).toBe(3)
    expect(dashboard.wrongQuestions).toBe(2)
    expect(userRows(started, userId, 'SELECT COUNT(*) AS count FROM attempts')).toEqual([
      { count: 3 }
    ])
    expect(userRows(started, userId, 'SELECT COUNT(*) AS count FROM favorites')).toEqual([
      { count: 1 }
    ])
    expect(userRows(started, userId, 'SELECT content FROM user_notes')).toEqual([
      { content: '访客期间的笔记' }
    ])
    // 并入登记：同一个来源之后不会再并入第二次
    expect(
      userRows(
        started,
        userId,
        'SELECT value FROM app_meta WHERE key = ?',
        `merged_source:${guestUserId}`
      )
    ).toHaveLength(1)

    // 访客令牌作废，访客学习库文件已删除，账号库里留有并入记录
    expect((await me(started.origin, guest.token)).status).toBe(401)
    expect(existsSync(userFileOf(started, guestUserId))).toBe(false)
    expect(
      authRows(started, 'SELECT merged_into FROM guests WHERE user_id = ?', guestUserId)
    ).toEqual([{ merged_into: userId }])
    expect(
      authRows(
        started,
        'SELECT COUNT(*) AS count FROM sessions WHERE user_id = ? AND revoked_at IS NULL',
        guestUserId
      )
    ).toEqual([{ count: 0 }])
    expect(readdirSync(usersDirOf(started)).filter((name) => name.endsWith('.sqlite'))).toEqual([
      `${userId}.sqlite`
    ])
  })

  it('登录已有账号：另一台设备上的访客数据并入账号，账号原有数据不丢、不重复', async () => {
    const started = await start()
    // 设备一：注册并刷题
    const deviceOneToken = tokenOf(await register(started.origin, 'bob@example.com', PASSWORD))
    const questions = await questionsOf(started, deviceOneToken)
    await answer(started, deviceOneToken, questions[0]!, true)
    await answer(started, deviceOneToken, questions[1]!, true)

    // 设备二：先是访客身份刷了别的题，然后登录同一个账号
    const deviceTwoGuest = await createGuest(started.origin)
    await answer(started, deviceTwoGuest.token, questions[2]!, false)
    await answer(started, deviceTwoGuest.token, questions[3]!, true)
    const loggedIn = await login(started.origin, 'bob@example.com', PASSWORD, deviceTwoGuest.token)
    const deviceTwoToken = tokenOf(loggedIn)
    expect(loggedIn.body.merged).toBe(true)
    expect(loggedIn.body.identity.userId).not.toBe(deviceTwoGuest.identity.userId)

    // 两台设备看到的是同一份、没有重复的学习数据
    for (const token of [deviceOneToken, deviceTwoToken]) {
      const dashboard = await dashboardOf(started, token)
      expect(dashboard.todayAttempts).toBe(4)
      expect(dashboard.wrongQuestions).toBe(1)
    }
    expect(existsSync(userFileOf(started, deviceTwoGuest.identity.userId))).toBe(false)
    expect((await me(started.origin, deviceTwoGuest.token)).status).toBe(401)
  })

  it('恢复码换机：访客生成恢复码后，新设备认领即可接管同一份学习数据；恢复码一次性、可轮换', async () => {
    const started = await start()
    const deviceA = await createGuest(started.origin)
    const questions = await questionsOf(started, deviceA.token)
    await answer(started, deviceA.token, questions[0]!, false)
    await answer(started, deviceA.token, questions[4]!, true)

    const created = await api(started.origin, AUTH_PATH.recoveryCreate, {
      method: 'POST',
      token: deviceA.token,
      body: {}
    })
    expect(created.status).toBe(200)
    const code = created.body.code as string
    expect(code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/)
    // 服务端只存哈希：账号库里找不到恢复码明文
    expect(JSON.stringify(authRows(started, 'SELECT * FROM recovery_codes'))).not.toContain(
      code.replaceAll('-', '')
    )
    expect((await me(started.origin, deviceA.token)).body.hasRecoveryCode).toBe(true)

    // 设备 B：自己先以访客身份刷了一点，再输入恢复码（大小写与分隔符随意）
    const deviceB = await createGuest(started.origin)
    await answer(started, deviceB.token, questions[8]!, true)
    const claim = (value: unknown, token?: string): Promise<Awaited<ReturnType<typeof api>>> =>
      api(started.origin, AUTH_PATH.recoveryClaim, { method: 'POST', token, body: { code: value } })
    const claimed = await claim(code.toLowerCase().replaceAll('-', ' '), deviceB.token)
    expect(claimed.status, JSON.stringify(claimed.body)).toBe(200)
    expect(claimed.body.merged).toBe(true)
    // 认领后就是恢复码所属的那个人（同一个身份），学习数据合在一起
    expect(claimed.body.identity.userId).toBe(deviceA.identity.userId)
    expect(await dashboardOf(started, claimed.body.token as string)).toMatchObject({
      todayAttempts: 3,
      wrongQuestions: 1
    })
    expect((await me(started.origin, deviceB.token)).status).toBe(401)
    expect(existsSync(userFileOf(started, deviceB.identity.userId))).toBe(false)

    // 恢复码只能用一次；失败的认领不影响当前会话
    const deviceC = await createGuest(started.origin)
    const reused = await claim(code, deviceC.token)
    expect(reused.status).toBe(400)
    expect(reused.body.code).toBe('recovery-code')
    expect((await me(started.origin, deviceC.token)).status).toBe(200)

    // 生成新码会让旧码作废（轮换），新码可以用
    const rotated = await api(started.origin, AUTH_PATH.recoveryCreate, {
      method: 'POST',
      token: claimed.body.token as string,
      body: {}
    })
    const newCode = rotated.body.code as string
    expect(newCode).not.toBe(code)
    expect((await claim(newCode, deviceC.token)).status).toBe(200)
    expect(
      authRows(started, 'SELECT COUNT(*) AS count FROM recovery_codes WHERE used_at IS NULL')
    ).toEqual([{ count: 0 }])
  })

  it('注册后原访客的恢复码指向正式账号的数据', async () => {
    const started = await start()
    const guest = await createGuest(started.origin)
    const questions = await questionsOf(started, guest.token)
    await answer(started, guest.token, questions[0]!, false)
    const code = (
      await api(started.origin, AUTH_PATH.recoveryCreate, {
        method: 'POST',
        token: guest.token,
        body: {}
      })
    ).body.code as string
    const registered = await register(started.origin, 'ivan@example.com', PASSWORD, guest.token)
    expect(registered.status).toBe(200)

    // 新设备凭恢复码进来：拿到的是正式账号的身份，看到并入后的数据
    const newDevice = await createGuest(started.origin)
    const claimed = await api(started.origin, AUTH_PATH.recoveryClaim, {
      method: 'POST',
      token: newDevice.token,
      body: { code }
    })
    expect(claimed.status).toBe(200)
    expect(claimed.body.identity.userId).toBe(registered.body.identity.userId)
    expect(claimed.body.identity.kind).toBe('user')
    expect((await dashboardOf(started, claimed.body.token as string)).wrongQuestions).toBe(1)
  })

  it('注销账号：密码错误被拒；成功后令牌失效、学习库文件与账号记录全部删除，邮箱可重新注册', async () => {
    const started = await start()
    const registered = await register(started.origin, 'carol@example.com', PASSWORD)
    const token = tokenOf(registered)
    const userId = (registered.body.identity as AuthIdentity).userId
    const questions = await questionsOf(started, token)
    await answer(started, token, questions[0]!, true)
    expect(
      (await api(started.origin, AUTH_PATH.recoveryCreate, { method: 'POST', token, body: {} }))
        .status
    ).toBe(200)

    const remove = (password?: unknown): Promise<Awaited<ReturnType<typeof api>>> =>
      api(started.origin, AUTH_PATH.account, {
        method: 'DELETE',
        token,
        body: password === undefined ? {} : { password }
      })
    expect((await remove()).status).toBe(400)
    expect((await remove('wrong-password')).body).toMatchObject({
      ok: false,
      error: '密码不正确，无法注销'
    })
    // 密码错了什么都不删
    expect(existsSync(userFileOf(started, userId))).toBe(true)
    expect((await me(started.origin, token)).status).toBe(200)

    expect((await remove(PASSWORD)).status).toBe(200)
    expect((await me(started.origin, token)).status).toBe(401)
    expect((await rpc(started.origin, token, 'dashboard.get')).status).toBe(401)
    expect(existsSync(userFileOf(started, userId))).toBe(false)
    for (const table of ['users', 'sessions', 'recovery_codes', 'ai_usage_daily'])
      expect(authRows(started, `SELECT COUNT(*) AS count FROM ${table}`), table).toEqual([
        { count: 0 }
      ])
    // 邮箱可以重新注册，是一个全新的空账号
    const again = await register(started.origin, 'carol@example.com', 'another-password-1')
    expect((await dashboardOf(started, tokenOf(again))).todayAttempts).toBe(0)
  })

  it('访客注销：凭令牌即可清空并移除这个匿名身份', async () => {
    const started = await start()
    const guest = await createGuest(started.origin)
    const questions = await questionsOf(started, guest.token)
    await answer(started, guest.token, questions[0]!, true)
    const removed = await api(started.origin, AUTH_PATH.account, {
      method: 'DELETE',
      token: guest.token,
      body: {}
    })
    expect(removed.status).toBe(200)
    expect((await me(started.origin, guest.token)).status).toBe(401)
    expect(existsSync(userFileOf(started, guest.identity.userId))).toBe(false)
    expect(authRows(started, 'SELECT COUNT(*) AS count FROM guests')).toEqual([{ count: 0 }])
  })

  it('身份失效时服务端主动断开它的实时连接：注销账号、访客并入账号；别人的连接不受影响', async () => {
    const started = await start()
    const deletedGuest = await createGuest(started.origin)
    const mergedGuest = await createGuest(started.origin)
    const bystander = await createGuest(started.origin)
    const deletedTab = await openEvents(started.origin, deletedGuest.token, 'tab')
    const mergedTab = await openEvents(started.origin, mergedGuest.token, 'tab')
    const bystanderTab = await openEvents(started.origin, bystander.token, 'tab')
    await Promise.all([deletedTab.opened, mergedTab.opened, bystanderTab.opened])

    // 注销：这个访客的连接被服务端断开
    expect(
      (
        await api(started.origin, AUTH_PATH.account, {
          method: 'DELETE',
          token: deletedGuest.token,
          body: {}
        })
      ).status
    ).toBe(200)
    await deletedTab.ended

    // 注册并入：访客身份作废，它的连接同样被断开
    expect(
      (await register(started.origin, 'iris@example.com', PASSWORD, mergedGuest.token)).status
    ).toBe(200)
    await mergedTab.ended

    // 旁观者的连接照常保持着，连接表里也只剩它
    await new Promise((resolve) => setTimeout(resolve, 150))
    const health = (await fetch(`${started.origin}/api/health`).then((response) =>
      response.json()
    )) as Record<string, unknown>
    expect(health.connections).toBe(1)
    await bystanderTab.close()
  })

  it('身份在读取请求体期间失效：请求按未登录处理，不会给已经不存在的身份重新建出学习库', async () => {
    const started = await start()
    const merged = await createGuest(started.origin)
    const deleted = await createGuest(started.origin)
    const question = (await questionsOf(started, merged.token))[0]!
    const payload = JSON.stringify({
      method: 'attempt.submit',
      params: {
        questionId: question.id,
        answer: [String(question.answer[0])],
        durationSeconds: 4,
        mode: 'practice'
      }
    })

    /** 请求头（带令牌）和前半截请求体先发出去，剩下的一半等放行后再发 */
    const slowSubmit = (token: string): { sendRest: () => void; response: Promise<Response> } => {
      let sendRest!: () => void
      const gate = new Promise<void>((resolve) => {
        sendRest = resolve
      })
      const encoder = new TextEncoder()
      const head = encoder.encode(payload.slice(0, payload.length - 5))
      const tail = encoder.encode(payload.slice(payload.length - 5))
      const body = new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(head)
          await gate
          controller.enqueue(tail)
          controller.close()
        }
      })
      return {
        sendRest,
        response: fetch(`${started.origin}${RPC_PATH}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body,
          duplex: 'half'
        } as RequestInit)
      }
    }
    /** 留出时间让请求头和半截请求体送达：此刻服务端已经认过令牌，正等着剩下的请求体 */
    const PARTIAL_BODY_ARRIVAL_MS = 300

    // 访客并入账号：旧访客的身份在它读完请求体之前就没有了
    const staleGuest = slowSubmit(merged.token)
    await new Promise((resolve) => setTimeout(resolve, PARTIAL_BODY_ARRIVAL_MS))
    const registered = await register(started.origin, 'jack@example.com', PASSWORD, merged.token)
    expect(registered.status).toBe(200)
    staleGuest.sendRest()
    const guestResponse = await staleGuest.response
    expect(guestResponse.status).toBe(401)
    expect(await guestResponse.json()).toMatchObject({ ok: false, code: 'unauthorized' })
    // 这条作答没有落进任何人的学习库，也没有为旧访客重新建出文件
    expect(existsSync(userFileOf(started, merged.identity.userId))).toBe(false)
    expect((await dashboardOf(started, tokenOf(registered))).todayAttempts).toBe(0)

    // 访客注销：同理
    const removed = slowSubmit(deleted.token)
    await new Promise((resolve) => setTimeout(resolve, PARTIAL_BODY_ARRIVAL_MS))
    expect(
      (
        await api(started.origin, AUTH_PATH.account, {
          method: 'DELETE',
          token: deleted.token,
          body: {}
        })
      ).status
    ).toBe(200)
    removed.sendRest()
    expect((await removed.response).status).toBe(401)
    expect(existsSync(userFileOf(started, deleted.identity.userId))).toBe(false)
    expect(started.handle.openUserDatabases).toBeLessThanOrEqual(1)
  })

  it('身份失效时仍有请求在处理中：请求照常完成，它结束后学习库文件才被删除', async () => {
    const started = await start()
    const guest = await createGuest(started.origin)
    const questions = await questionsOf(started, guest.token)
    await answer(started, guest.token, questions[0]!, true)
    const userId = guest.identity.userId
    const userFile = userFileOf(started, userId)
    // 让这个访客的一次流式请求停在半路：它整个期间都占着自己的学习库
    let finishStream!: () => void
    const gate = new Promise<void>((resolve) => {
      finishStream = resolve
    })
    started.fakes.get(userId)!.askStream.mockImplementation(async (_params, callbacks) => {
      await gate
      callbacks.onChunk('完成')
      return { content: '完成', provider: 'fake', model: 'fake-model' }
    })
    const streaming = rpc(
      started.origin,
      guest.token,
      'ai.askStream',
      { messages: [{ role: 'user', content: '你好' }], purpose: 'chat', requestId: 'req-1' },
      { 'X-Tizhou-Client-Id': 'tab' }
    )
    await waitFor(() => started.fakes.get(userId)!.askStream.mock.calls.length === 1)

    expect(
      (
        await api(started.origin, AUTH_PATH.account, {
          method: 'DELETE',
          token: guest.token,
          body: {}
        })
      ).status
    ).toBe(200)
    // 身份已经没了；请求还在处理，文件此刻必须还在（Windows 上句柄没关也删不掉）
    expect((await me(started.origin, guest.token)).status).toBe(401)
    expect(existsSync(userFile)).toBe(true)

    finishStream()
    expect((await streaming).status).toBe(200)
    // 请求一结束，这个身份的学习库连同连接一起清掉
    await waitFor(() => !existsSync(userFile))
    await waitFor(() => started.handle.openUserDatabases === 0)
  })

  it('登出后令牌失效，且只影响这一个会话', async () => {
    const started = await start()
    const token = tokenOf(await register(started.origin, 'dave@example.com', PASSWORD))
    const secondToken = tokenOf(await login(started.origin, 'dave@example.com', PASSWORD))
    expect(
      (await api(started.origin, AUTH_PATH.logout, { method: 'POST', token, body: {} })).status
    ).toBe(200)
    expect((await me(started.origin, token)).status).toBe(401)
    expect((await me(started.origin, secondToken)).status).toBe(200)
  })

  it('参数校验与失败口径：格式不合法回 400；邮箱重复回 409；密码错误不透露账号是否存在', async () => {
    const started = await start()
    for (const [email, password, hint] of [
      ['not-an-email', PASSWORD, '邮箱'],
      ['a@b.com', 'short', '密码长度'],
      ['', PASSWORD, '邮箱']
    ] as const) {
      const response = await register(started.origin, email, password)
      expect(response.status, hint).toBe(400)
      expect(String(response.body.error), hint).toContain(hint)
    }
    expect((await register(started.origin, 'erin@example.com', PASSWORD)).status).toBe(200)
    const duplicate = await register(started.origin, 'ERIN@example.com', 'another-password-1')
    expect(duplicate.status).toBe(409)
    expect(duplicate.body.code).toBe('email-taken')

    // 账号存在但密码错，与账号不存在：响应完全一样
    const wrongPassword = await login(started.origin, 'erin@example.com', 'wrong-password-xx')
    const unknownAccount = await login(started.origin, 'nobody@example.com', 'wrong-password-xx')
    expect(wrongPassword.status).toBe(401)
    expect(wrongPassword.body).toEqual(unknownAccount.body)
    expect(wrongPassword.body.code).toBe('invalid-credentials')

    expect(
      (
        await api(started.origin, AUTH_PATH.recoveryClaim, {
          method: 'POST',
          body: { code: '不合法的恢复码' }
        })
      ).status
    ).toBe(400)
    // 账号接口同样只接受 JSON：跨站的「简单请求」进不来
    const textPlain = await fetch(`${started.origin}/api/auth/guest`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: '{}'
    })
    expect(textPlain.status).toBe(415)
  })

  // ---------------------------------------------------------------- 隔离

  it('多用户隔离：作答、错题、笔记、收藏、设置互不可见；AI 配置与 Key 各存各的库且明文永不下发', async () => {
    const started = await start({ realAi: true })
    const alice = await createGuest(started.origin)
    const bob = await createGuest(started.origin)
    const questions = await questionsOf(started, alice.token)
    const shared = questions[0]!

    await answer(started, alice.token, shared, false)
    await answer(started, alice.token, questions[1]!, false)
    resultOf(
      await rpc(started.origin, alice.token, 'note.save', {
        questionId: shared.id,
        content: 'Alice 的笔记'
      })
    )
    resultOf(
      await rpc(started.origin, alice.token, 'favorite.set', {
        questionId: questions[2]!.id,
        favorite: true
      })
    )
    resultOf(await rpc(started.origin, alice.token, 'settings.save', { dailyTarget: 99 }))
    const aliceConfig = await rpc(started.origin, alice.token, 'ai.config.save', {
      provider: 'openai-compatible',
      protocol: 'openai-chat',
      baseUrl: 'https://api.example.com/v1',
      model: 'gpt-test',
      apiKey: 'sk-alice-secret-key-0001',
      temperature: 0.3,
      maxTokens: 1024
    })
    expect(resultOf<Record<string, any>>(aliceConfig).hasApiKey).toBe(true)

    // Bob 看不到 Alice 的任何数据
    expect(await dashboardOf(started, bob.token)).toMatchObject({
      todayAttempts: 0,
      wrongQuestions: 0
    })
    expect(
      resultOf(await rpc(started.origin, bob.token, 'note.get', { questionId: shared.id }))
    ).toBe('')
    expect(
      resultOf(
        await rpc(started.origin, bob.token, 'favorite.get', { questionId: questions[2]!.id })
      )
    ).toBe(false)
    expect(
      resultOf<Record<string, any>>(await rpc(started.origin, bob.token, 'settings.get'))
        .dailyTarget
    ).not.toBe(99)
    const bobConfig = resultOf<Record<string, any>>(
      await rpc(started.origin, bob.token, 'ai.config.get')
    )
    expect(bobConfig.hasApiKey).toBe(false)
    expect(bobConfig.model).not.toBe('gpt-test')

    // Bob 在同一道题上写自己的笔记与收藏，不会动到 Alice 的
    resultOf(
      await rpc(started.origin, bob.token, 'note.save', {
        questionId: shared.id,
        content: 'Bob 的笔记'
      })
    )
    resultOf(
      await rpc(started.origin, bob.token, 'favorite.set', {
        questionId: shared.id,
        favorite: true
      })
    )
    expect(
      resultOf(await rpc(started.origin, alice.token, 'note.get', { questionId: shared.id }))
    ).toBe('Alice 的笔记')
    expect(
      resultOf(await rpc(started.origin, alice.token, 'favorite.get', { questionId: shared.id }))
    ).toBe(false)
    expect(
      resultOf(await rpc(started.origin, bob.token, 'note.get', { questionId: shared.id }))
    ).toBe('Bob 的笔记')
    expect(await dashboardOf(started, alice.token)).toMatchObject({
      todayAttempts: 2,
      wrongQuestions: 2
    })

    // Key 只在 Alice 自己的库里以密文形式存在；任何响应里都不出现明文
    const stored = userRows(
      started,
      alice.identity.userId,
      'SELECT encrypted_key, payload_json FROM ai_config'
    )
    expect(stored).toHaveLength(1)
    expect(String(stored[0]!.encrypted_key)).toMatch(/^aesgcm:v1:/)
    expect(JSON.stringify(stored)).not.toContain('sk-alice-secret-key-0001')
    expect(
      userRows(started, bob.identity.userId, 'SELECT COUNT(*) AS count FROM ai_config')
    ).toEqual([{ count: 0 }])
    for (const token of [alice.token, bob.token]) {
      const exposed =
        JSON.stringify(resultOf(await rpc(started.origin, token, 'bootstrap'))) +
        JSON.stringify(resultOf(await rpc(started.origin, token, 'ai.config.get'))) +
        JSON.stringify((await me(started.origin, token)).body)
      expect(exposed).not.toContain('sk-alice-secret-key-0001')
    }
    // byok 视图：Alice 用自己的 Key，不限额；Bob 没保存 Key，AI 暂不可用
    const policyOf = async (token: string): Promise<unknown> =>
      resultOf<Record<string, any>>(await rpc(started.origin, token, 'bootstrap')).runtime.ai
    expect(await policyOf(alice.token)).toEqual({
      mode: 'byok',
      keySource: 'user',
      dailyLimit: null,
      usedToday: 0
    })
    expect(await policyOf(bob.token)).toEqual({
      mode: 'byok',
      keySource: 'none',
      dailyLimit: null,
      usedToday: 0
    })
  })

  it('服务器上不能把模型服务指向本机或内网：这类个人配置被拒绝且不落库', async () => {
    const started = await start({ realAi: true })
    const guest = await createGuest(started.origin)
    const save = (params: Record<string, unknown>): ReturnType<typeof rpc> =>
      rpc(started.origin, guest.token, 'ai.config.save', {
        temperature: 0.3,
        maxTokens: 1024,
        ...params
      })
    // 本机模型服务只允许回环地址：放到服务器上等于让任何用户指挥服务器访问它自己的任意端口
    for (const provider of ['ollama', 'lmstudio']) {
      const response = await save({
        provider,
        protocol: 'ollama-openai',
        baseUrl: 'http://127.0.0.1:11434',
        model: 'llama3'
      })
      expect(response.body.ok, provider).toBe(false)
      expect(String(response.body.error), provider).toContain('本机模型服务')
    }
    const internal = await save({
      provider: 'openai-compatible',
      protocol: 'openai-chat',
      baseUrl: 'https://10.0.0.5/v1',
      model: 'gpt-test'
    })
    expect(internal.body.ok).toBe(false)
    expect(String(internal.body.error)).toContain('私有网络')
    const plainHttp = await save({
      provider: 'openai-compatible',
      protocol: 'openai-chat',
      baseUrl: 'http://api.example.com/v1',
      model: 'gpt-test'
    })
    expect(String(plainHttp.body.error)).toContain('HTTPS')
    expect(
      userRows(started, guest.identity.userId, 'SELECT COUNT(*) AS count FROM ai_config')
    ).toEqual([{ count: 0 }])
  })

  it('SSE 跨用户隔离：即使两边用同一个 clientId，流式内容、设置通知、取消与票据互不串扰', async () => {
    const started = await start()
    const alice = await createGuest(started.origin)
    const bob = await createGuest(started.origin)
    // Bob 故意用和 Alice 一样的 clientId，想冒充她的标签页
    const aliceTab = await openEvents(started.origin, alice.token, 'same-tab')
    const bobTab = await openEvents(started.origin, bob.token, 'same-tab')
    await Promise.all([aliceTab.opened, bobTab.opened])

    resultOf(
      await rpc(
        started.origin,
        alice.token,
        'ai.askStream',
        { messages: [{ role: 'user', content: '你好' }], purpose: 'chat', requestId: 'req-a' },
        { 'X-Tizhou-Client-Id': 'same-tab' }
      )
    )
    await waitFor(() => aliceTab.frames.filter((frame) => frame.event === 'ai-stream').length >= 3)
    resultOf(
      await rpc(
        started.origin,
        alice.token,
        'settings.save',
        { dailyTarget: 77 },
        { 'X-Tizhou-Client-Id': 'same-tab' }
      )
    )
    await waitFor(() => aliceTab.frames.some((frame) => frame.event === 'settings-updated'))
    // 给 Bob 的连接留出「如果被错误广播就会到达」的时间
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(bobTab.frames.filter((frame) => frame.event)).toEqual([])
    await Promise.all([aliceTab.close(), bobTab.close()])

    // 取消流式请求只作用在本人身上：这次取消是 Bob 的第一个请求，替身服务此刻才为他装配
    resultOf(await rpc(started.origin, bob.token, 'ai.stream.cancel', { requestId: 'req-a' }))
    const aliceFake = started.fakes.get(alice.identity.userId)!
    const bobFake = started.fakes.get(bob.identity.userId)!
    expect(bobFake.cancelStream).toHaveBeenCalledWith('req-a')
    expect(aliceFake.cancelStream).not.toHaveBeenCalled()

    // 票据绑定「用户 + 标签页」：Bob 的票据换到别的标签页标识下兑不出连接，且兑换失败即作废
    const bobTicket = await requestTicket(started.origin, bob.token, 'same-tab')
    expect(
      (await connectEventsWithTicket(started.origin, 'another-tab', bobTicket.body.ticket)).status
    ).toBe(401)
    expect(
      (await connectEventsWithTicket(started.origin, 'same-tab', bobTicket.body.ticket)).status
    ).toBe(401)
  })

  it('学习库 LRU：超过上限时关闭最久未用的连接，数据不丢', async () => {
    const started = await start({ auth: { maxOpenUsers: 2 } })
    const first = await createGuest(started.origin)
    const second = await createGuest(started.origin)
    const third = await createGuest(started.origin)
    const questions = await questionsOf(started, first.token)
    await answer(started, first.token, questions[0]!, true)
    await dashboardOf(started, second.token)
    expect(started.handle.openUserDatabases).toBe(2)

    // 第三个用户进来：最久未用的第一个被换出，打开的学习库数量保持在上限
    await dashboardOf(started, third.token)
    expect(started.handle.openUserDatabases).toBe(2)
    // 被换出的用户再访问时重新打开，数据还在
    expect((await dashboardOf(started, first.token)).todayAttempts).toBe(1)
    expect(started.handle.openUserDatabases).toBe(2)
    for (const guest of [first, second, third])
      expect(existsSync(userFileOf(started, guest.identity.userId))).toBe(true)
    // 关闭服务端后全部释放
    await started.handle.close()
    expect(started.handle.openUserDatabases).toBe(0)
  })

  it('限流：访客创建与登录尝试都按客户端地址计数，超限回 429 且不产生副作用', async () => {
    const started = await start({ auth: { guestPerMinute: 3, attemptsPerMinute: 4 } })
    for (let index = 0; index < 3; index += 1) await createGuest(started.origin)
    const fourth = await api(started.origin, AUTH_PATH.guest, { method: 'POST', body: {} })
    expect(fourth.status).toBe(429)
    expect(fourth.body.code).toBe('rate-limited')
    expect(authRows(started, 'SELECT COUNT(*) AS count FROM guests')).toEqual([{ count: 3 }])

    // 注册一次成功后，连续失败的登录尝试也会被限流挡住
    const token = tokenOf(await register(started.origin, 'frank@example.com', PASSWORD))
    for (let index = 0; index < 3; index += 1)
      expect((await login(started.origin, 'frank@example.com', 'wrong-password-xx')).status).toBe(
        401
      )
    const blocked = await login(started.origin, 'frank@example.com', PASSWORD)
    expect(blocked.status).toBe(429)
    // 限流不影响已经登录的会话
    expect((await me(started.origin, token)).status).toBe(200)
  })

  // ---------------------------------------------------------------- AI 配额

  it('managed 模式：平台统一提供模型，访客与注册用户各有每日额度，用完回 429；额度按成功调用计', async () => {
    const platform = {
      provider: 'openai-compatible' as const,
      protocol: 'openai-chat' as const,
      baseUrl: 'https://platform.example.com/v1',
      model: 'platform-model',
      apiKey: 'platform-secret-key-7788',
      temperature: 0.3,
      maxTokens: 1024
    }
    const started = await start({
      aiPolicy: { mode: 'managed', platform, guestDailyLimit: 2, userDailyLimit: 3 }
    })
    const guest = await createGuest(started.origin)
    const ask = (token: string): ReturnType<typeof rpc> =>
      rpc(started.origin, token, 'ai.ask', {
        messages: [{ role: 'user', content: '你好' }],
        purpose: 'chat'
      })
    const policyOf = async (token: string): Promise<Record<string, any>> =>
      resultOf<Record<string, any>>(await rpc(started.origin, token, 'bootstrap')).runtime.ai

    expect(await policyOf(guest.token)).toEqual({
      mode: 'managed',
      keySource: 'platform',
      dailyLimit: 2,
      usedToday: 0
    })
    expect(resultOf(await ask(guest.token))).toMatchObject({ content: 'OK' })
    expect((await policyOf(guest.token)).usedToday).toBe(1)
    expect(resultOf(await ask(guest.token))).toMatchObject({ content: 'OK' })
    const exhausted = await ask(guest.token)
    expect(exhausted.status).toBe(429)
    expect(exhausted.body.code).toBe('quota-exceeded')
    expect(String(exhausted.body.error)).toContain('每天 2 次')
    // 不花模型额度的接口不受影响，且 managed 模式直接返回平台模型名而不持平台 Key 探测上游
    const discoverRes = await rpc(started.origin, guest.token, 'ai.models.discover')
    expect(discoverRes.status).toBe(200)
    expect(discoverRes.body.result).toEqual(['platform-model'])

    // 注册用户有独立的额度，不沿用访客的用量
    const userToken = tokenOf(await register(started.origin, 'grace@example.com', PASSWORD))
    expect(await policyOf(userToken)).toEqual({
      mode: 'managed',
      keySource: 'platform',
      dailyLimit: 3,
      usedToday: 0
    })
    for (let index = 0; index < 3; index += 1)
      expect(resultOf(await ask(userToken))).toMatchObject({ content: 'OK' })
    expect((await ask(userToken)).status).toBe(429)
    // 另一个访客的额度不受影响
    const otherGuest = await createGuest(started.origin)
    expect(resultOf(await ask(otherGuest.token))).toMatchObject({ content: 'OK' })
    // 平台 Key 不会随任何响应下发，个人库里也没有落下模型配置
    expect(
      userRows(
        started,
        (await me(started.origin, userToken)).body.identity.userId,
        'SELECT COUNT(*) AS count FROM ai_config'
      )
    ).toEqual([{ count: 0 }])
    expect(JSON.stringify((await me(started.origin, userToken)).body)).not.toContain(
      'platform-secret-key-7788'
    )
  })

  it('hybrid 模式：优先用户自带 Key（不占额度），没有则回落平台并按日限额', async () => {
    const platform = {
      provider: 'openai-compatible' as const,
      protocol: 'openai-chat' as const,
      baseUrl: 'https://platform.example.com/v1',
      model: 'platform-model',
      apiKey: 'platform-secret-key-7788',
      temperature: 0.3,
      maxTokens: 1024
    }
    const started = await start({
      realAi: true,
      aiPolicy: { mode: 'hybrid', platform, guestDailyLimit: 1, userDailyLimit: 30 }
    })
    const withKey = await createGuest(started.origin)
    const withoutKey = await createGuest(started.origin)
    const policyOf = async (token: string): Promise<Record<string, any>> =>
      resultOf<Record<string, any>>(await rpc(started.origin, token, 'bootstrap')).runtime.ai
    const configOf = async (token: string): Promise<Record<string, any>> =>
      resultOf<Record<string, any>>(await rpc(started.origin, token, 'ai.config.get'))

    expect(await policyOf(withoutKey.token)).toEqual({
      mode: 'hybrid',
      keySource: 'platform',
      dailyLimit: 1,
      usedToday: 0
    })
    expect(await configOf(withoutKey.token)).toMatchObject({
      model: 'platform-model',
      keySource: 'platform',
      hasApiKey: true
    })

    // hybrid 下允许自带 Key：保存后用自己的模型配置，不再占平台额度
    resultOf(
      await rpc(started.origin, withKey.token, 'ai.config.save', {
        provider: 'openai-compatible',
        protocol: 'openai-chat',
        baseUrl: 'https://api.example.com/v1',
        model: 'my-model',
        apiKey: 'sk-my-own-key',
        temperature: 0.3,
        maxTokens: 1024
      })
    )
    expect(await policyOf(withKey.token)).toEqual({
      mode: 'hybrid',
      keySource: 'user',
      dailyLimit: null,
      usedToday: 0
    })
    expect(await configOf(withKey.token)).toMatchObject({ model: 'my-model', hasApiKey: true })
    // 清掉自己的 Key 后回落平台
    resultOf(await rpc(started.origin, withKey.token, 'ai.config.clearCredential'))
    expect((await policyOf(withKey.token)).keySource).toBe('platform')
  })

  it('managed / hybrid 模式没有配置平台模型时拒绝启动', async () => {
    await expect(
      start({ aiPolicy: { mode: 'managed', guestDailyLimit: 1, userDailyLimit: 1 } })
    ).rejects.toThrow('没有配置平台模型')
    await expect(
      start({ aiPolicy: { mode: 'hybrid', guestDailyLimit: 1, userDailyLimit: 1 } })
    ).rejects.toThrow('没有配置平台模型')
  })

  // ---------------------------------------------------------------- 离线题包

  it('离线题包：需登录；按科目与模块抽题、不超过数量；没做过的题优先', async () => {
    const started = await start()
    expect((await fetch(`${started.origin}/api/offline-packs`)).status).toBe(401)
    const guest = await createGuest(started.origin)
    const pack = async (query: string): Promise<Record<string, any>> =>
      (await api(started.origin, `/api/offline-packs${query}`, { token: guest.token })).body.pack

    const subject = await pack('?subject=xingce&count=10')
    expect(subject).toMatchObject({ subject: 'xingce', bankFingerprint })
    expect(subject.questions).toHaveLength(10)
    expect(new Set(subject.questions.map((question: Question) => question.id)).size).toBe(10)

    const category = await pack(
      `?subject=xingce&category=${encodeURIComponent('资料分析')}&count=100`
    )
    expect(category.category).toBe('资料分析')
    expect(category.questions).toHaveLength(PARITY_PER_CATEGORY)
    expect(category.questions.every((question: Question) => question.category === '资料分析')).toBe(
      true
    )
    expect((await pack('?subject=shenlun&count=100')).questions).toHaveLength(PARITY_SHENLUN_COUNT)
    // 数量上限 200；题目不够时有多少给多少；非法科目 400
    expect((await pack('?count=99999')).questions).toHaveLength(Math.min(200, PARITY_XINGCE_COUNT))
    expect(
      (await api(started.origin, '/api/offline-packs?subject=history', { token: guest.token }))
        .status
    ).toBe(400)

    // 做过的题排到最后：行测 32 题里做过 26 道后，6 题的题包应正好是剩下没做过的 6 道
    const xingce = await questionsOf(started, guest.token)
    for (const question of xingce.slice(0, 26)) await answer(started, guest.token, question, true)
    const fresh = (await pack('?subject=xingce&count=6')).questions as Question[]
    const attempted = new Set(xingce.slice(0, 26).map((question) => question.id))
    expect(fresh).toHaveLength(6)
    expect(fresh.filter((question) => attempted.has(question.id))).toHaveLength(0)
  })

  it('离线题包附上题目引用的图片清单：只含题库内已收录的附件，地址可直接取到图', async () => {
    // 夹具题库里 q-image 一题引用了题库内的图片、一张缺失的图、站外图与越界引用
    const images: FixtureVault = createFixtureVault()
    let started: Started | undefined
    try {
      const imageBankDir = join(images.dir, 'bank')
      buildBank({ vaultPath: images.root, outDir: imageBankDir })
      started = await start({ bankDir: imageBankDir })
      const guest = await createGuest(started.origin)
      const pack = (
        await api(started.origin, '/api/offline-packs?subject=xingce&count=50', {
          token: guest.token
        })
      ).body.pack as { questions: Question[]; assets: Array<Record<string, string>> }

      // 题目引用的每张图都能在清单里按「来源文件 + 图片地址」找到
      const listed = new Set(
        pack.assets.map((asset) => `${asset.sourceFilePath}::${asset.assetPath}`)
      )
      expect(listed).toContain('xingce/q-image.md::../attachments/fig1.png')
      expect(listed).toContain('xingce/q-image.md::../attachments/opt-a.png')
      expect(listed).toContain('xingce/group/set.md::../../attachments/fig2.jpg')
      // 缺失的图、站外图与越界引用都不进清单
      expect(pack.assets.map((asset) => asset.assetPath)).not.toContain(
        '../attachments/missing.png'
      )
      expect(JSON.stringify(pack.assets)).not.toContain('example.com')
      expect(JSON.stringify(pack.assets)).not.toContain('secret.png')

      // 清单地址不需要登录即可取到图
      const figure = pack.assets.find((asset) => asset.assetPath === '../attachments/fig1.png')!
      const response = await fetch(`${started.origin}${figure.url}`)
      expect(response.status).toBe(200)
      expect(response.headers.get('content-type')).toBe('image/png')
      expect(Buffer.from(await response.arrayBuffer())).toEqual(PNG_BYTES)
    } finally {
      // Windows 上服务端持有题库文件句柄时目录删不掉：先停服务端再清理夹具
      await started?.handle.close()
      images.cleanup()
    }
  })

  // ---------------------------------------------------------------- 清理与幂等

  it('闲置访客清理：超过保留期不再访问的访客连账号带学习库一起清掉；注册用户不受影响', async () => {
    let clock = new Date('2026-06-01T08:00:00.000Z')
    // 注册用户的会话有效期放宽到一年：时钟快进 40 天后会话不应过期，验证的是「访客清理不波及注册用户」
    const auth: AuthServerOptions = {
      guestRetentionDays: 30,
      sessionTtlDays: 365,
      now: () => clock
    }
    const started = await start({ auth })
    const idle = await createGuest(started.origin)
    const questions = await questionsOf(started, idle.token)
    await answer(started, idle.token, questions[0]!, true)
    const registered = await register(started.origin, 'henry@example.com', PASSWORD)
    await started.handle.close()

    // 40 天后重启：闲置访客被清理，注册用户原样保留
    clock = new Date(clock.getTime() + 40 * DAY_MS)
    const restarted = await launch(started.dataDir, { auth })
    expect(existsSync(userFileOf(started, idle.identity.userId))).toBe(false)
    expect((await me(restarted.origin, idle.token)).status).toBe(401)
    expect(authRows(started, 'SELECT COUNT(*) AS count FROM guests')).toEqual([{ count: 0 }])
    expect((await me(restarted.origin, registered.body.token as string)).status).toBe(200)
  })

  it('并入访客数据是幂等的：同一个来源重复并入不会重复记账，来源之后的变化也不再并入', () => {
    const dataDir = join(vault.dir, `merge-${++counter}`)
    const catalogPath = join(bankDir, 'catalog.sqlite')
    const open = (userId: string): DatabaseService =>
      new DatabaseService(
        join(dataDir, 'users', `${userId}.sqlite`),
        dataDir,
        join(dataDir, 'backups'),
        {
          catalogPath,
          catalogFingerprint: bankFingerprint
        }
      )
    const source = open('guest')
    const target = open('target')
    try {
      const question = source.getQuestion(source.listQuestions()[0]!.id)!
      const submit = (): void => {
        source.submitAttempt({
          questionId: question.id,
          answer: ['答错'],
          durationSeconds: 2,
          mode: 'practice'
        })
      }
      submit()
      submit()
      source.setFavorite(question.id, true)
      source.saveNote(question.id, '来源笔记')
      const params = {
        target,
        sourcePath: join(dataDir, 'users', 'guest.sqlite'),
        sourceId: 'guest'
      }
      expect(mergeLearningData(params)).toMatchObject({ merged: true })
      expect(target.getReport('all').totalAttempts).toBe(2)
      expect(target.getDashboard().wrongQuestions).toBe(1)
      expect(target.isFavorite(question.id)).toBe(true)
      expect(target.getNote(question.id)).toBe('来源笔记')

      submit()
      expect(mergeLearningData(params)).toMatchObject({ merged: false })
      expect(target.getReport('all').totalAttempts).toBe(2)
    } finally {
      source.close()
      target.close()
    }
  })

  it('修改密码：拒绝访客与错误原密码；修改成功后旧会话失效、新密码可正常登录', async () => {
    const started = await start()
    const guest = await createGuest(started.origin)
    const guestResp = await fetch(`${started.origin}/api/auth/change-password`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${guest.token}`
      },
      body: JSON.stringify({ currentPassword: PASSWORD, newPassword: 'NewPassword-2026!' })
    })
    expect(guestResp.status).toBe(403)

    const reg = await register(started.origin, 'changepwd@example.com', PASSWORD)
    const oldToken = reg.body.token as string
    const wrongResp = await fetch(`${started.origin}/api/auth/change-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${oldToken}` },
      body: JSON.stringify({
        currentPassword: 'WrongPassword-999',
        newPassword: 'NewPassword-2026!'
      })
    })
    expect(wrongResp.status).toBe(401)

    const okResp = await fetch(`${started.origin}/api/auth/change-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${oldToken}` },
      body: JSON.stringify({ currentPassword: PASSWORD, newPassword: 'NewPassword-2026!' })
    })
    expect(okResp.status).toBe(200)
    const okBody = (await okResp.json()) as { ok: boolean; token: string }
    expect(okBody.ok).toBe(true)
    expect(okBody.token).not.toBe(oldToken)
    // 旧令牌已失效，新令牌有效
    expect((await me(started.origin, oldToken)).status).toBe(401)
    expect((await me(started.origin, okBody.token)).status).toBe(200)
    // 旧密码无法登录，新密码可以登录
    expect((await login(started.origin, 'changepwd@example.com', PASSWORD)).status).toBe(401)
    expect((await login(started.origin, 'changepwd@example.com', 'NewPassword-2026!')).status).toBe(
      200
    )
  })

  it('恢复码重设密码：校验邮箱与恢复码归属一致，成功后消耗恢复码、撤销旧会话并可用新密码登录', async () => {
    const started = await start()
    const reg = await register(started.origin, 'resetpwd@example.com', PASSWORD)
    const oldToken = reg.body.token as string
    const recResp = await fetch(`${started.origin}/api/auth/recovery-code/create`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${oldToken}` },
      body: '{}'
    })
    const recBody = (await recResp.json()) as { ok: boolean; code: string }
    expect(recBody.ok).toBe(true)

    // 邮箱不匹配时拒绝且不消耗恢复码
    const mismatchResp = await fetch(`${started.origin}/api/auth/reset-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'other@example.com',
        code: recBody.code,
        newPassword: 'ResetPassword-2026!'
      })
    })
    expect(mismatchResp.status).toBe(400)

    // 正确邮箱 + 恢复码重设成功
    const okResp = await fetch(`${started.origin}/api/auth/reset-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'resetpwd@example.com',
        code: recBody.code,
        newPassword: 'ResetPassword-2026!'
      })
    })
    expect(okResp.status).toBe(200)
    const okBody = (await okResp.json()) as { ok: boolean; token: string }
    expect(okBody.ok).toBe(true)
    expect((await me(started.origin, oldToken)).status).toBe(401)
    expect((await me(started.origin, okBody.token)).status).toBe(200)
    expect(
      (await login(started.origin, 'resetpwd@example.com', 'ResetPassword-2026!')).status
    ).toBe(200)

    // 同一恢复码不能二次使用
    const reuseResp = await fetch(`${started.origin}/api/auth/reset-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'resetpwd@example.com',
        code: recBody.code,
        newPassword: 'AnotherPassword-2026!'
      })
    })
    expect(reuseResp.status).toBe(400)
  })

  it('题目纠错反馈：需登录或访客令牌，校验反馈类型并持久化到 auth.sqlite', async () => {
    const started = await start()
    const unauth = await fetch(`${started.origin}/api/feedback/question`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ questionId: 'q-1', reason: 'wrong_answer' })
    })
    expect(unauth.status).toBe(401)

    const guest = await createGuest(started.origin)
    const badReason = await fetch(`${started.origin}/api/feedback/question`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${guest.token}` },
      body: JSON.stringify({ questionId: 'q-1', reason: 'invalid_reason' })
    })
    expect(badReason.status).toBe(400)

    const ok = await fetch(`${started.origin}/api/feedback/question`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${guest.token}` },
      body: JSON.stringify({
        questionId: 'auth-bank:q-1',
        reason: 'typo_or_blank',
        detail: '第 2 空缺少横线'
      })
    })
    expect(ok.status).toBe(200)
    const rows = authRows(
      started,
      'SELECT user_id, question_id, reason, detail FROM question_reports'
    )
    expect(rows).toEqual([
      {
        user_id: guest.identity.userId,
        question_id: 'auth-bank:q-1',
        reason: 'typo_or_blank',
        detail: '第 2 空缺少横线'
      }
    ])
  })

  it('平台 AI 配额原子预占与并发限流：并发请求不得突破 dailyLimit 与单用户并发上限', async () => {
    const platform = {
      provider: 'openai-compatible' as const,
      protocol: 'openai-chat' as const,
      baseUrl: 'https://platform.example.com/v1',
      model: 'platform-model',
      apiKey: 'platform-secret-key-concurrent',
      temperature: 0.3,
      maxTokens: 1024
    }
    const started = await start({
      aiPolicy: { mode: 'managed', platform, guestDailyLimit: 2, userDailyLimit: 5 },
      ...({
        createServices: (database: DatabaseService) => {
          const fake = createFakeUserServices(database)
          const services = fake.factory(database, 'concurrent-test')
          services.ai.ask = async () => {
            await new Promise((resolve) => setTimeout(resolve, 60))
            return { content: 'OK', provider: 'fake', model: 'platform-model' }
          }
          return services
        }
      } as any)
    })
    const guest = await createGuest(started.origin)
    const ask = () =>
      rpc(started.origin, guest.token, 'ai.ask', {
        messages: [{ role: 'user', content: '并发测试' }],
        purpose: 'chat'
      })
    const responses = await Promise.all([ask(), ask(), ask(), ask()])
    const okCount = responses.filter((r) => r.status === 200 && r.body.ok === true).length
    const limitedCount = responses.filter((r) => r.status === 429).length
    expect(okCount).toBe(2)
    expect(limitedCount).toBe(2)
  })
})
