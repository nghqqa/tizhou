import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { decodeHtmlEntities } from '../src/main/services/bank/assets'
import { DatabaseService } from '../src/main/services/database'
import { VaultService } from '../src/main/services/vault'
import { AuthStore } from '../src/server/auth/store'
import { StaticSite } from '../src/server/static-files'
import { UserStore, type UserServices } from '../src/server/users/user-store'

describe('Phase 2 安全与数据一致性回归', () => {
  let root: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'tizhou-phase2-'))
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('decodeHtmlEntities 正确解码合法汉字与 Emoji，仅拒绝代理区与越界码点', () => {
    expect(decodeHtmlEntities('&#x4e2d;&#25991;')).toBe('中文')
    expect(decodeHtmlEntities('&#x1f600;')).toBe('😀')
    expect(decodeHtmlEntities('&#xd800;')).toBe('&#xd800;')
    expect(decodeHtmlEntities('&#xdfff;')).toBe('&#xdfff;')
    expect(decodeHtmlEntities('&#x110000;')).toBe('&#x110000;')
    expect(decodeHtmlEntities('&#-1;')).toBe('&#-1;')
  })

  it('AuthStore.listIdleGuests 按 now 判定恢复码过期，markRecoveryCodeUsed 具备原子一次性语义', () => {
    const store = new AuthStore(join(root, 'auth.sqlite'))
    try {
      const cutoff = '2026-11-01T00:00:00.000Z'
      const now = '2026-12-01T00:00:00.000Z'
      store.createGuest({
        userId: 'g-expired-code',
        createdAt: '2026-09-01T00:00:00.000Z',
        lastSeenAt: '2026-10-01T00:00:00.000Z'
      })
      store.createRecoveryCode(
        {
          codeHash: 'hash-expired',
          userId: 'g-expired-code',
          expiresAt: '2026-11-15T00:00:00.000Z'
        },
        '2026-10-01T00:00:00.000Z'
      )

      store.createGuest({
        userId: 'g-active-code',
        createdAt: '2026-09-01T00:00:00.000Z',
        lastSeenAt: '2026-10-01T00:00:00.000Z'
      })
      store.createRecoveryCode(
        { codeHash: 'hash-active', userId: 'g-active-code', expiresAt: '2026-12-15T00:00:00.000Z' },
        '2026-10-01T00:00:00.000Z'
      )

      const idle = store.listIdleGuests(cutoff, now).map((g) => g.userId)
      expect(idle).toEqual(['g-expired-code'])

      expect(store.markRecoveryCodeUsed('hash-active', now)).toBe(true)
      expect(store.markRecoveryCodeUsed('hash-active', now)).toBe(false)
    } finally {
      store.close()
    }
  })

  it('finishExam 禁止已放弃模考重新交卷，resetLearningData 清理 study_snippets 与 sync_mutations', () => {
    const database = new DatabaseService(
      join(root, 'workbench.sqlite'),
      root,
      join(root, 'backups')
    )
    try {
      new VaultService(database).ensureBuiltinVault()
      const questions = database.listQuestions({ subject: 'xingce' })
      expect(questions.length).toBeGreaterThan(0)
      const exam = database.createExam(
        { title: '放弃测试', subject: 'xingce', durationMinutes: 30, questionCount: 1 },
        [questions[0]!]
      )
      database.userDb
        .prepare("UPDATE exam_sessions SET status = 'abandoned' WHERE id = ?")
        .run(exam.id)
      expect(() => database.finishExam(exam.id)).toThrow(/放弃|结束/)

      database.userDb
        .prepare(
          'INSERT INTO study_snippets(id, kind, title, content, created_at) VALUES (?, ?, ?, ?, ?)'
        )
        .run('snip-1', 'quote', '标题', '内容', new Date().toISOString())
      database.userDb
        .prepare(
          'INSERT INTO sync_mutations(client_mutation_id, method, result_json, created_at) VALUES (?, ?, ?, ?)'
        )
        .run('mut-1', 'attempt.submit', '{}', new Date().toISOString())

      database.resetLearningData()
      expect(database.userDb.prepare('SELECT COUNT(*) AS c FROM study_snippets').get()).toEqual({
        c: 0
      })
      expect(database.userDb.prepare('SELECT COUNT(*) AS c FROM sync_mutations').get()).toEqual({
        c: 0
      })
    } finally {
      database.close()
    }
  })

  it('StaticSite 拒绝指向站点根目录之外的符号链接', async () => {
    const siteDir = join(root, 'dist-web')
    const outsideFile = join(root, 'secret.txt')
    writeFileSync(outsideFile, 'TOP_SECRET', 'utf8')
    const { mkdirSync } = await import('node:fs')
    mkdirSync(siteDir)
    writeFileSync(join(siteDir, 'index.html'), '<h1>ok</h1>', 'utf8')
    try {
      symlinkSync(outsideFile, join(siteDir, 'leak.txt'))
    } catch {
      return
    }
    const site = new StaticSite(siteDir)
    const server = createServer((req, res) =>
      site.serve(req, res, new URL(req.url!, 'http://x').pathname, {})
    )
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const addr = server.address() as { port: number }
      const res = await fetch(`http://127.0.0.1:${addr.port}/leak.txt`)
      expect(res.status).toBe(404)
      expect(await res.text()).not.toContain('TOP_SECRET')
    } finally {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('UserStore.freezeAndEvict 超时后自动解除冻结，避免访客被永久锁定', async () => {
    const catalogPath = join(root, 'catalog.sqlite')
    const usersDir = join(root, 'users')
    mkdirSync(usersDir, { recursive: true })
    const initDb = new DatabaseService(catalogPath, root, join(root, 'backups'))
    initDb.close()
    const catalogDb = new DatabaseSync(catalogPath, { readOnly: true })
    const store = new UserStore({
      usersDir,
      catalogPath,
      catalogDb,
      catalogFingerprint: 'fp-test',
      createServices: () =>
        ({
          vaults: {},
          ai: { dispose: () => {} },
          study: {},
          agent: {}
        }) as unknown as UserServices
    })
    try {
      store.acquire('guest-timeout')
      const freezePromise = store.freezeAndEvict('guest-timeout', 30)
      // 冻结期间拒绝新请求
      expect(() => store.acquire('guest-timeout')).toThrow(/合并/)
      // 等待超时报错后，冻结状态必须已清除
      await expect(freezePromise).rejects.toThrow(/超时/)
      store.release('guest-timeout')
      const reopened = store.acquire('guest-timeout')
      expect(reopened.userId).toBe('guest-timeout')
      store.release('guest-timeout')
    } finally {
      store.closeAll()
      catalogDb.close()
    }
  })
})
