import { randomBytes, randomUUID } from 'node:crypto'
import { localDateKeyOf } from '../../shared/datetime'
import { sha256Hex } from '../../main/utils/common'
import type { QuestionFeedbackReason } from '../../shared/server-protocol'
import { burnPasswordCheck, hashPassword, verifyPassword } from './password'
import type { AuthStore } from './store'

const VALID_FEEDBACK_REASONS = new Set<QuestionFeedbackReason>([
  'wrong_answer',
  'typo_or_blank',
  'image_issue',
  'other'
])

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const PASSWORD_MIN_LENGTH = 8
const PASSWORD_MAX_LENGTH = 200
const TOKEN_BYTES = 32
/** 恢复码字符集：去掉 0/O、1/I/L 这些容易认错的字符；12 位约 59 比特熵 */
const RECOVERY_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'
const RECOVERY_LENGTH = 12

const DAY_MS = 86_400_000
const HOUR_MS = 3_600_000

/** 接口层的业务错误：status 是回给客户端的 HTTP 状态码 */
export class AuthError extends Error {
  constructor(
    readonly status: 400 | 401 | 403 | 409 | 429,
    message: string,
    readonly code:
      | 'invalid-credentials'
      | 'email-taken'
      | 'rate-limited'
      | 'recovery-code'
      | undefined = undefined
  ) {
    super(message)
    this.name = 'AuthError'
  }
}

/** 一次通过鉴别的身份 */
export interface AuthIdentity {
  userId: string
  kind: 'guest' | 'user'
  email?: string
  createdAt: string
}

/** 一次通过鉴别的请求：身份加上它用的会话（登出、换身份时要定位到具体会话） */
export interface AuthSession {
  identity: AuthIdentity
  tokenHash: string
  expiresAt: string
}

export interface AuthSessionResponse {
  token: string
  expiresAt: string
  identity: AuthIdentity
  /** 本次请求是否把当前访客的学习数据并入了目标账号 */
  merged: boolean
}

export interface AuthServiceOptions {
  sessionTtlDays?: number
  guestTtlDays?: number
  recoveryCodeTtlDays?: number
  /** 访客多久不访问后清掉其学习库（注册或生成恢复码的不受此限） */
  guestRetentionDays?: number
  now?: () => Date
}

export interface AuthServiceDeps {
  /** 把一份访客学习库并入目标用户的学习库，返回是否真的并入了数据 */
  mergeLearningData: (sourceUserId: string, targetUserId: string) => Promise<boolean> | boolean
  /** 删除某人的学习库文件（已并入正式账号，或身份被注销） */
  deleteLearningData: (userId: string) => void
  /** 撤销某用户全部会话（改密/重置密码）时主动踢掉旧 SSE 连接 */
  onSessionsRevoked?: (userId: string) => void
  log?: (line: string) => void
}

function normalizeEmail(email: unknown): string {
  if (typeof email !== 'string') throw new AuthError(400, '请输入邮箱')
  const normalized = email.trim().toLowerCase()
  if (normalized.length > 254 || !EMAIL_PATTERN.test(normalized))
    throw new AuthError(400, '邮箱格式不正确')
  return normalized
}

function validatePassword(password: unknown): string {
  const hint = `密码长度需在 ${PASSWORD_MIN_LENGTH} 到 ${PASSWORD_MAX_LENGTH} 位之间`
  if (typeof password !== 'string') throw new AuthError(400, `请输入密码，${hint}`)
  if (password.length < PASSWORD_MIN_LENGTH || password.length > PASSWORD_MAX_LENGTH)
    throw new AuthError(400, hint)
  return password
}

/** 把用户输入的恢复码归一：忽略空格与连字符，统一大写 */
export function normalizeRecoveryCode(code: unknown): string {
  if (typeof code !== 'string') return ''
  return code.replace(/[\s-]/g, '').toUpperCase()
}

/** 令牌与恢复码都是服务端自己签发的高熵随机串，SHA-256 足以；库里只存哈希，账号库泄露不等于令牌泄露 */
const hashToken = (token: string): string => sha256Hex(`tizhou-token:${token}`)
const hashRecoveryCode = (code: string): string => sha256Hex(`tizhou-recovery:${code}`)

export class AuthService {
  private readonly clock: () => Date
  private readonly sessionTtlDays: number
  private readonly guestTtlDays: number
  private readonly recoveryCodeTtlDays: number
  private readonly guestRetentionDays: number
  private readonly log: (line: string) => void

  constructor(
    private readonly store: AuthStore,
    private readonly deps: AuthServiceDeps,
    options: AuthServiceOptions = {}
  ) {
    this.clock = options.now ?? (() => new Date())
    this.sessionTtlDays = options.sessionTtlDays ?? 30
    this.guestTtlDays = options.guestTtlDays ?? 365
    this.recoveryCodeTtlDays = options.recoveryCodeTtlDays ?? 30
    this.guestRetentionDays = options.guestRetentionDays ?? 30
    this.log = deps.log ?? (() => {})
  }

  private now(): string {
    return this.clock().toISOString()
  }

  private daysFromNow(days: number): string {
    return new Date(this.clock().getTime() + days * DAY_MS).toISOString()
  }

  private issueSession(
    userId: string,
    identity: Omit<AuthIdentity, 'userId'>
  ): AuthSessionResponse {
    const token = randomBytes(TOKEN_BYTES).toString('base64url')
    const expiresAt = this.daysFromNow(
      identity.kind === 'guest' ? this.guestTtlDays : this.sessionTtlDays
    )
    this.store.createSession({ tokenHash: hashToken(token), userId, expiresAt }, this.now())
    return { token, expiresAt, identity: { userId, ...identity }, merged: false }
  }

  /** 免登录即用：签发一个全新的访客身份。学习库在第一次访问时才会创建 */
  createGuest(): AuthSessionResponse {
    const userId = randomUUID()
    const createdAt = this.now()
    this.store.createGuest({ userId, createdAt, lastSeenAt: createdAt })
    return this.issueSession(userId, { kind: 'guest', createdAt })
  }

  async register(
    input: { email?: unknown; password?: unknown },
    current?: AuthSession
  ): Promise<AuthSessionResponse> {
    const email = normalizeEmail(input.email)
    const password = validatePassword(input.password)
    if (this.store.findUserByEmail(email))
      throw new AuthError(409, '该邮箱已注册，请直接登录', 'email-taken')
    const userId = randomUUID()
    const createdAt = this.now()
    const passwordHash = await hashPassword(password)
    try {
      this.store.createUser({
        id: userId,
        email,
        passwordHash,
        createdAt
      })
    } catch (error) {
      if (error instanceof Error && /UNIQUE constraint failed/i.test(error.message)) {
        throw new AuthError(409, '该邮箱已注册，请直接登录', 'email-taken')
      }
      throw error
    }
    try {
      const merged = await this.adoptGuest(current, userId)
      const session = this.issueSession(userId, { kind: 'user', email, createdAt })
      return { ...session, merged }
    } catch (error) {
      // 合并失败时回滚新注册账号与学习库，避免半提交导致重试卡死 409 或遗留孤儿会话
      this.store.deleteIdentity(userId)
      this.removeLearningData(userId)
      throw error
    }
  }

  async login(
    input: { email?: unknown; password?: unknown },
    current?: AuthSession
  ): Promise<AuthSessionResponse> {
    const email = normalizeEmail(input.email)
    if (typeof input.password !== 'string') throw new AuthError(400, '请输入密码')
    const user = this.store.findUserByEmail(email)
    // 账号不存在时也做一次同样成本的哈希运算：响应耗时与密码错误没有区别，不能借此探测哪些邮箱注册过
    let valid = false
    if (user) valid = await verifyPassword(input.password, user.passwordHash)
    else await burnPasswordCheck(input.password)
    if (!user || !valid) throw new AuthError(401, '邮箱或密码不正确', 'invalid-credentials')
    const merged = await this.adoptGuest(current, user.id)
    const session = this.issueSession(user.id, {
      kind: 'user',
      email: user.email,
      createdAt: user.createdAt
    })
    return { ...session, merged }
  }

  /** 已登录正式账号修改密码：校验原密码后更新哈希、撤销旧会话（含 SSE）并签发新会话 */
  async changePassword(
    session: AuthSession,
    input: { currentPassword?: unknown; newPassword?: unknown }
  ): Promise<AuthSessionResponse> {
    if (session.identity.kind !== 'user')
      throw new AuthError(403, '请先注册或登录正式账号后再修改密码')
    if (typeof input.currentPassword !== 'string' || !input.currentPassword)
      throw new AuthError(400, '请输入当前密码')
    const newPassword = validatePassword(input.newPassword)
    const user = this.store.findUserById(session.identity.userId)
    let valid = false
    if (user) valid = await verifyPassword(input.currentPassword, user.passwordHash)
    else await burnPasswordCheck(input.currentPassword)
    if (!user || !valid) throw new AuthError(401, '当前密码不正确', 'invalid-credentials')
    const nextHash = await hashPassword(newPassword)
    const now = this.now()
    this.store.updatePasswordAndRevokeSessions(user.id, nextHash, now)
    this.deps.onSessionsRevoked?.(user.id)
    return this.issueSession(user.id, {
      kind: 'user',
      email: user.email,
      createdAt: user.createdAt
    })
  }

  /** 忘记密码时用「邮箱 + 未使用的恢复码」重设密码并直接登录 */
  async resetPasswordWithRecoveryCode(
    input: { email?: unknown; code?: unknown; newPassword?: unknown },
    current?: AuthSession
  ): Promise<AuthSessionResponse> {
    const email = normalizeEmail(input.email)
    const newPassword = validatePassword(input.newPassword)
    const normalized = normalizeRecoveryCode(input.code)
    const invalid = new AuthError(400, '邮箱或恢复码无效、已使用，请核对后重试', 'recovery-code')
    const user = this.store.findUserByEmail(email)
    const record =
      normalized.length === RECOVERY_LENGTH
        ? this.store.findRecoveryCode(hashRecoveryCode(normalized))
        : undefined
    // 解析恢复码真正归属的正式账号（兼容访客期生成后注册并入的情况）
    let codeOwnerUserId: string | undefined
    if (record && !record.used && record.expiresAt > this.now()) {
      if (this.store.findUserById(record.userId)) {
        codeOwnerUserId = record.userId
      } else {
        const guest = this.store.getGuest(record.userId)
        if (guest?.mergedInto) codeOwnerUserId = guest.mergedInto
      }
    }
    if (!user || !record || codeOwnerUserId !== user.id) {
      await burnPasswordCheck(newPassword)
      throw invalid
    }
    const nextHash = await hashPassword(newPassword)
    const now = this.now()
    if (!this.store.consumeRecoveryCodeAndResetPassword(user.id, nextHash, record.codeHash, now)) {
      throw invalid
    }
    this.deps.onSessionsRevoked?.(user.id)
    const merged = await this.adoptGuest(current, user.id)
    const session = this.issueSession(user.id, {
      kind: 'user',
      email: user.email,
      createdAt: user.createdAt
    })
    return { ...session, merged }
  }

  /** 提交题目勘误反馈（网页端/App 端只读题库专用）：写入 auth.sqlite 的 question_reports 表便于运营排查 */
  submitQuestionFeedback(
    session: AuthSession,
    input: { questionId?: unknown; reason?: unknown; detail?: unknown }
  ): { id: string; createdAt: string } {
    const questionId = typeof input.questionId === 'string' ? input.questionId.trim() : ''
    if (!questionId || questionId.length > 200) throw new AuthError(400, '题目编号无效')
    const reason =
      typeof input.reason === 'string' ? (input.reason.trim() as QuestionFeedbackReason) : ''
    if (!VALID_FEEDBACK_REASONS.has(reason as QuestionFeedbackReason))
      throw new AuthError(400, '请选择有效的反馈类型')
    const detail = typeof input.detail === 'string' ? input.detail.trim().slice(0, 500) : ''
    const id = randomUUID()
    const createdAt = this.now()
    this.store.createQuestionReport({
      id,
      userId: session.identity.userId,
      questionId,
      reason,
      detail,
      createdAt
    })
    return { id, createdAt }
  }

  /** 用登录令牌换出身份。令牌无效、已撤销、已过期，或它属于一个已并入别的账号的访客时返回 undefined */
  authenticate(token: string): AuthSession | undefined {
    const record = this.store.findSession(hashToken(token))
    if (!record || record.revoked || record.expiresAt <= this.now()) return undefined
    const user = this.store.findUserById(record.userId)
    if (user) {
      const session: AuthSession = {
        tokenHash: record.tokenHash,
        expiresAt: record.expiresAt,
        identity: {
          userId: user.id,
          kind: 'user',
          email: user.email,
          createdAt: user.createdAt
        }
      }
      this.keepAlive(session)
      return session
    }
    const guest = this.store.getGuest(record.userId)
    // 访客数据并入正式账号后，这份访客身份即作废：同一份数据不能在两个身份下各自继续
    if (!guest || guest.mergedInto) return undefined
    const session: AuthSession = {
      tokenHash: record.tokenHash,
      expiresAt: record.expiresAt,
      identity: { userId: guest.userId, kind: 'guest', createdAt: guest.createdAt }
    }
    this.keepAlive(session, guest.lastSeenAt)
    return session
  }

  /** 滑动续期：剩余有效期不到一半时顺延；访客的最近访问时间按小时节流更新，不必每个请求都写库 */
  private keepAlive(session: AuthSession, lastSeenAt?: string): void {
    const ttlMs =
      (session.identity.kind === 'guest' ? this.guestTtlDays : this.sessionTtlDays) * DAY_MS
    const remainingMs = Date.parse(session.expiresAt) - this.clock().getTime()
    if (remainingMs < ttlMs / 2) {
      session.expiresAt = new Date(this.clock().getTime() + ttlMs).toISOString()
      this.store.extendSession(session.tokenHash, session.expiresAt)
    }
    if (lastSeenAt !== undefined && this.clock().getTime() - Date.parse(lastSeenAt) >= HOUR_MS)
      this.store.touchGuest(session.identity.userId, this.now())
  }

  logout(token: string): void {
    this.store.revokeSession(hashToken(token), this.now())
  }

  me(session: AuthSession): {
    identity: AuthIdentity
    expiresAt: string
    hasRecoveryCode: boolean
  } {
    return {
      identity: session.identity,
      expiresAt: session.expiresAt,
      hasRecoveryCode: this.store.hasUnusedRecoveryCode(session.identity.userId, this.now())
    }
  }

  /** 生成恢复码：同时作废此人之前未使用的码（轮换），明文只在这时返回一次 */
  createRecoveryCode(session: AuthSession): { code: string; expiresAt: string } {
    this.store.voidRecoveryCodes(session.identity.userId, this.now())
    const bytes = randomBytes(RECOVERY_LENGTH)
    const code = Array.from(
      bytes,
      (byte) => RECOVERY_ALPHABET[byte % RECOVERY_ALPHABET.length]
    ).join('')
    const expiresAt = this.daysFromNow(this.recoveryCodeTtlDays)
    this.store.createRecoveryCode(
      { codeHash: hashRecoveryCode(code), userId: session.identity.userId, expiresAt },
      this.now()
    )
    return { code: `${code.slice(0, 4)}-${code.slice(4, 8)}-${code.slice(8)}`, expiresAt }
  }

  /** 在新设备上认领恢复码：之后这台设备就是恢复码所属的那个人（访客或注册用户）。
   *  当前若是一个独立的访客，它的学习数据先并入目标，再换成目标身份的会话 */
  async claimRecoveryCode(code: unknown, current?: AuthSession): Promise<AuthSessionResponse> {
    const normalized = normalizeRecoveryCode(code)
    const invalid = new AuthError(400, '恢复码无效或已使用，请核对后重试', 'recovery-code')
    if (normalized.length !== RECOVERY_LENGTH) throw invalid
    const record = this.store.findRecoveryCode(hashRecoveryCode(normalized))
    if (!record || record.used || record.expiresAt <= this.now()) throw invalid

    const owner = this.resolveOwnerIdentity(record.userId)
    if (!owner) throw invalid
    // 先原子消耗恢复码并作废旧会话，再合并/签发？不对：若合并失败恢复码应仍有效。
    // 因此先并数据，再在同一事务中原子标记恢复码已用（防并发双兑）与撤销旧会话，最后签发新会话
    const merged = await this.adoptGuest(current, owner.userId)
    const consumed = this.store.consumeRecoveryCodeForClaim(
      record.codeHash,
      current?.tokenHash,
      this.now()
    )
    if (!consumed) throw invalid
    const session = this.issueSession(owner.userId, {
      kind: owner.kind,
      ...(owner.email ? { email: owner.email } : {}),
      createdAt: owner.createdAt
    })
    return { ...session, merged }
  }

  /** 解析恢复码归属的真实身份（访客后来注册并入正式账号时，指向正式账号） */
  private resolveOwnerIdentity(userId: string): AuthIdentity | undefined {
    const user = this.store.findUserById(userId)
    if (user) {
      return {
        userId: user.id,
        kind: 'user',
        email: user.email,
        createdAt: user.createdAt
      }
    }
    const guest = this.store.getGuest(userId)
    if (guest?.mergedInto) {
      const owner = this.store.findUserById(guest.mergedInto)
      if (owner) {
        return {
          userId: owner.id,
          kind: 'user',
          email: owner.email,
          createdAt: owner.createdAt
        }
      }
    }
    if (guest) return { userId: guest.userId, kind: 'guest', createdAt: guest.createdAt }
    return undefined
  }

  /** 注销：注册用户须校验密码；访客凭令牌即可（令牌就是它的全部凭据）。
   *  账号记录与全部会话先删，再删学习库文件。文件一时删不掉（仍被占用）时记日志并交给例行清理，
   *  不把已经完成的注销报成失败 */
  async deleteAccount(session: AuthSession, password?: unknown): Promise<void> {
    const { userId, kind } = session.identity
    if (kind === 'user') {
      if (typeof password !== 'string' || !password)
        throw new AuthError(400, '请输入密码以确认注销')
      const user = this.store.findUserById(userId)
      let valid = false
      if (user) valid = await verifyPassword(password, user.passwordHash)
      else await burnPasswordCheck(password)
      if (!valid) throw new AuthError(403, '密码不正确，无法注销')
    }
    this.store.deleteIdentity(userId)
    this.removeLearningData(userId)
  }

  /** 当前身份今天已用的平台 AI 次数 */
  aiUsageToday(identity: AuthIdentity): number {
    return this.store.getAiUsage(identity.userId, localDateKeyOf(this.clock()))
  }

  recordAiUse(identity: AuthIdentity): number {
    return this.store.incrementAiUsage(identity.userId, localDateKeyOf(this.clock()))
  }

  /** 原子预占一次今日平台 AI 配额；成功返回记账日期（供失败回退），已达上限返回 undefined */
  tryReserveAiUsage(identity: AuthIdentity, dailyLimit: number): string | undefined {
    const day = localDateKeyOf(this.clock())
    return this.store.tryReserveAiUsage(identity.userId, day, dailyLimit) ? day : undefined
  }

  releaseAiUsage(userId: string, day: string): void {
    this.store.releaseAiUsage(userId, day)
  }

  /** 例行清理：长期不再访问的访客（账号与学习库一并删除）、早已失效的会话与恢复码、旧的 AI 配额记账。
   *  返回被清理的访客 ID */
  sweep(): string[] {
    const swept: string[] = []
    const now = this.now()
    const idleCutoff = this.daysFromNow(-this.guestRetentionDays)
    for (const guest of this.store.listIdleGuests(idleCutoff, now)) {
      this.store.deleteIdentity(guest.userId)
      swept.push(guest.userId)
      this.removeLearningData(guest.userId)
    }
    this.store.prune(now, localDateKeyOf(new Date(this.clock().getTime() - 90 * DAY_MS)))
    return swept
  }

  /**
   * 访客身份让位给目标身份：学习数据并入目标库，访客身份作废，全部会话撤销，学习库文件删除。
   * 并入在目标库里留有登记，重试不会重复计入；登记的同时访客令牌即失效，不会出现两份都能写的活跃副本
   */
  private async adoptGuest(
    current: AuthSession | undefined,
    targetUserId: string
  ): Promise<boolean> {
    if (!current || current.identity.kind !== 'guest') return false
    const guestUserId = current.identity.userId
    if (guestUserId === targetUserId) return false
    const merged = await this.deps.mergeLearningData(guestUserId, targetUserId)
    this.store.markGuestMerged(guestUserId, targetUserId, this.now())
    this.removeLearningData(guestUserId)
    return merged
  }

  private removeLearningData(userId: string): void {
    try {
      this.deps.deleteLearningData(userId)
    } catch (error) {
      // 账号侧已经处理完毕，残留的学习库文件会在下次清理时作为无主文件被删除
      this.log(
        `删除用户 ${userId} 的学习库文件失败：${error instanceof Error ? error.message : String(error)}`
      )
    }
  }
}
