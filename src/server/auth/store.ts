import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { type Row, runInTransaction } from '../../main/services/db/mappers'
import { openDatabase } from '../../main/services/db/migrations'

/**
 * 账号库 auth.sqlite 的表结构。只存账号、会话与配额记账：
 * 学习数据一律在各用户自己的学习库里，这里没有任何题目、作答或笔记内容。
 * 会话与恢复码都只保存 SHA-256 哈希，明文令牌与恢复码只出现在签发给客户端的那一次响应里
 */
const AUTH_SCHEMA = `
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL UNIQUE COLLATE NOCASE,
      password_hash TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS guests (
      user_id TEXT PRIMARY KEY,
      created_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      merged_into TEXT,
      merged_at TEXT
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      revoked_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
    CREATE TABLE IF NOT EXISTS recovery_codes (
      code_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      used_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_recovery_codes_user ON recovery_codes(user_id);
    CREATE TABLE IF NOT EXISTS ai_usage_daily (
      user_id TEXT NOT NULL,
      day TEXT NOT NULL,
      used INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(user_id, day)
    );
    CREATE TABLE IF NOT EXISTS question_reports (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      question_id TEXT NOT NULL,
      reason TEXT NOT NULL,
      detail TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_question_reports_question ON question_reports(question_id);
`

export interface UserRecord {
  id: string
  email: string
  passwordHash: string
  createdAt: string
}

export interface GuestRecord {
  userId: string
  createdAt: string
  lastSeenAt: string
  mergedInto?: string
  mergedAt?: string
}

export interface SessionRecord {
  tokenHash: string
  userId: string
  expiresAt: string
}

export interface RecoveryCodeRecord {
  codeHash: string
  userId: string
  expiresAt: string
}

function mapUser(row: Row): UserRecord {
  return {
    id: String(row.id),
    email: String(row.email),
    passwordHash: String(row.password_hash),
    createdAt: String(row.created_at)
  }
}

function mapGuest(row: Row): GuestRecord {
  return {
    userId: String(row.user_id),
    createdAt: String(row.created_at),
    lastSeenAt: String(row.last_seen_at),
    ...(row.merged_into
      ? { mergedInto: String(row.merged_into), mergedAt: String(row.merged_at) }
      : {})
  }
}

/** 账号库的读写。业务规则在 AuthService 里，这里只负责 SQL */
export class AuthStore {
  private readonly db: DatabaseSync

  constructor(readonly authPath: string) {
    mkdirSync(dirname(authPath), { recursive: true })
    this.db = openDatabase(authPath)
    this.db.exec(AUTH_SCHEMA)
  }

  close(): void {
    this.db.close()
  }

  findUserByEmail(email: string): UserRecord | undefined {
    const row = this.db.prepare('SELECT * FROM users WHERE email = ?').get(email) as Row | undefined
    return row ? mapUser(row) : undefined
  }

  findUserById(id: string): UserRecord | undefined {
    const row = this.db.prepare('SELECT * FROM users WHERE id = ?').get(id) as Row | undefined
    return row ? mapUser(row) : undefined
  }

  createUser(user: UserRecord): void {
    this.db
      .prepare('INSERT INTO users(id, email, password_hash, created_at) VALUES (?, ?, ?, ?)')
      .run(user.id, user.email, user.passwordHash, user.createdAt)
  }

  updateUserPassword(userId: string, passwordHash: string): void {
    this.db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(passwordHash, userId)
  }

  createQuestionReport(report: {
    id: string
    userId: string
    questionId: string
    reason: string
    detail: string
    createdAt: string
  }): void {
    this.db
      .prepare(
        'INSERT INTO question_reports(id, user_id, question_id, reason, detail, created_at) VALUES (?, ?, ?, ?, ?, ?)'
      )
      .run(
        report.id,
        report.userId,
        report.questionId,
        report.reason,
        report.detail,
        report.createdAt
      )
  }

  listQuestionReports(limit = 50): Array<{
    id: string
    userId: string
    questionId: string
    reason: string
    detail: string
    createdAt: string
  }> {
    return (
      this.db
        .prepare(
          'SELECT id, user_id, question_id, reason, detail, created_at FROM question_reports ORDER BY created_at DESC LIMIT ?'
        )
        .all(limit) as Row[]
    ).map((row) => ({
      id: String(row.id),
      userId: String(row.user_id),
      questionId: String(row.question_id),
      reason: String(row.reason),
      detail: String(row.detail),
      createdAt: String(row.created_at)
    }))
  }

  createGuest(guest: GuestRecord): void {
    this.db
      .prepare('INSERT INTO guests(user_id, created_at, last_seen_at) VALUES (?, ?, ?)')
      .run(guest.userId, guest.createdAt, guest.lastSeenAt)
  }

  getGuest(userId: string): GuestRecord | undefined {
    const row = this.db.prepare('SELECT * FROM guests WHERE user_id = ?').get(userId) as
      Row | undefined
    return row ? mapGuest(row) : undefined
  }

  touchGuest(userId: string, lastSeenAt: string): void {
    this.db.prepare('UPDATE guests SET last_seen_at = ? WHERE user_id = ?').run(lastSeenAt, userId)
  }

  /** 从未并入正式账号、且超过 cutoff 没有再访问过的访客（仅在 now 仍有效的未使用恢复码可保活） */
  listIdleGuests(cutoff: string, now = new Date().toISOString()): GuestRecord[] {
    return (
      this.db
        .prepare(
          `SELECT g.* FROM guests g
           WHERE g.merged_into IS NULL AND g.last_seen_at < ?
             AND NOT EXISTS (
               SELECT 1 FROM recovery_codes c
               WHERE c.user_id = g.user_id AND c.used_at IS NULL AND c.expires_at > ?
             )`
        )
        .all(cutoff, now) as Row[]
    ).map(mapGuest)
  }

  listGuestIds(): string[] {
    return (this.db.prepare('SELECT user_id FROM guests').all() as Row[]).map((row) =>
      String(row.user_id)
    )
  }

  listUserIds(): string[] {
    return (this.db.prepare('SELECT id FROM users').all() as Row[]).map((row) => String(row.id))
  }

  createSession(record: SessionRecord, createdAt: string): void {
    this.db
      .prepare(
        'INSERT INTO sessions(token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)'
      )
      .run(record.tokenHash, record.userId, createdAt, record.expiresAt)
  }

  findSession(tokenHash: string): (SessionRecord & { revoked: boolean }) | undefined {
    const row = this.db
      .prepare('SELECT user_id, expires_at, revoked_at FROM sessions WHERE token_hash = ?')
      .get(tokenHash) as Row | undefined
    if (!row) return undefined
    return {
      tokenHash,
      userId: String(row.user_id),
      expiresAt: String(row.expires_at),
      revoked: row.revoked_at !== null
    }
  }

  extendSession(tokenHash: string, expiresAt: string): void {
    this.db
      .prepare('UPDATE sessions SET expires_at = ? WHERE token_hash = ?')
      .run(expiresAt, tokenHash)
  }

  revokeSession(tokenHash: string, revokedAt: string): void {
    this.db
      .prepare('UPDATE sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL')
      .run(revokedAt, tokenHash)
  }

  revokeAllForUser(userId: string, revokedAt: string): number {
    return Number(
      this.db
        .prepare('UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL')
        .run(revokedAt, userId).changes
    )
  }

  createRecoveryCode(record: RecoveryCodeRecord, createdAt: string): void {
    this.db
      .prepare(
        'INSERT INTO recovery_codes(code_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)'
      )
      .run(record.codeHash, record.userId, createdAt, record.expiresAt)
  }

  findRecoveryCode(codeHash: string): (RecoveryCodeRecord & { used: boolean }) | undefined {
    const row = this.db
      .prepare('SELECT user_id, expires_at, used_at FROM recovery_codes WHERE code_hash = ?')
      .get(codeHash) as Row | undefined
    if (!row) return undefined
    return {
      codeHash,
      userId: String(row.user_id),
      expiresAt: String(row.expires_at),
      used: row.used_at !== null
    }
  }

  markRecoveryCodeUsed(codeHash: string, usedAt: string): boolean {
    return (
      Number(
        this.db
          .prepare('UPDATE recovery_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL')
          .run(usedAt, codeHash).changes
      ) === 1
    )
  }

  /** 原子修改密码并撤销该用户全部会话 */
  updatePasswordAndRevokeSessions(userId: string, passwordHash: string, revokedAt: string): void {
    runInTransaction(this.db, () => {
      this.updateUserPassword(userId, passwordHash)
      this.revokeAllForUser(userId, revokedAt)
    })
  }

  /** 原子消耗恢复码、重置密码并撤销该用户全部会话；恢复码已被消耗时整体不写入 */
  consumeRecoveryCodeAndResetPassword(
    userId: string,
    passwordHash: string,
    codeHash: string,
    now: string
  ): boolean {
    return runInTransaction(this.db, () => {
      if (!this.markRecoveryCodeUsed(codeHash, now)) return false
      this.updateUserPassword(userId, passwordHash)
      this.revokeAllForUser(userId, now)
      return true
    })
  }

  /** 原子消耗恢复码并撤销认领前会话 */
  consumeRecoveryCodeForClaim(
    codeHash: string,
    previousTokenHash: string | undefined,
    now: string
  ): boolean {
    return runInTransaction(this.db, () => {
      if (!this.markRecoveryCodeUsed(codeHash, now)) return false
      if (previousTokenHash) this.revokeSession(previousTokenHash, now)
      return true
    })
  }

  /** 作废某人全部未使用的恢复码（生成新码即轮换） */
  voidRecoveryCodes(userId: string, usedAt: string): void {
    this.db
      .prepare('UPDATE recovery_codes SET used_at = ? WHERE user_id = ? AND used_at IS NULL')
      .run(usedAt, userId)
  }

  hasUnusedRecoveryCode(userId: string, now: string): boolean {
    return (
      this.db
        .prepare(
          'SELECT 1 FROM recovery_codes WHERE user_id = ? AND used_at IS NULL AND expires_at > ? LIMIT 1'
        )
        .get(userId, now) !== undefined
    )
  }

  /** 访客数据已并入正式账号：之后这份访客身份及其全部会话都不再可用 */
  markGuestMerged(userId: string, mergedInto: string, mergedAt: string): void {
    runInTransaction(this.db, () => {
      this.db
        .prepare('UPDATE guests SET merged_into = ?, merged_at = ? WHERE user_id = ?')
        .run(mergedInto, mergedAt, userId)
      this.revokeAllForUser(userId, mergedAt)
    })
  }

  /** 彻底移除一个身份：账号或访客记录、全部会话、恢复码与 AI 配额记账。学习库文件由调用方删除 */
  deleteIdentity(userId: string): void {
    runInTransaction(this.db, () => {
      this.db.prepare('DELETE FROM users WHERE id = ?').run(userId)
      this.db.prepare('DELETE FROM guests WHERE user_id = ?').run(userId)
      this.db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId)
      this.db.prepare('DELETE FROM recovery_codes WHERE user_id = ?').run(userId)
      this.db.prepare('DELETE FROM ai_usage_daily WHERE user_id = ?').run(userId)
    })
  }

  getAiUsage(userId: string, day: string): number {
    const row = this.db
      .prepare('SELECT used FROM ai_usage_daily WHERE user_id = ? AND day = ?')
      .get(userId, day) as Row | undefined
    return row ? Number(row.used) : 0
  }

  incrementAiUsage(userId: string, day: string): number {
    this.db
      .prepare(
        `INSERT INTO ai_usage_daily(user_id, day, used) VALUES (?, ?, 1)
         ON CONFLICT(user_id, day) DO UPDATE SET used = used + 1`
      )
      .run(userId, day)
    return this.getAiUsage(userId, day)
  }

  /** 原子预占一次每日平台 AI 配额：未超限则自增并返回 true，否则返回 false */
  tryReserveAiUsage(userId: string, day: string, limit: number): boolean {
    return runInTransaction(this.db, () => {
      this.db
        .prepare('INSERT OR IGNORE INTO ai_usage_daily(user_id, day, used) VALUES (?, ?, 0)')
        .run(userId, day)
      return (
        Number(
          this.db
            .prepare(
              'UPDATE ai_usage_daily SET used = used + 1 WHERE user_id = ? AND day = ? AND used < ?'
            )
            .run(userId, day, limit).changes
        ) === 1
      )
    })
  }

  releaseAiUsage(userId: string, day: string): void {
    this.db
      .prepare(
        'UPDATE ai_usage_daily SET used = CASE WHEN used > 0 THEN used - 1 ELSE 0 END WHERE user_id = ? AND day = ?'
      )
      .run(userId, day)
  }

  /** 例行清理：早已过期的会话与恢复码、很久以前的 AI 配额记账 */
  prune(now: string, usageBeforeDay: string): void {
    runInTransaction(this.db, () => {
      this.db.prepare('DELETE FROM ai_usage_daily WHERE day < ?').run(usageBeforeDay)
      this.db.prepare('DELETE FROM sessions WHERE expires_at < ? OR revoked_at < ?').run(now, now)
      this.db
        .prepare('DELETE FROM recovery_codes WHERE expires_at < ? OR used_at < ?')
        .run(now, now)
    })
  }
}
