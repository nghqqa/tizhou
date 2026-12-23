import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DatabaseService } from '../src/main/services/database'
import { runInTransaction } from '../src/main/services/db/mappers'
import { findSimilarQuestions, getQuestionFacets } from '../src/main/services/db/question-repo'
import { saveAiConversation } from '../src/main/services/db/system-repo'
import { saveDraft } from '../src/main/services/db/study-repo'
import { completePlanItem, savePlan } from '../src/main/services/db/analytics-repo'
import type { Question } from '../src/shared/contracts'

describe('Phase 5 数据库性能与一致性回归', () => {
  let root: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'tizhou-phase5-'))
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('runInTransaction 支持嵌套 SAVEPOINT 且内层异常仅回滚内层', () => {
    const database = new DatabaseService(join(root, 'sp.sqlite'), root, join(root, 'bak'))
    try {
      runInTransaction(database.userDb, () => {
        database.setMeta('outer', 'ok')
        expect(() =>
          runInTransaction(database.userDb, () => {
            database.setMeta('inner', 'bad')
            throw new Error('inner fail')
          })
        ).toThrow('inner fail')
        database.setMeta('after', 'ok')
      })
      expect(database.getMeta('outer')).toBe('ok')
      expect(database.getMeta('inner')).toBeUndefined()
      expect(database.getMeta('after')).toBe('ok')
    } finally {
      database.close()
    }
  })

  it('补齐 5 个缺失索引并支持载荷字节上限校验', () => {
    const database = new DatabaseService(join(root, 'idx.sqlite'), root, join(root, 'bak'))
    try {
      const names = (
        database.userDb
          .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
          .all() as Array<{
          name: string
        }>
      ).map((r) => r.name)
      expect(names).toContain('idx_attempts_session')
      expect(names).toContain('idx_learning_sessions_kind_time')
      expect(names).toContain('idx_learning_plans_status_updated')
      expect(names).toContain('idx_constructed_attempts_prompt_time')
      expect(names).toContain('idx_ai_training_attempts_created')

      expect(() =>
        saveDraft(database.userDb, {
          id: 'd1',
          promptId: 'p1',
          title: 't',
          content: 'a'.repeat(257 * 1024)
        })
      ).toThrow(/256 KB/)

      expect(() =>
        saveAiConversation(database.userDb, {
          title: 'big',
          messages: [{ role: 'user', content: 'x'.repeat(1025 * 1024) }]
        })
      ).toThrow(/1 MB/)
    } finally {
      database.close()
    }
  })

  it('findSimilarQuestions 轻量投影打分后按 top-K 回查完整题目且顺序稳定', () => {
    const database = new DatabaseService(join(root, 'sim.sqlite'), root, join(root, 'bak'))
    try {
      const nowIso = new Date().toISOString()
      const vault = {
        id: 'v1',
        name: '测试库',
        path: root,
        connectedAt: nowIso,
        lastIndexedAt: nowIso,
        questionCount: 3,
        documentCount: 0,
        warnings: [],
        isBuiltin: false
      }
      database.upsertVault(vault)
      const makeQ = (id: string, category: string, tags: string[], diff: 1 | 2 | 3): Question => ({
        id,
        subject: 'xingce',
        category,
        type: 'single',
        stem: `题干 ${id}`,
        options: [
          { key: 'A', text: '1' },
          { key: 'B', text: '2' }
        ],
        answer: ['A'],
        explanation: '解析',
        difficulty: diff,
        source: '测试',
        tags,
        contentHash: id
      })
      const q1 = makeQ('q1', '资料分析', ['增长率', '基期'], 2)
      const q2 = makeQ('q2', '资料分析', ['增长率', '基期'], 2)
      const q3 = makeQ('q3', '言语理解', ['主旨'], 3)
      database.replaceVaultContent(vault, [q1, q2, q3], [])

      const similar = findSimilarQuestions(database.catalogDb, 'q1', 2)
      expect(similar.map((q) => q.id)).toEqual(['q2'])
      expect(similar[0]?.stem).toBe('题干 q2')

      const facets = getQuestionFacets(database.catalogDb, {
        facets: new Map(),
        shenlunQuality: null,
        poolDerived: null
      })
      expect(facets.years).toEqual([])

      savePlan(database.userDb, {
        id: 'plan-1',
        title: '测试计划',
        startDate: nowIso,
        durationDays: 1,
        dailyMinutes: 30,
        focus: ['资料分析'],
        status: 'active',
        createdAt: nowIso,
        items: [
          {
            id: 'item-1',
            day: 1,
            title: '练习：资料分析',
            type: 'official_practice',
            target: 2,
            completed: 0,
            done: false
          }
        ]
      })
      const updated = completePlanItem(database.userDb, 'plan-1', 'item-1', 2)
      expect(updated.status).toBe('completed')
    } finally {
      database.close()
    }
  })
})
