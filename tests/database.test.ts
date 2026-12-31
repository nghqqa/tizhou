import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DatabaseService } from '../src/main/services/database'
import { VaultService } from '../src/main/services/vault'
import {
  expandRegionAliases,
  extractRegionFromText,
  normalizeRegionName
} from '../src/shared/region'

describe('DatabaseService learning loop', () => {
  let directory: string
  let database: DatabaseService

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'tizhou-database-'))
    database = new DatabaseService(
      join(directory, 'workbench.sqlite'),
      directory,
      join(directory, 'backups')
    )
    new VaultService(database).ensureBuiltinVault()
  })

  afterEach(() => {
    database.close()
    rmSync(directory, { recursive: true, force: true })
  })

  it('seeds the self-authored starter vault', () => {
    const vault = database.getActiveVault()
    expect(vault?.isBuiltin).toBe(true)
    expect(vault?.questionCount).toBe(8)
    expect(database.listQuestions()).toHaveLength(8)
    expect(database.listDocuments({})).toHaveLength(4)
  })

  it('records wrong answers and masters an item after two consecutive correct reviews', () => {
    const wrong = database.submitAttempt({
      questionId: 'builtin-language-001',
      answer: ['A'],
      durationSeconds: 12,
      mode: 'practice',
      wrongCause: '审题偏差'
    })
    expect(wrong.correct).toBe(false)
    expect(wrong.nextReviewAt).toBeTruthy()

    const firstReview = database.submitAttempt({
      questionId: 'builtin-language-001',
      answer: ['C'],
      durationSeconds: 8,
      mode: 'review'
    })
    expect(firstReview.correct).toBe(true)
    expect(firstReview.mastered).toBe(false)

    const secondReview = database.submitAttempt({
      questionId: 'builtin-language-001',
      answer: ['C'],
      durationSeconds: 7,
      mode: 'review'
    })
    expect(secondReview.mastered).toBe(true)
    expect(database.getDashboard().masteredQuestions).toBe(1)
  })

  it('finishes an exam atomically and adds every question to attempts', () => {
    const questions = database.listQuestions({ subject: 'xingce', limit: 2 })
    const exam = database.createExam(
      { title: '测试模考', subject: 'xingce', durationMinutes: 30, questionCount: 2 },
      questions
    )
    for (const question of questions) {
      database.saveExamAnswer(exam.id, {
        questionId: question.id,
        answer: question.answer,
        durationSeconds: 10
      })
    }
    const finished = database.finishExam(exam.id)
    expect(finished.status).toBe('finished')
    expect(finished.correctCount).toBe(2)
    expect(finished.score).toBe(100)
    expect(database.getReport('all').totalAttempts).toBe(2)
  })

  it('creates a restorable database backup', () => {
    const backup = database.createBackup('manual')
    expect(backup.size).toBeGreaterThan(0)
    expect(database.listBackups()).toHaveLength(1)
  })

  it('defaults backupRetention to 5 and skips identical automatic backups', async () => {
    expect(database.getAppSettings().backupRetention).toBe(5)
    const first = database.createAutomaticBackupIfChanged()
    expect(first).toBeDefined()
    expect(database.createAutomaticBackupIfChanged()).toBeUndefined()
    expect(database.listBackups()).toHaveLength(1)

    await new Promise((r) => setTimeout(r, 15))
    database.saveAppSettings({ dailyTarget: 42 })
    const second = database.createAutomaticBackupIfChanged()
    expect(second).toBeDefined()
    expect(database.listBackups()).toHaveLength(2)
  })

  it('rejects a tampered backup before closing the live database', () => {
    mkdirSync(database.backupDirectory, { recursive: true })
    const invalid = join(database.backupDirectory, 'workbench-manual-invalid.sqlite')
    writeFileSync(invalid, 'not a sqlite database', 'utf8')

    expect(() => database.restoreBackup(invalid)).toThrow(/备份验证失败/)
    expect(database.getActiveVault()?.questionCount).toBe(8)
  })

  it('persists practice progress, snapshots and uncertain flags for resume', () => {
    const questions = database.listQuestions({ subject: 'xingce', limit: 3 })
    const session = database.createPracticeSession(
      { mode: 'adaptive', count: 3, feedbackMode: 'summary' },
      questions
    )
    database.updatePracticeSession(session.id, {
      currentIndex: 1,
      uncertainIds: [questions[1]!.id, 'not-in-session']
    })

    const resumed = database.getActivePracticeSession('practice')
    expect(resumed?.feedbackMode).toBe('summary')
    expect(resumed?.currentIndex).toBe(1)
    expect(resumed?.uncertainIds).toEqual([questions[1]!.id])
    expect(resumed?.questionSnapshots[questions[0]!.id]?.stem).toBe(questions[0]!.stem)
  })

  it('grades an active exam from its immutable question snapshot', () => {
    const questions = database.listQuestions({ subject: 'xingce', limit: 2 })
    const original = questions[0]!
    const exam = database.createExam(
      { title: '快照模考', subject: 'xingce', durationMinutes: 30, questionCount: 2 },
      questions
    )
    database.saveExamAnswer(exam.id, {
      questionId: original.id,
      answer: original.answer,
      durationSeconds: 8
    })
    const vault = database.getActiveVault()!
    const updated = database
      .listQuestions()
      .map((question) =>
        question.id === original.id
          ? { ...question, answer: ['H'], contentHash: `${question.contentHash}-updated` }
          : question
      )
    database.replaceVaultContent(vault, updated, database.listDocuments({}))

    const finished = database.finishExam(exam.id)
    expect(finished.correctCount).toBe(1)
    expect(finished.questionSnapshots[original.id]?.answer).toEqual(original.answer)
  })

  it('creates and restores an index snapshot after content changes', () => {
    const vault = database.getActiveVault()!
    const original = database.listQuestions()[0]!
    const changedQuestions = database.listQuestions().map((question) =>
      question.id === original.id
        ? {
            ...question,
            stem: `${question.stem}（修订）`,
            contentHash: `${question.contentHash}-revision`
          }
        : question
    )
    database.replaceVaultContent(vault, changedQuestions, database.listDocuments({}))
    const snapshot = database.listVaultSnapshots(vault.id)[0]
    expect(snapshot).toBeTruthy()

    database.rollbackVaultSnapshot(snapshot!.id)
    expect(database.getQuestion(original.id)?.stem).toBe(original.stem)
  })

  it('clears learning evidence while preserving settings and vault content', () => {
    const question = database.listQuestions()[0]!
    database.saveAppSettings({ dailyTarget: 77 })
    database.submitAttempt({
      questionId: question.id,
      answer: [],
      durationSeconds: 9,
      mode: 'practice'
    })
    database.setFavorite(question.id, true)
    database.saveNote(question.id, '保留前的笔记')

    database.resetLearningData()

    expect(database.getReport('all').totalAttempts).toBe(0)
    expect(database.listQuestions()).toHaveLength(8)
    expect(database.getAppSettings().dailyTarget).toBe(77)
    expect(database.listQuestions({ onlyFavorite: true })).toHaveLength(0)
    expect(database.getNote(question.id)).toBe('')
  })

  it('preserves user state when the active vault is reindexed', () => {
    database.submitAttempt({
      questionId: 'builtin-logic-001',
      answer: ['B'],
      durationSeconds: 15,
      mode: 'practice'
    })
    database.setFavorite('builtin-logic-001', true)
    database.saveNote('builtin-logic-001', '检查逆否命题')

    new VaultService(database).reindex()

    expect(database.getDashboard().wrongQuestions).toBe(1)
    expect(database.listQuestions({ onlyFavorite: true }).map((question) => question.id)).toContain(
      'builtin-logic-001'
    )
    expect(database.getNote('builtin-logic-001')).toBe('检查逆否命题')
  })
})

describe('DatabaseService local-date statistics and exam edge cases', () => {
  let directory: string
  let database: DatabaseService

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'tizhou-database-local-'))
    database = new DatabaseService(
      join(directory, 'workbench.sqlite'),
      directory,
      join(directory, 'backups')
    )
    new VaultService(database).ensureBuiltinVault()
  })

  afterEach(() => {
    database.close()
    rmSync(directory, { recursive: true, force: true })
  })

  /** 本地日期键：与 DashboardPage buildCalendar 同构（本地年月日，非 UTC） */
  function localDateKey(date: Date): string {
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(
      date.getDate()
    ).padStart(2, '0')}`
  }

  function insertAttempt(id: string, questionId: string, createdAt: string, correct = 1): void {
    const db = (
      database as unknown as {
        db: { prepare: (sql: string) => { run: (...v: unknown[]) => unknown } }
      }
    ).db
    db.prepare(
      `INSERT INTO attempts(
        id, question_id, answer_json, correct, duration_seconds, mode, session_id,
        wrong_cause, question_snapshot_json, content_hash, created_at
      ) VALUES (?, ?, '["A"]', ?, 10, 'practice', NULL, NULL, '{}', 'x', ?)`
    ).run(id, questionId, correct, createdAt)
  }

  it('北京时间 00:00~08:00 的作答计入本地今天（UTC 日期仍是昨天）', () => {
    const questionId = database.listQuestions()[0]!.id
    const today = new Date()
    // 本地今天 00:30（东八区 → UTC 是昨天 16:30，UTC 日期切片是昨天）
    const localAfterMidnight = new Date(today)
    localAfterMidnight.setHours(0, 30, 0, 0)
    insertAttempt('att-early', questionId, localAfterMidnight.toISOString())

    const dashboard = database.getDashboard()
    expect(dashboard.todayAttempts).toBe(1)
    const todayKey = localDateKey(today)
    expect(dashboard.activity.map((item) => item.date)).toContain(todayKey)

    // 昨天本地 23:30（UTC 日期可能已是今天）必须归入昨天
    const yesterdayLate = new Date(today)
    yesterdayLate.setDate(yesterdayLate.getDate() - 1)
    yesterdayLate.setHours(23, 30, 0, 0)
    insertAttempt('att-late', questionId, yesterdayLate.toISOString())
    const refreshed = database.getDashboard()
    const byDate = new Map(refreshed.activity.map((item) => [item.date, item.attempts]))
    expect(byDate.get(todayKey)).toBe(1)
    const yesterdayKey = localDateKey(yesterdayLate)
    expect(byDate.get(yesterdayKey)).toBe(1)
    expect(refreshed.studyStreak).toBeGreaterThanOrEqual(2)
  })

  it('getReport dailyStats 按本地日期切片', () => {
    const questionId = database.listQuestions()[0]!.id
    const today = new Date()
    const localAfterMidnight = new Date(today)
    localAfterMidnight.setHours(1, 0, 0, 0)
    insertAttempt('att-report', questionId, localAfterMidnight.toISOString(), 0)
    const report = database.getReport('7d')
    expect(report.dailyStats.map((item) => item.date)).toContain(localDateKey(today))
  })

  it('listPapers 过滤题量不足 30 的试卷', () => {
    const vaultId = database.getActiveVault()!.id
    const db = (
      database as unknown as {
        db: { prepare: (sql: string) => { run: (...v: unknown[]) => unknown } }
      }
    ).db
    const insert = (id: string, paper: string, count: number): void => {
      for (let index = 0; index < count; index += 1) {
        db.prepare(
          `INSERT INTO questions(
            id, vault_id, subject, category, type, stem, options_json, answer_json, explanation,
            difficulty, source, year, tags_json, content_hash, indexed_at, papers_json
          ) VALUES (?, ?, 'xingce', '言语理解', 'single', '题干', '[]', '["A"]', '解析',
            3, '本地资料/测试', 2024, '[]', 'hash-${id}-${index}', '2024-01-01', ?)`
        ).run(`${id}-${index}`, vaultId, JSON.stringify([{ paper, order: index + 1 }]))
      }
    }
    insert('big', '2024年国考行测', 35)
    insert('small', '2024年某省联考残卷', 12)
    const papers = database.listPapers()
    const names = papers.map((item) => item.paper)
    expect(names).toContain('2024年国考行测')
    expect(names).not.toContain('2024年某省联考残卷')
  })

  it('listQuestionsByPaper 按 papers 复现记录取整卷并按卷内题号排序', () => {
    const vaultId = database.getActiveVault()!.id
    const db = (
      database as unknown as {
        db: { prepare: (sql: string) => { run: (...v: unknown[]) => unknown } }
      }
    ).db
    const rows: Array<[string, number]> = [
      ['paper-q3', 3],
      ['paper-q1', 1],
      ['paper-q2', 2]
    ]
    for (const [id, order] of rows) {
      db.prepare(
        `INSERT INTO questions(
          id, vault_id, subject, category, type, stem, options_json, answer_json, explanation,
          difficulty, source, tags_json, content_hash, indexed_at, papers_json
        ) VALUES (?, ?, 'xingce', '判断推理', 'single', ?, '[]', '["B"]', '解析',
          3, '本地资料/整卷', '[]', 'hash-${id}', '2024-01-01', ?)`
      ).run(id, vaultId, `题干 ${order}`, JSON.stringify([{ paper: '2023年国考行测', order }]))
    }
    const ordered = database.listQuestionsByPaper('2023年国考行测')
    expect(ordered.map((question) => question.id)).toEqual(['paper-q1', 'paper-q2', 'paper-q3'])
    expect(database.listQuestionsByPaper('不存在的卷')).toHaveLength(0)
  })

  it('finishExam 对快照中已删除的题目不再写 wrong_questions（外键兜底），交卷不中断', () => {
    const questions = database.listQuestions({ subject: 'xingce', limit: 3 })
    const exam = database.createExam(
      {
        title: '外键兜底模考',
        subject: 'xingce',
        durationMinutes: 30,
        questionCount: questions.length
      },
      questions
    )
    for (const question of questions)
      database.saveExamAnswer(exam.id, { questionId: question.id, answer: [], durationSeconds: 1 })
    // 中途重索引题库：快照题目已不在 questions 表
    const db = (
      database as unknown as {
        db: { prepare: (sql: string) => { run: (...v: unknown[]) => unknown } }
      }
    ).db
    db.prepare('DELETE FROM questions WHERE id = ?').run(questions[0]!.id)

    const finished = database.finishExam(exam.id)
    expect(finished.status).toBe('finished')
    expect(finished.score).toBeDefined()
    // attempts 照常落盘（无外键），wrong_questions 只对仍存在的题目登记
    const attempts = (
      database as unknown as {
        db: { prepare: (sql: string) => { all: () => Array<{ id: unknown }> } }
      }
    ).db
      .prepare('SELECT id FROM attempts')
      .all()
    expect(attempts).toHaveLength(questions.length)
  })

  it('isFavorite 反映收藏状态', () => {
    const questionId = database.listQuestions()[0]!.id
    expect(database.isFavorite(questionId)).toBe(false)
    database.setFavorite(questionId, true)
    expect(database.isFavorite(questionId)).toBe(true)
    database.setFavorite(questionId, false)
    expect(database.isFavorite(questionId)).toBe(false)
  })

  it('localDateKeyOf 把 UTC ISO 时间转本地日期键（跨零点备份去重口径）', async () => {
    const { localDateKeyOf } = await import('../src/main/services/database')
    // 本地今天 00:30（东八区 → UTC 是昨天 16:30，UTC 日期切片仍是昨天）
    const today = new Date()
    const localAfterMidnight = new Date(today)
    localAfterMidnight.setHours(0, 30, 0, 0)
    expect(localDateKeyOf(localAfterMidnight.toISOString())).toBe(localDateKey(today))
    // UTC 字符串与 Date 实例同结果
    expect(localDateKeyOf(localAfterMidnight)).toBe(localDateKey(today))
    // 本地昨天 23:30（UTC 日期可能已是今天）必须归入昨天
    const yesterdayLate = new Date(today)
    yesterdayLate.setDate(yesterdayLate.getDate() - 1)
    yesterdayLate.setHours(23, 30, 0, 0)
    expect(localDateKeyOf(yesterdayLate.toISOString())).toBe(localDateKey(yesterdayLate))
    // 主进程启动去重谓词：当天创建的备份（birthtime 为 UTC ISO）必须命中今天
    const backup = database.createBackup('automatic')
    const listed = database.listBackups()
    expect(listed.some((item) => localDateKeyOf(item.createdAt) === localDateKey(new Date()))).toBe(
      true
    )
    expect(localDateKeyOf(backup.createdAt)).toBe(localDateKey(new Date()))
    // 非法输入返回空串而不是抛错（防御脏数据）
    expect(localDateKeyOf('not-a-date')).toBe('')
  })

  it('listConstructedAttempts 支持按题号与时间范围查询并跳过损坏 JSON', () => {
    const nowIso = new Date().toISOString()
    const oldIso = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000).toISOString()
    const evalA = {
      id: 'eval-a',
      promptId: 'prompt-1',
      score: 88,
      dimensions: [{ name: '要点覆盖', score: 90, comment: '较全' }],
      summary: '结构清晰',
      suggestions: ['补足数据'],
      createdAt: nowIso,
      provider: 'local-rule'
    }
    const evalB = {
      id: 'eval-b',
      promptId: 'prompt-2',
      score: 72,
      dimensions: [{ name: '要点覆盖', score: 72, comment: '一般' }],
      summary: '要点略少',
      suggestions: ['多提炼材料'],
      createdAt: oldIso,
      provider: 'local-rule'
    }
    database.saveConstructedAttempt({
      id: 'eval-b',
      promptId: 'prompt-2',
      title: '旧申论题',
      content: '旧作答内容',
      evaluation: evalB,
      createdAt: oldIso
    })
    database.saveConstructedAttempt({
      id: 'eval-a',
      promptId: 'prompt-1',
      title: '绿色工厂归纳概括',
      content: '一、环境绿；二、能源绿。',
      evaluation: evalA,
      createdAt: nowIso
    })
    // 写入一条损坏 JSON 记录，查询应跳过而不崩溃
    const db = (
      database as unknown as {
        db: { prepare: (sql: string) => { run: (...v: unknown[]) => unknown } }
      }
    ).db
    db.prepare(
      'INSERT INTO constructed_attempts(id, prompt_id, title, content, evaluation_json, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    ).run('eval-bad', 'prompt-1', '坏记录', '内容', '{broken-json', nowIso)

    const all = database.listConstructedAttempts()
    expect(all.map((item) => item.id)).toEqual(['eval-a', 'eval-b'])
    const byPrompt = database.listConstructedAttempts({ promptId: 'prompt-1' })
    expect(byPrompt).toHaveLength(1)
    expect(byPrompt[0]!.evaluation.score).toBe(88)
    const recent30d = database.listConstructedAttempts({ range: '30d' })
    expect(recent30d.map((item) => item.id)).toEqual(['eval-a'])
  })

  it('getReport.essaySummary 按全量范围聚合申论统计，不受 100 条明细上限截断', () => {
    const nowIso = new Date().toISOString()
    const oldIso = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000).toISOString()
    // 写入 105 条近 30 天记录（超过学习报告明细列表的 limit: 100），覆盖 5 道题，分数 60..90 分布
    let scoreSum = 0
    for (let index = 0; index < 105; index += 1) {
      const score = index === 0 ? 96 : 60 + (index % 20)
      scoreSum += score
      const promptId = `essay-p-${index % 5}`
      database.saveConstructedAttempt({
        id: `essay-eval-${index}`,
        promptId,
        title: `申论题 ${index % 5}`,
        content: `第 ${index} 次作答内容`,
        evaluation: {
          id: `essay-eval-${index}`,
          promptId,
          score,
          dimensions: [{ name: '要点覆盖', score, comment: 'ok' }],
          summary: 'ok',
          suggestions: [],
          createdAt: nowIso,
          provider: 'local-rule'
        },
        createdAt: nowIso
      })
    }
    // 写入 1 条 45 天前的记录与 1 条损坏 JSON
    database.saveConstructedAttempt({
      id: 'essay-eval-old',
      promptId: 'essay-p-old',
      title: '旧申论题',
      content: '旧作答',
      evaluation: {
        id: 'essay-eval-old',
        promptId: 'essay-p-old',
        score: 99,
        dimensions: [{ name: '要点覆盖', score: 99, comment: 'ok' }],
        summary: 'ok',
        suggestions: [],
        createdAt: oldIso,
        provider: 'local-rule'
      },
      createdAt: oldIso
    })
    const db = (
      database as unknown as {
        db: { prepare: (sql: string) => { run: (...v: unknown[]) => unknown } }
      }
    ).db
    db.prepare(
      'INSERT INTO constructed_attempts(id, prompt_id, title, content, evaluation_json, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    ).run('essay-eval-corrupt', 'essay-p-0', '坏记录', '内容', '{broken', nowIso)

    // 明细接口按 limit=100 截断，但报告汇总统计应精确覆盖全部 105 条有效记录
    expect(database.listConstructedAttempts({ range: '30d', limit: 100 })).toHaveLength(100)
    const report30d = database.getReport('30d')
    expect(report30d.essaySummary).toEqual({
      count: 105,
      uniquePrompts: 5,
      average: Math.round(scoreSum / 105),
      best: 96
    })
    const reportAll = database.getReport('all')
    expect(reportAll.essaySummary).toEqual({
      count: 106,
      uniquePrompts: 6,
      average: Math.round((scoreSum + 99) / 106),
      best: 99
    })
  })

  it('uiScale 持久化并在 85-150 范围内边界钳制，listQuestionsForPool 默认全量返回', () => {
    expect(database.getAppSettings().uiScale).toBe(100)
    expect(database.saveAppSettings({ uiScale: 120 }).uiScale).toBe(120)
    expect(database.getAppSettings().uiScale).toBe(120)
    expect(database.saveAppSettings({ uiScale: 40 }).uiScale).toBe(85)
    expect(database.saveAppSettings({ uiScale: 260 }).uiScale).toBe(150)
    expect(database.saveAppSettings({ uiScale: Number.NaN }).uiScale).toBe(100)

    expect(database.listQuestionsForPool()).toHaveLength(8)
    expect(database.listQuestionsForPool({ limit: 3 })).toHaveLength(3)
  })

  it('autoCheckUpdates 默认开启并支持开关持久化，skippedUpdateVersion 规范化存储', () => {
    const defaults = database.getAppSettings()
    expect(defaults.autoCheckUpdates).toBe(true)
    expect(defaults.skippedUpdateVersion).toBe('')

    expect(database.saveAppSettings({ autoCheckUpdates: false }).autoCheckUpdates).toBe(false)
    expect(database.getAppSettings().autoCheckUpdates).toBe(false)

    // 非布尔脏值回退默认值
    expect(
      database.saveAppSettings({ autoCheckUpdates: 'bad' as unknown as boolean }).autoCheckUpdates
    ).toBe(true)

    expect(
      database.saveAppSettings({ skippedUpdateVersion: ' v1.0.59 ' }).skippedUpdateVersion
    ).toBe('1.0.59')
    expect(database.getAppSettings().skippedUpdateVersion).toBe('1.0.59')
    expect(database.saveAppSettings({ skippedUpdateVersion: '' }).skippedUpdateVersion).toBe('')
  })

  it('onlyUnattempted 过滤掉已有作答记录的题目', () => {
    const first = database.listQuestions()[0]!
    expect(database.listQuestions({ onlyUnattempted: true })).toHaveLength(8)
    database.submitAttempt({
      questionId: first.id,
      answer: first.answer,
      durationSeconds: 12,
      mode: 'practice'
    })
    const remaining = database.listQuestions({ onlyUnattempted: true })
    expect(remaining).toHaveLength(7)
    expect(remaining.some((item) => item.id === first.id)).toBe(false)
    expect(database.listQuestionsForPool({ onlyUnattempted: true })).toHaveLength(7)
  })

  it('listQuestionLibrary 支持错题本/收藏夹/笔记库全景查询与多维过滤，examGoal 设置合法校验', () => {
    const [q1, q2, q3] = database.listQuestions()
    // q1 答错带错因，q2 收藏，q3 写笔记
    database.submitAttempt({
      questionId: q1!.id,
      answer: ['Z'],
      durationSeconds: 20,
      mode: 'practice',
      wrongCause: '审题失误'
    })
    database.setFavorite(q2!.id, true)
    database.saveNote(q3!.id, '关键口诀：逆否等价')

    const wrongAll = database.listQuestionLibrary({ tab: 'wrong' })
    expect(wrongAll.map((item) => item.question.id)).toEqual([q1!.id])
    expect(wrongAll[0]!.lastWrongCause).toBe('审题失误')
    expect(database.listQuestionLibrary({ tab: 'wrong', wrongCause: '审题失误' })).toHaveLength(1)
    expect(database.listQuestionLibrary({ tab: 'wrong', wrongCause: '计算粗心' })).toHaveLength(0)

    const favs = database.listQuestionLibrary({ tab: 'favorite' })
    expect(favs.map((item) => item.question.id)).toEqual([q2!.id])
    expect(favs[0]!.favorite).toBe(true)

    const notes = database.listQuestionLibrary({ tab: 'notes', query: '逆否等价' })
    expect(notes.map((item) => item.question.id)).toEqual([q3!.id])
    expect(notes[0]!.note).toBe('关键口诀：逆否等价')

    // LIKE 通配符按字面量匹配，不把 % 当作全量通配
    expect(database.listQuestionLibrary({ tab: 'notes', query: '100%' })).toHaveLength(0)
    // limit 为 NaN 时回退默认值且非法 tab 显式抛错
    expect(database.listQuestionLibrary({ tab: 'notes', limit: Number.NaN })).toHaveLength(1)
    expect(() => database.listQuestionLibrary({ tab: 'invalid' as 'wrong' })).toThrow(
      '不支持的题单类型'
    )

    // 目标考试名称与日期校验（含非法日历日期拦截）
    const saved = database.saveAppSettings({
      examGoalName: '  2027 国考  ',
      examGoalDate: '2026-12-01'
    })
    expect(saved.examGoalName).toBe('2027 国考')
    expect(saved.examGoalDate).toBe('2026-12-01')
    expect(database.saveAppSettings({ examGoalDate: 'bad-date' }).examGoalDate).toBe('')
    expect(database.saveAppSettings({ examGoalDate: '2026-02-31' }).examGoalDate).toBe('')
    expect(database.saveAppSettings({ examGoalDate: '2026-13-45' }).examGoalDate).toBe('')
  })

  it('getQuestionsByIds / getQuestionsUserMeta / setWrongQuestionCause 与 AI 会话持久化闭环', () => {
    const [q1, q2, q3] = database.listQuestions()
    // 保序去重，跳过不存在的 ID
    const byIds = database.getQuestionsByIds([q3!.id, 'not-exist', q1!.id, q3!.id])
    expect(byIds.map((q) => q.id)).toEqual([q3!.id, q1!.id])

    // 批量元数据 + 更新错因
    database.submitAttempt({
      questionId: q1!.id,
      answer: ['Z'],
      durationSeconds: 18,
      mode: 'exam'
    })
    database.setFavorite(q1!.id, true)
    database.saveNote(q1!.id, '模考复盘笔记')
    database.setWrongQuestionCause(q1!.id, '时间压力')
    // 再次答错且未填写新错因时，保留既有错因标注不被空值冲掉
    database.submitAttempt({
      questionId: q1!.id,
      answer: ['Z'],
      durationSeconds: 10,
      mode: 'practice'
    })

    const meta = database.getQuestionsUserMeta([q1!.id, q2!.id])
    expect(meta[q1!.id]).toEqual({
      favorite: true,
      note: '模考复盘笔记',
      wrongCause: '时间压力'
    })
    expect(meta[q2!.id]).toEqual({ favorite: false, note: '' })

    // AI 多会话持久化 CRUD 及 resetLearningData 清理
    const conv = database.saveAiConversation({
      title: '资料分析追问',
      questionId: q1!.id,
      messages: [
        { role: 'user', content: '为什么选 A？' },
        { role: 'assistant', content: '因为基期量公式...' }
      ]
    })
    expect(conv.id).toBeTruthy()
    const updated = database.saveAiConversation({
      id: conv.id,
      title: '资料分析追问',
      messages: [...conv.messages, { role: 'user', content: '能再给个速算吗？' }]
    })
    expect(updated.questionId).toBe(q1!.id)
    expect(updated.messages).toHaveLength(3)
    expect(database.listAiConversations()).toHaveLength(1)

    database.deleteAiConversation(conv.id)
    expect(database.listAiConversations()).toHaveLength(0)

    database.saveAiConversation({
      title: '待重置会话',
      messages: [{ role: 'user', content: 'hi' }]
    })
    expect(database.listAiConversations()).toHaveLength(1)
    database.resetLearningData()
    expect(database.listAiConversations()).toHaveLength(0)
  })

  it('地区提取、按地区级联 facets 与未标注地区过滤', async () => {
    const { extractRegionFromText, normalizeRegionName, UNLABELED_REGION_FILTER } =
      await import('../src/shared/region')
    expect(normalizeRegionName('江苏省')).toBe('江苏')
    expect(normalizeRegionName('北京市')).toBe('北京')
    expect(normalizeRegionName('2025国考')).toBe('国考')
    expect(extractRegionFromText('2024年广东省考申论（县级）')).toBe('广东')
    expect(extractRegionFromText('2024年国家公务员考试申论')).toBe('国考')
    expect(extractRegionFromText('普通练习卷')).toBeUndefined()

    const vaultId = database.getActiveVault()!.id
    const db = (
      database as unknown as {
        db: { prepare: (sql: string) => { run: (...v: unknown[]) => unknown } }
      }
    ).db
    const insertEssay = (id: string, region: string | null, paper: string | null): void => {
      db.prepare(
        `INSERT INTO questions(
          id, vault_id, subject, category, type, stem, options_json, answer_json, explanation,
          difficulty, source, year, region, paper, tags_json, content_hash, indexed_at
        ) VALUES (?, ?, 'shenlun', '归纳概括', 'essay', ?, '[]', '[]', '解析',
          3, '测试', 2024, ?, ?, '[]', 'hash-${id}', '2024-01-01')`
      ).run(id, vaultId, `题干-${id}`, region, paper)
    }
    insertEssay('e-js', '江苏', '2024年江苏省考申论A卷')
    insertEssay('e-gd', '广东', '2024年广东省考申论')
    insertEssay('e-none', null, '通用申论教材训练一')
    // 同义地区归并（「北京」与「北京市」在 facets 合并为「北京」并累加题量，查询时同时命中）
    insertEssay('e-bj1', '北京', '2024年北京市考申论')
    insertEssay('e-bj2', '北京市', '2023年北京市考申论')

    const allFacets = database.getQuestionFacets('shenlun')
    expect(allFacets.regions).toEqual(expect.arrayContaining(['江苏', '广东', '北京']))
    expect(allFacets.regions.filter((r) => r.startsWith('北京'))).toEqual(['北京'])
    expect(allFacets.regionCounts?.find((r) => r.region === '北京')?.count).toBe(2)
    expect(allFacets.papers).toEqual(
      expect.arrayContaining(['2024年江苏省考申论A卷', '2024年广东省考申论'])
    )

    // 按地区级联过滤 papers，同时保留 regions 列表供切换
    const jsFacets = database.getQuestionFacets('shenlun', '江苏')
    expect(jsFacets.regions).toEqual(expect.arrayContaining(['江苏', '广东']))
    expect(jsFacets.papers).toEqual(['2024年江苏省考申论A卷'])

    expect(database.listQuestions({ subject: 'shenlun', region: '广东' }).map((q) => q.id)).toEqual(
      ['e-gd']
    )
    const unlabeled = database.listQuestions({
      subject: 'shenlun',
      region: UNLABELED_REGION_FILTER
    })
    expect(unlabeled.some((q) => q.id === 'e-none')).toBe(true)
    expect(unlabeled.some((q) => q.id === 'e-js')).toBe(false)

    expect(database.listQuestions({ subject: 'shenlun', region: '北京' }).map((q) => q.id)).toEqual(
      expect.arrayContaining(['e-bj1', 'e-bj2'])
    )

    // 轻量摘要列表（不含 material）与一键整理地区标签 + defaultRegion 设置
    const summaries = database.listQuestionSummaries({ subject: 'shenlun', region: '北京' })
    expect(summaries).toHaveLength(2)
    expect('material' in summaries[0]!).toBe(false)
    expect(summaries[0]!.stemPreview).toContain('题干-')

    insertEssay('e-old', null, '2022年浙江省考申论')
    const normalized = database.normalizeActiveVaultRegions()
    expect(normalized.updated).toBeGreaterThanOrEqual(2) // e-bj2 ('北京市'->'北京') + e-old (null->'浙江')
    expect(database.getQuestion('e-bj2')?.region).toBe('北京')
    expect(database.getQuestion('e-old')?.region).toBe('浙江')

    expect(database.saveAppSettings({ defaultRegion: '浙江' }).defaultRegion).toBe('浙江')
  })

  it('supports multi-term AND search across shenlun material/paper/year/region and escapes LIKE wildcards', () => {
    const vaultId = database.getActiveVault()!.id
    const db = (
      database as unknown as {
        db: { prepare: (sql: string) => { run: (...args: unknown[]) => void } }
      }
    ).db

    db.prepare(
      `INSERT INTO questions (
        id, vault_id, subject, category, type, stem, options_json, answer_json, explanation,
        difficulty, source, year, region, paper, material, tags_json, content_hash, indexed_at
      ) VALUES (?, ?, 'shenlun', '归纳概括', 'essay', ?, '[]', '[]', ?,
        3, ?, ?, ?, ?, ?, ?, ?, '2024-01-01')`
    ).run(
      'sl-search-1',
      vaultId,
      '根据给定资料2，概括L市优化营商环境的主要做法。',
      '要点：审批提速与法治保障。',
      '本地资料/2024国考申论真题集.pdf',
      2024,
      '国考',
      '2024年国考副省级申论',
      '给定资料2：L市推进法治政府建设，打造市场化、法治化营商环境，政务服务实现一网通办。',
      JSON.stringify(['营商环境', '法治']),
      'hash-sl-search-1'
    )

    db.prepare(
      `INSERT INTO questions (
        id, vault_id, subject, category, type, stem, options_json, answer_json, explanation,
        difficulty, source, year, region, paper, material, tags_json, content_hash, indexed_at
      ) VALUES (?, ?, 'shenlun', '应用文', 'essay', ?, '[]', '[]', ?,
        3, ?, ?, ?, ?, ?, ?, ?, '2024-01-01')`
    ).run(
      'sl-search-2',
      vaultId,
      '起草一份关于青年人才返乡创业的倡议书，达成率提升 100%_指标。',
      '格式规范，号召力强。',
      '本地资料/2023浙江申论精讲.pdf',
      2023,
      '浙江',
      '2023年浙江省考申论A卷',
      '给定资料1：乡村数字经济与生态旅游融合发展。',
      JSON.stringify(['乡村振兴']),
      'hash-sl-search-2'
    )

    // 检索申论给定资料内容（题干未出现“一网通办”）
    expect(
      database
        .listQuestionSummaries({ subject: 'shenlun', type: 'essay', query: '一网通办' })
        .map((item) => item.id)
    ).toEqual(['sl-search-1'])

    // 空格分隔多词 AND 匹配（跨年份 + 地区 + 材料关键词，支持全角空格）
    expect(
      database
        .listQuestionSummaries({
          subject: 'shenlun',
          type: 'essay',
          query: '2024\u3000副省级 法治政府'
        })
        .map((item) => item.id)
    ).toEqual(['sl-search-1'])

    // 多词中有任一词不命中时不返回
    expect(
      database.listQuestionSummaries({
        subject: 'shenlun',
        type: 'essay',
        query: '2024 乡村振兴'
      })
    ).toEqual([])

    // LIKE 通配符 % 和 _ 按字面量转义，不误匹配其他题目
    expect(
      database
        .listQuestionSummaries({ subject: 'shenlun', type: 'essay', query: '100%_' })
        .map((item) => item.id)
    ).toEqual(['sl-search-2'])
    expect(
      database.listQuestionSummaries({ subject: 'shenlun', type: 'essay', query: '%' })
    ).toHaveLength(1)

    // 题单（收藏/笔记）同样支持多词 + 笔记内容 + 卷名联合检索
    database.setFavorite('sl-search-1', true)
    database.saveNote('sl-search-1', '重点复习一网通办案例')
    expect(
      database
        .listQuestionLibrary({ tab: 'favorite', query: '2024 重点复习' })
        .map((item) => item.question.id)
    ).toEqual(['sl-search-1'])

    // 知识文档检索支持跨标签与正文多词 AND 及 LIKE 通配符转义
    expect(database.listDocuments({ query: '作答方法 观点在前' }).map((doc) => doc.id)).toEqual([
      'builtin-doc-shenlun'
    ])
    expect(database.listDocuments({ query: '%' })).toEqual([])
    expect(database.listDocuments({ query: '___not_match_wildcard___' })).toEqual([])
  })

  it('老库缺少 region/paper 列时迁移不报错，且原卷抽题与 Dashboard 严格按科目和活动库隔离', async () => {
    const { DatabaseSync } = await import('node:sqlite')
    const legacyDir = mkdtempSync(join(tmpdir(), 'tizhou-legacy-db-'))
    const legacyDbPath = join(legacyDir, 'workbench.sqlite')
    const raw = new DatabaseSync(legacyDbPath)
    raw.exec(`
      CREATE TABLE questions (
        id TEXT PRIMARY KEY,
        vault_id TEXT NOT NULL,
        subject TEXT NOT NULL,
        category TEXT NOT NULL,
        type TEXT NOT NULL,
        stem TEXT NOT NULL,
        options_json TEXT NOT NULL,
        answer_json TEXT NOT NULL,
        explanation TEXT NOT NULL,
        difficulty INTEGER NOT NULL,
        tags_json TEXT NOT NULL,
        source TEXT NOT NULL,
        year INTEGER,
        file_path TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        indexed_at TEXT NOT NULL
      );
    `)
    raw.close()

    const legacySvc = new DatabaseService(legacyDbPath, legacyDir, join(legacyDir, 'backups'))
    try {
      expect(legacySvc.listQuestions()).toEqual([])
    } finally {
      legacySvc.close()
      rmSync(legacyDir, { recursive: true, force: true })
    }

    // 同名试卷中行测原卷查询不得混入申论大题
    const activeVault = database.getActiveVault()!
    database.replaceVaultContent(
      activeVault,
      [
        {
          id: 'paper-xc-1',
          subject: 'xingce',
          category: '常识判断',
          type: 'single',
          stem: '行测真题',
          options: [
            { key: 'A', text: '甲' },
            { key: 'B', text: '乙' }
          ],
          answer: ['A'],
          explanation: '解析',
          difficulty: 2,
          tags: [],
          source: '2025年国考',
          paper: '2025年国考同名卷',
          papers: [{ paper: '2025年国考同名卷', order: 1 }],
          filePath: join(activeVault.path, 'xc.md'),
          contentHash: 'h-xc-1'
        },
        {
          id: 'paper-sl-1',
          subject: 'shenlun',
          category: '归纳概括',
          type: 'essay',
          stem: '申论大题',
          options: [],
          answer: [],
          explanation: '解析',
          difficulty: 3,
          tags: [],
          source: '2025年国考',
          paper: '2025年国考同名卷',
          papers: [{ paper: '2025年国考同名卷', order: 2 }],
          filePath: join(activeVault.path, 'sl.md'),
          contentHash: 'h-sl-1'
        }
      ],
      [],
      false
    )
    const xingcePaper = database.listQuestionsByPaper('2025年国考同名卷')
    expect(xingcePaper.map((q) => q.id)).toEqual(['paper-xc-1'])
  })

  it('listCategories 按筛选条件统计、facets 年份随地区联动且 normalizeActiveVaultRegions 回填 papers_json', async () => {
    const { UNLABELED_REGION_FILTER } = await import('../src/shared/region')
    const vaultId = database.getActiveVault()!.id
    const db = (
      database as unknown as {
        db: { prepare: (sql: string) => { run: (...args: unknown[]) => void } }
      }
    ).db
    const insertQ = db.prepare(
      `INSERT INTO questions(
        id, vault_id, subject, category, type, stem, options_json, answer_json, explanation,
        difficulty, source, year, region, paper, papers_json, tags_json, content_hash, indexed_at
      ) VALUES (?, ?, 'xingce', ?, 'single', ?, ?, '["A"]', '解析',
        ?, '测试来源', ?, ?, ?, ?, '[]', ?, '2025-01-01')`
    )
    const opts = JSON.stringify([
      { key: 'A', text: '甲' },
      { key: 'B', text: '乙' }
    ])
    insertQ.run(
      'cat-gk-1',
      vaultId,
      '判断推理-图形推理',
      '国考专属图形推理独有词Alpha',
      opts,
      2,
      2025,
      '国考',
      '2025国考',
      null,
      'h-cat-gk-1'
    )
    insertQ.run(
      'cat-gk-2',
      vaultId,
      '判断推理',
      '国考逻辑判断Beta',
      opts,
      4,
      2024,
      '国考',
      '2024国考',
      null,
      'h-cat-gk-2'
    )
    insertQ.run(
      'cat-bj-1',
      vaultId,
      '言语理解与表达',
      '北京言语Gamma',
      opts,
      3,
      2023,
      '北京',
      '2023北京',
      null,
      'h-cat-bj-1'
    )
    insertQ.run(
      'cat-bj-2',
      vaultId,
      '言语理解与表达',
      '北京市言语Delta',
      opts,
      3,
      2022,
      '北京市',
      '2022北京',
      null,
      'h-cat-bj-2'
    )
    insertQ.run(
      'cat-none-paper',
      vaultId,
      '数量关系',
      '无地区数量Epsilon',
      opts,
      2,
      2021,
      null,
      null,
      JSON.stringify([{ paper: '2026年国家公务员录用考试《行测》（副省级）', order: 10 }]),
      'h-cat-none-paper'
    )
    insertQ.run(
      'cat-unlabeled-real',
      vaultId,
      '常识判断',
      '纯未标注常识Zeta',
      opts,
      1,
      2020,
      null,
      null,
      null,
      'h-cat-unlabeled-real'
    )

    expect(database.listCategories({ subject: 'xingce', region: '国考' })).toEqual(
      expect.arrayContaining([
        { name: '判断推理-图形推理', count: 1 },
        { name: '判断推理', count: 1 }
      ])
    )
    expect(database.listCategories({ subject: 'xingce', region: '国考' })).toHaveLength(2)

    expect(database.listCategories({ subject: 'xingce', region: '北京' })).toEqual([
      { name: '言语理解与表达', count: 2 }
    ])

    const unlabeledCats = database.listCategories({
      subject: 'xingce',
      region: UNLABELED_REGION_FILTER
    })
    expect(unlabeledCats.some((item) => item.name === '数量关系')).toBe(true)
    expect(unlabeledCats.some((item) => item.name === '判断推理-图形推理')).toBe(false)

    expect(database.listCategories({ subject: 'xingce', region: '国考', year: 2025 })).toEqual([
      { name: '判断推理-图形推理', count: 1 }
    ])
    expect(database.listCategories({ subject: 'xingce', paper: '2024国考' })).toEqual([
      { name: '判断推理', count: 1 }
    ])
    expect(database.listCategories({ subject: 'xingce', region: '国考', difficulty: 2 })).toEqual([
      { name: '判断推理-图形推理', count: 1 }
    ])
    expect(database.listCategories({ subject: 'xingce', region: '国考', query: 'Alpha' })).toEqual([
      { name: '判断推理-图形推理', count: 1 }
    ])

    database.setFavorite('cat-gk-1', true)
    expect(
      database.listCategories({ subject: 'xingce', region: '国考', onlyFavorite: true })
    ).toEqual([{ name: '判断推理-图形推理', count: 1 }])

    database.submitAttempt({
      questionId: 'cat-gk-1',
      answer: ['B'],
      durationSeconds: 5,
      mode: 'practice'
    })
    expect(database.listCategories({ subject: 'xingce', region: '国考', onlyWrong: true })).toEqual(
      [{ name: '判断推理-图形推理', count: 1 }]
    )
    expect(
      database.listCategories({ subject: 'xingce', region: '国考', onlyUnattempted: true })
    ).toEqual([{ name: '判断推理', count: 1 }])

    // facets 年份与试卷按地区级联
    expect(database.getQuestionFacets('xingce', '国考').years).toEqual([2025, 2024])
    expect(database.getQuestionFacets('xingce', '北京').years).toEqual([2023, 2022])

    // normalizeActiveVaultRegions 从 papers_json 回填 region 且规整 '北京市' -> '北京'
    const normalized = database.normalizeActiveVaultRegions()
    expect(normalized.updated).toBeGreaterThanOrEqual(2)
    expect(database.getQuestion('cat-bj-2')?.region).toBe('北京')
    expect(database.getQuestion('cat-none-paper')?.region).toBe('国考')
    expect(database.listCategories({ subject: 'xingce', region: '国考' })).toEqual(
      expect.arrayContaining([
        { name: '判断推理-图形推理', count: 1 },
        { name: '判断推理', count: 1 },
        { name: '数量关系', count: 1 }
      ])
    )
  })

  it('migrateDatabase 对存量库从 papers_json 自动回填缺失 region 且保持幂等', async () => {
    const { DatabaseSync } = await import('node:sqlite')
    const migDir = mkdtempSync(join(tmpdir(), 'tizhou-mig-region-'))
    const migDbPath = join(migDir, 'workbench.sqlite')
    const raw = new DatabaseSync(migDbPath)
    raw.exec(`
      CREATE TABLE app_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE vault_registry (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL UNIQUE,
        connected_at TEXT NOT NULL, last_indexed_at TEXT NOT NULL,
        question_count INTEGER NOT NULL DEFAULT 0, document_count INTEGER NOT NULL DEFAULT 0,
        warnings_json TEXT NOT NULL DEFAULT '[]', is_builtin INTEGER NOT NULL DEFAULT 0,
        active INTEGER NOT NULL DEFAULT 1
      );
      CREATE TABLE questions (
        id TEXT PRIMARY KEY, vault_id TEXT NOT NULL, subject TEXT NOT NULL, category TEXT NOT NULL,
        type TEXT NOT NULL, stem TEXT NOT NULL, options_json TEXT NOT NULL, answer_json TEXT NOT NULL,
        explanation TEXT NOT NULL, difficulty INTEGER NOT NULL, tags_json TEXT NOT NULL,
        source TEXT NOT NULL, year INTEGER, region TEXT, paper TEXT, papers_json TEXT,
        file_path TEXT NOT NULL, content_hash TEXT NOT NULL, indexed_at TEXT NOT NULL
      );
      INSERT INTO app_meta(key, value) VALUES ('schema_version', '1');
      INSERT INTO vault_registry(id, name, path, connected_at, last_indexed_at, question_count, active)
      VALUES ('v1', '测试库', 'C:\\\\vault', '2025-01-01', '2025-01-01', 2, 1);
      INSERT INTO questions(
        id, vault_id, subject, category, type, stem, options_json, answer_json, explanation,
        difficulty, tags_json, source, year, region, paper, papers_json, file_path, content_hash, indexed_at
      ) VALUES
      ('m-gk', 'v1', 'xingce', '判断推理-图形推理', 'single', '题1', '[]', '["A"]', '解析',
       2, '[]', '本地资料/OpenExam', 2025, NULL, NULL,
       '[{"paper":"2025年国家公务员录用考试《行测》（地市级）","order":81}]', 'q1.md', 'h1', '2025-01-01'),
      ('m-none', 'v1', 'xingce', '常识判断-时政', 'single', '题2', '[]', '["A"]', '解析',
       2, '[]', '本地资料/时政', 2026, NULL, NULL, NULL, 'q2.md', 'h2', '2025-01-01');
    `)
    raw.close()

    const svc1 = new DatabaseService(migDbPath, migDir, join(migDir, 'backups'))
    try {
      expect(svc1.getQuestion('m-gk')?.region).toBe('国考')
      expect(svc1.getQuestion('m-none')?.region).toBeUndefined()
    } finally {
      svc1.close()
    }

    // 幂等验证：写入一条新 region=NULL 行并重复打开库，确认迁移不会重复触发也不会报错
    const raw2 = new DatabaseSync(migDbPath)
    const flag = raw2
      .prepare("SELECT value FROM app_meta WHERE key = 'region_backfill_papers_v1'")
      .get() as { value: string } | undefined
    expect(flag?.value).toBe('1')
    raw2.prepare("UPDATE questions SET region = NULL WHERE id = 'm-gk'").run()
    raw2.close()

    const svc2 = new DatabaseService(migDbPath, migDir, join(migDir, 'backups'))
    try {
      expect(svc2.getQuestion('m-gk')?.region).toBeUndefined()
    } finally {
      svc2.close()
      rmSync(migDir, { recursive: true, force: true })
    }
  })
})

describe('shared/region 地区规范化、同义词展开与文本提取', () => {
  it.each([
    // 自治区全称归并为简称
    ['广西壮族自治区', '广西'],
    ['新疆维吾尔自治区', '新疆'],
    ['宁夏回族自治区', '宁夏'],
    ['内蒙古自治区', '内蒙古'],
    ['西藏自治区', '西藏'],
    ['广西自治区', '广西'],
    // 兵团作为独立考区保留规范名，同义写法归并
    ['新疆生产建设兵团', '新疆生产建设兵团'],
    ['新疆兵团', '新疆生产建设兵团'],
    ['兵团', '新疆生产建设兵团'],
    // 国考的非标准写法
    ['国家公务员考试', '国考'],
    ['国家公务员', '国考'],
    ['中央机关', '国考'],
    ['2025国考', '国考'],
    // 既有口径：省/市后缀
    ['江苏省', '江苏'],
    ['北京市', '北京'],
    ['深圳市', '深圳'],
    ['联考', '联考'],
    ['多省联考', '联考'],
    // 非地区标签原样保留（仅去首尾空白），不被硬拼后缀
    ['事业单位', '事业单位'],
    ['  事业单位 ', '事业单位'],
    ['   ', '']
  ])('normalizeRegionName(%j) 规整为 %j', (raw, expected) => {
    expect(normalizeRegionName(raw)).toBe(expected)
  })

  it.each([
    // 含具体省份时省份优先，国考词/联考词不得抢占
    ['国家公务员考试网-2024江苏省考', '江苏'],
    ['2025年多省联考（安徽卷）', '安徽'],
    ['2025年多省联考', '联考'],
    // 没有任何省份才判国考词
    ['2024年国家公务员考试申论', '国考'],
    ['2024年国考行测（副省级）', '国考'],
    ['2024年广东省考申论（县级）', '广东'],
    // 自治区全称与兵团：长词优先，不被「新疆」抢先命中
    ['2024年新疆维吾尔自治区公务员考试', '新疆'],
    ['2024年新疆生产建设兵团公务员考试', '新疆生产建设兵团'],
    ['2024年新疆兵团公务员考试', '新疆生产建设兵团'],
    ['2024年广西壮族自治区公务员考试', '广西'],
    ['普通练习卷', undefined],
    ['', undefined],
    [undefined, undefined]
  ])('extractRegionFromText(%j) 提取为 %j', (text, expected) => {
    expect(extractRegionFromText(text)).toBe(expected)
  })

  it('extractRegionFromText 按入参顺序取第一个能解析出地区的来源', () => {
    expect(extractRegionFromText(undefined, '', '2025年多省联考', '2024年江苏省考')).toBe('联考')
    expect(extractRegionFromText('通用卷', '2024年山东省考')).toBe('山东')
  })

  it('expandRegionAliases 与 normalizeRegionName 同源对称', () => {
    expect(expandRegionAliases('国考')).toEqual(
      expect.arrayContaining(['国考', '国家公务员', '中央机关', '国家公务员考试'])
    )
    expect(expandRegionAliases('广西')).toEqual(expect.arrayContaining(['广西', '广西壮族自治区']))
    expect(expandRegionAliases('新疆')).toEqual(
      expect.arrayContaining(['新疆', '新疆维吾尔自治区'])
    )
    expect(expandRegionAliases('新疆生产建设兵团')).toEqual(
      expect.arrayContaining(['新疆生产建设兵团', '新疆兵团', '兵团'])
    )
    expect(expandRegionAliases('北京')).toEqual(expect.arrayContaining(['北京', '北京市']))
    expect(expandRegionAliases('江苏')).toEqual(expect.arrayContaining(['江苏', '江苏省']))
    expect(expandRegionAliases('联考')).toEqual(expect.arrayContaining(['联考', '多省联考']))
    // 非地区标签不硬拼「省」
    expect(expandRegionAliases('事业单位')).toEqual(['事业单位'])
    expect(expandRegionAliases('   ')).toEqual([])

    // 任一历史同义写法：都能归并回规范名，且以它为筛选值与以规范名为筛选值展开出同一组写法
    const synonyms: Array<[string, string]> = [
      ['国考', '国家公务员考试'],
      ['国考', '国家公务员'],
      ['国考', '中央机关'],
      ['广西', '广西壮族自治区'],
      ['新疆', '新疆维吾尔自治区'],
      ['宁夏', '宁夏回族自治区'],
      ['内蒙古', '内蒙古自治区'],
      ['西藏', '西藏自治区'],
      ['新疆生产建设兵团', '新疆兵团'],
      ['新疆生产建设兵团', '兵团'],
      ['北京', '北京市'],
      ['江苏', '江苏省'],
      ['深圳', '深圳市'],
      ['联考', '多省联考']
    ]
    for (const [canonical, synonym] of synonyms) {
      expect(normalizeRegionName(synonym)).toBe(canonical)
      expect(expandRegionAliases(canonical)).toContain(synonym)
      expect(new Set(expandRegionAliases(synonym))).toEqual(new Set(expandRegionAliases(canonical)))
    }
  })
})

describe('地区回填去污染、事务回滚与联考地区串台', () => {
  let directory: string
  let database: DatabaseService

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'tizhou-database-region-'))
    database = new DatabaseService(
      join(directory, 'workbench.sqlite'),
      directory,
      join(directory, 'backups')
    )
    new VaultService(database).ensureBuiltinVault()
  })

  afterEach(() => {
    database.close()
    rmSync(directory, { recursive: true, force: true })
  })

  const rawDatabaseFor = (service: DatabaseService): DatabaseSync =>
    (service as unknown as { db: DatabaseSync }).db

  type SampleRow = {
    id: string
    subject?: 'xingce' | 'shenlun'
    region?: string | null
    paper?: string | null
    papers?: string | null
    source?: string
    filePath?: string | null
  }

  function insertQuestions(db: DatabaseSync, vaultId: string, rows: SampleRow[]): void {
    const insert = db.prepare(
      `INSERT INTO questions(
        id, vault_id, subject, category, type, stem, options_json, answer_json, explanation,
        difficulty, source, year, region, paper, papers_json, tags_json, file_path,
        content_hash, indexed_at
      ) VALUES (?, ?, ?, '归纳概括', 'essay', ?, '[]', '[]', '解析',
        3, ?, 2024, ?, ?, ?, '[]', ?, ?, '2024-01-01')`
    )
    for (const row of rows)
      insert.run(
        row.id,
        vaultId,
        row.subject ?? 'shenlun',
        `题干-${row.id}`,
        row.source ?? '用户知识库',
        row.region ?? null,
        row.paper ?? null,
        row.papers ?? null,
        row.filePath ?? null,
        `hash-${row.id}`
      )
  }

  function registerVault(
    db: DatabaseSync,
    vault: { id: string; name: string; path: string; active?: boolean }
  ): void {
    db.prepare(
      `INSERT INTO vault_registry(
        id, name, path, connected_at, last_indexed_at, question_count, document_count,
        warnings_json, is_builtin, active
      ) VALUES (?, ?, ?, '2025-01-01', '2025-01-01', 0, 0, '[]', 0, ?)`
    ).run(vault.id, vault.name, vault.path, vault.active ? 1 : 0)
  }

  /** 题库根目录的上级目录含省份名：`<临时目录>/江苏资料/题库` */
  function pollutedVaultRoot(parent: string): string {
    const root = join(parent, '江苏资料', '题库')
    mkdirSync(join(root, '浙江省考', '行测', '2024年多省联考（安徽卷）'), { recursive: true })
    return root
  }

  /** 绝对路径与题干文件名都带省份名的样本：只有题库内目录段、卷名和存量地区能决定地区 */
  function sampleRows(root: string, outside: string): SampleRow[] {
    return [
      // 题干文件名含省份、位于题库根目录：不得回填
      { id: 'dir-root-file', filePath: join(root, '2024年北京市公务员考试行测第1题.md') },
      // 题库内目录段含省份：回填该地区（含多级目录段）
      { id: 'dir-zhejiang', filePath: join(root, '浙江省考', 'q.md') },
      {
        id: 'dir-anhui',
        filePath: join(root, '行测', '2024年多省联考（安徽卷）', 'q.md')
      },
      // 库外路径：不得回填
      { id: 'dir-outside', filePath: join(outside, '江苏资料', '题库外', 'q.md') },
      // 卷名仍是合法来源
      {
        id: 'dir-paper',
        filePath: join(root, '2024年北京市公务员考试行测第2题.md'),
        paper: '2024年广东省考申论（县级）'
      },
      // 存量非规范地区：规整为规范名
      { id: 'dir-national', filePath: join(root, 'q1.md'), region: '国家公务员考试' },
      { id: 'dir-guangxi', filePath: join(root, 'q2.md'), region: '广西壮族自治区' },
      // 非地区标签原样保留
      { id: 'dir-public', filePath: join(root, 'q3.md'), region: '事业单位' }
    ]
  }

  const EXPECTED_REGIONS: Record<string, string | undefined> = {
    'dir-root-file': undefined,
    'dir-zhejiang': '浙江',
    'dir-anhui': '安徽',
    'dir-outside': undefined,
    'dir-paper': '广东',
    'dir-national': '国考',
    'dir-guangxi': '广西',
    'dir-public': '事业单位'
  }

  function expectRegions(service: DatabaseService): void {
    for (const [id, region] of Object.entries(EXPECTED_REGIONS))
      expect({ id, region: service.getQuestion(id)?.region }, id).toEqual({ id, region })
  }

  it('normalizeActiveVaultRegions 只从题库内目录段回填，并规整存量非规范地区', () => {
    const root = pollutedVaultRoot(directory)
    const db = rawDatabaseFor(database)
    db.prepare('UPDATE vault_registry SET active = 0').run()
    registerVault(db, { id: 'v-dir', name: '题库', path: root, active: true })
    insertQuestions(db, 'v-dir', sampleRows(root, directory))

    const normalized = database.normalizeActiveVaultRegions()

    expect(normalized.updated).toBe(5) // 浙江段/安徽段/广东卷名回填 + 国考/广西规整
    expectRegions(database)
    // 内置库（非磁盘路径 builtin://starter）不参与路径提取；非地区标签「事业单位」照常出现在 facets
    const regions = database.getQuestionFacets('shenlun').regions
    expect(regions).toEqual(
      expect.arrayContaining(['安徽', '广东', '国考', '浙江', '广西', '事业单位'])
    )
    expect(regions).toHaveLength(6)
  })

  it('migrateDatabase 回填只看题库内目录段，region_repair_dirs_v2 一次性规整存量地区且幂等', async () => {
    const { DatabaseSync } = await import('node:sqlite')
    const migDir = mkdtempSync(join(tmpdir(), 'tizhou-mig-region-v2-'))
    const migDbPath = join(migDir, 'workbench.sqlite')
    const root = pollutedVaultRoot(migDir)
    const raw = new DatabaseSync(migDbPath)
    raw.exec(`
      CREATE TABLE app_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE vault_registry (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL UNIQUE,
        connected_at TEXT NOT NULL, last_indexed_at TEXT NOT NULL,
        question_count INTEGER NOT NULL DEFAULT 0, document_count INTEGER NOT NULL DEFAULT 0,
        warnings_json TEXT NOT NULL DEFAULT '[]', is_builtin INTEGER NOT NULL DEFAULT 0,
        active INTEGER NOT NULL DEFAULT 1
      );
      CREATE TABLE questions (
        id TEXT PRIMARY KEY, vault_id TEXT NOT NULL, subject TEXT NOT NULL, category TEXT NOT NULL,
        type TEXT NOT NULL, stem TEXT NOT NULL, options_json TEXT NOT NULL, answer_json TEXT NOT NULL,
        explanation TEXT NOT NULL, difficulty INTEGER NOT NULL, tags_json TEXT NOT NULL,
        source TEXT NOT NULL, year INTEGER, region TEXT, paper TEXT, papers_json TEXT,
        file_path TEXT NOT NULL, content_hash TEXT NOT NULL, indexed_at TEXT NOT NULL
      );
      INSERT INTO app_meta(key, value) VALUES ('schema_version', '1');
    `)
    registerVault(raw, { id: 'v1', name: '测试库', path: root, active: true })
    insertQuestions(raw, 'v1', sampleRows(root, migDir))
    raw.close()

    const open = (): DatabaseService =>
      new DatabaseService(migDbPath, migDir, join(migDir, 'backups'))
    const svc1 = open()
    try {
      expectRegions(svc1)
      const flags = (
        rawDatabaseFor(svc1)
          .prepare("SELECT key, value FROM app_meta WHERE key LIKE 'region_%' ORDER BY key")
          .all() as Array<{ key: string; value: string }>
      ).map((row) => [row.key, row.value])
      expect(flags).toEqual([
        ['region_backfill_papers_v1', '1'],
        ['region_repair_dirs_v2', '1']
      ])
    } finally {
      svc1.close()
    }

    // 幂等：再次打开不重复迁移（手工改回的非规范地区不会被二次改写）
    const raw2 = new DatabaseSync(migDbPath)
    raw2.prepare("UPDATE questions SET region = '广西壮族自治区' WHERE id = 'dir-guangxi'").run()
    raw2.close()
    const svc2 = open()
    try {
      expect(svc2.getQuestion('dir-guangxi')?.region).toBe('广西壮族自治区')
      expect(svc2.getQuestion('dir-root-file')?.region).toBeUndefined()
    } finally {
      svc2.close()
      rmSync(migDir, { recursive: true, force: true })
    }
  })

  it('upsertVault 激活其他题库后清空 facets 与申论质量缓存', () => {
    const db = rawDatabaseFor(database)
    insertQuestions(db, 'builtin-vault', [{ id: 'cache-a', region: '江苏' }])
    registerVault(db, { id: 'v-cache-b', name: '乙库', path: join(directory, 'vault-b') })
    insertQuestions(db, 'v-cache-b', [{ id: 'cache-b', region: '广东' }])
    expect(database.getQuestionFacets('shenlun').regions).toEqual(['江苏'])
    expect(database.listQuestionSummaries({ subject: 'shenlun' }).map((item) => item.id)).toContain(
      'cache-a'
    )
    const caches = (database as unknown as { caches: { shenlunQuality: unknown } }).caches
    expect(caches.shenlunQuality).not.toBeNull()

    database.upsertVault(
      database.listVaults().find((item) => item.id === 'v-cache-b')!,
      true
    )

    expect(database.getActiveVault()?.id).toBe('v-cache-b')
    expect(caches.shenlunQuality).toBeNull()
    expect(database.getQuestionFacets('shenlun').regions).toEqual(['广东'])
    const summaries = database.listQuestionSummaries({ subject: 'shenlun' }).map((item) => item.id)
    expect(summaries).toContain('cache-b')
    expect(summaries).not.toContain('cache-a')
    expect(database.listQuestions({ region: '江苏' })).toEqual([])
  })

  it('runInTransaction 回滚失败时仍抛出原始异常，回滚成功后连接可继续使用', async () => {
    const { runInTransaction } = await import('../src/main/services/db/mappers')
    const original = new Error('业务操作失败')
    const fakeDb = {
      exec: (sql: string): void => {
        if (sql === 'ROLLBACK') throw new Error('回滚也失败了')
      }
    } as unknown as Parameters<typeof runInTransaction>[0]

    let thrown: unknown
    try {
      runInTransaction(fakeDb, () => {
        throw original
      })
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBe(original)

    // 真实库：操作抛错即回滚，原始异常透传，随后同一连接仍可正常提交事务
    const db = rawDatabaseFor(database)
    db.prepare(
      "INSERT OR REPLACE INTO settings(key, value, updated_at) VALUES ('tx-probe', '0', 'x')"
    ).run()
    const probe = (): string =>
      String(
        (db.prepare("SELECT value FROM settings WHERE key = 'tx-probe'").get() as { value: string })
          .value
      )
    let realThrown: unknown
    try {
      database.transaction(() => {
        db.prepare("UPDATE settings SET value = '1' WHERE key = 'tx-probe'").run()
        throw original
      })
    } catch (error) {
      realThrown = error
    }
    expect(realThrown).toBe(original)
    expect(probe()).toBe('0')
    expect(
      database.transaction(() => {
        db.prepare("UPDATE settings SET value = '2' WHERE key = 'tx-probe'").run()
        return 'committed'
      })
    ).toBe('committed')
    expect(probe()).toBe('2')
  })

  it('listPapers / listShenlunPapers / listPaperProgressMatrix 容忍 papers_json 非数组脏数据', () => {
    const vaultId = database.getActiveVault()!.id
    const db = rawDatabaseFor(database)
    const jointPapers = JSON.stringify([
      { paper: '2025年多省联考', order: 1 },
      { paper: '2025年安徽省考', order: 1 }
    ])
    const garbage = ['{}', 'null', '"text"', '{"paper":"2025年广东省考"}', 'not-json']
    insertQuestions(
      db,
      vaultId,
      Array.from({ length: 35 }, (_, index) => ({
        id: `dirty-${index}`,
        subject: 'xingce' as const,
        region: '国考',
        papers: index < garbage.length ? garbage[index] : jointPapers
      }))
    )
    insertQuestions(db, vaultId, [
      { id: 'dirty-sl-1', region: '国考', paper: '2024年国考申论', papers: '{}' },
      { id: 'dirty-sl-2', region: '国考', paper: '2024年国考申论', papers: 'null' }
    ])

    // 脏数据行被跳过且不中断统计，合法 papers_json 照常聚合
    expect(database.listPapers()).toEqual([
      { paper: '2025年多省联考', count: 30, year: 2024 },
      { paper: '2025年安徽省考', count: 30, year: 2024 }
    ])
    expect(database.listShenlunPapers()).toEqual([
      { paper: '2024年国考申论', count: 2, year: 2024, region: '国考' }
    ])
    const progress = database.listPaperProgressMatrix()
    expect(progress.map((item) => `${item.subject}:${item.paper}`)).toEqual(
      expect.arrayContaining([
        'xingce:2025年多省联考',
        'xingce:2025年安徽省考',
        'shenlun:2024年国考申论'
      ])
    )
    expect(progress).toHaveLength(3)
  })

  it('联考卷与省份卷共用题时，单值地区不会串到联考卷上', () => {
    const vaultId = database.getActiveVault()!.id
    const db = rawDatabaseFor(database)
    insertQuestions(
      db,
      vaultId,
      Array.from({ length: 30 }, (_, index) => ({
        id: `joint-shared-${index}`,
        subject: 'xingce' as const,
        region: '安徽',
        papers: JSON.stringify([
          { paper: '2025年多省联考', order: index + 1 },
          { paper: '2025年安徽省考', order: index + 1 }
        ])
      }))
    )
    insertQuestions(
      db,
      vaultId,
      Array.from({ length: 30 }, (_, index) => ({
        id: `joint-anhui-${index}`,
        subject: 'xingce' as const,
        region: '安徽',
        papers: JSON.stringify([{ paper: '2025年多省联考（安徽卷）', order: index + 1 }])
      }))
    )
    insertQuestions(db, vaultId, [
      // 申论共用题：联考卷与安徽省考卷各出现两次
      {
        id: 'sl-shared-1',
        region: '安徽',
        paper: '2025年多省联考申论',
        papers: JSON.stringify([{ paper: '2025年安徽省考申论', order: 1 }])
      },
      {
        id: 'sl-shared-2',
        region: '安徽',
        paper: '2025年多省联考申论',
        papers: JSON.stringify([{ paper: '2025年安徽省考申论', order: 2 }])
      },
      { id: 'sl-anhui', region: '安徽', paper: '2025年安徽省考申论' },
      // 单卷题：卷名解析不出地区时沿用题目地区
      { id: 'sl-single-1', region: '浙江', paper: '申论真题卷（甲）' },
      { id: 'sl-single-2', region: '浙江', paper: '申论真题卷（甲）' },
      // 多卷共用题且两张卷名都解析不出地区：单值地区不写给任何一张
      {
        id: 'sl-multi-1',
        region: '浙江',
        paper: '申论真题卷（丙）',
        papers: JSON.stringify([{ paper: '申论真题卷（丁）', order: 1 }])
      },
      {
        id: 'sl-multi-2',
        region: '浙江',
        paper: '申论真题卷（丙）',
        papers: JSON.stringify([{ paper: '申论真题卷（丁）', order: 2 }])
      }
    ])

    const progress = database.listPaperProgressMatrix()
    const regionOf = (subject: string, paper: string): string | undefined =>
      progress.find((item) => item.subject === subject && item.paper === paper)?.region
    expect(regionOf('xingce', '2025年多省联考')).toBe('联考')
    expect(regionOf('xingce', '2025年安徽省考')).toBe('安徽')
    expect(regionOf('xingce', '2025年多省联考（安徽卷）')).toBe('安徽')
    expect(regionOf('shenlun', '2025年多省联考申论')).toBe('联考')
    expect(regionOf('shenlun', '2025年安徽省考申论')).toBe('安徽')
    expect(regionOf('shenlun', '申论真题卷（甲）')).toBe('浙江')
    expect(regionOf('shenlun', '申论真题卷（丙）')).toBeUndefined()
    expect(regionOf('shenlun', '申论真题卷（丁）')).toBeUndefined()

    const shenlunPapers = database.listShenlunPapers()
    expect(shenlunPapers).toEqual(
      expect.arrayContaining([
        { paper: '2025年多省联考申论', count: 2, year: 2024, region: '联考' },
        { paper: '2025年安徽省考申论', count: 3, year: 2024, region: '安徽' },
        { paper: '申论真题卷（甲）', count: 2, year: 2024, region: '浙江' }
      ])
    )
    expect(shenlunPapers).toHaveLength(5)
    expect(
      shenlunPapers
        .filter(
          (item) =>
            item.paper.startsWith('申论真题卷（丙') || item.paper.startsWith('申论真题卷（丁')
        )
        .map((item) => item.region)
    ).toEqual([undefined, undefined])
    // 返回结构保持不变
    expect(Object.keys(progress[0]!).sort()).toEqual([
      'bestScore',
      'examCount',
      'hasActiveExam',
      'latestDurationMinutes',
      'latestExamId',
      'latestFinishedAt',
      'latestScore',
      'paper',
      'practicedQuestionCount',
      'questionCount',
      'region',
      'subject',
      'year'
    ])
  })

  it('setWrongQuestionCause 同步回写最近错题 attempts.wrong_cause，并支持 wrongCause / minWrongCount 筛选', () => {
    const [q1, q2] = database.listQuestions({ subject: 'xingce' })
    expect(q1 && q2).toBeTruthy()
    // 首次答错不带错因
    database.submitAttempt({
      questionId: q1!.id,
      answer: ['Z'],
      durationSeconds: 20,
      mode: 'practice'
    })
    expect(database.getReport('all').wrongCauses).toEqual([{ cause: '未标注', count: 1 }])

    // 补标错因后，学习报告立刻统计到该错因
    database.setWrongQuestionCause(q1!.id, '审题失误')
    expect(database.getReport('all').wrongCauses).toEqual([{ cause: '审题失误', count: 1 }])

    // q2 连续答错两次成为顽固错题
    database.submitAttempt({
      questionId: q2!.id,
      answer: ['Z'],
      durationSeconds: 12,
      mode: 'practice',
      wrongCause: '计算失误'
    })
    database.submitAttempt({
      questionId: q2!.id,
      answer: ['Z'],
      durationSeconds: 15,
      mode: 'practice'
    })

    const byCause = database.listQuestions({ onlyWrong: true, wrongCause: '审题失误' })
    expect(byCause.map((item) => item.id)).toEqual([q1!.id])

    const stubborn = database.listQuestions({ onlyWrong: true, minWrongCount: 2 })
    expect(stubborn.map((item) => item.id)).toEqual([q2!.id])
  })

  it('abandonExam 仅放弃进行中模考且绝不写入 attempts 或 wrong_questions', () => {
    const questions = database.listQuestions({ subject: 'xingce' }).slice(0, 2)
    expect(questions.length).toBeGreaterThanOrEqual(2)
    const exam = database.createExam(
      { title: '弃考测试卷', subject: 'xingce', durationMinutes: 30, questionCount: 2 },
      questions
    )
    database.saveExamAnswer(exam.id, {
      questionId: questions[0]!.id,
      answer: ['Z'],
      durationSeconds: 18
    })

    const abandoned = database.abandonExam(exam.id)
    expect(abandoned.status).toBe('abandoned')
    expect(database.getActiveExam()).toBeUndefined()
    // 幂等
    expect(database.abandonExam(exam.id).status).toBe('abandoned')
    // 不污染作答与错题本
    expect(database.getReport('all').totalAttempts).toBe(0)
    expect(database.listQuestionLibrary({ tab: 'wrong' })).toHaveLength(0)
    // 已放弃不可再交卷
    expect(() => database.finishExam(exam.id)).toThrow(/已放弃/)

    // 已交卷模考不可再放弃
    const exam2 = database.createExam(
      { title: '已交卷测试', subject: 'xingce', durationMinutes: 30, questionCount: 2 },
      questions
    )
    database.finishExam(exam2.id)
    expect(() => database.abandonExam(exam2.id)).toThrow(/仅进行中的模考可以放弃/)
  })

  it('recordAttempt 对申论主观题落入草稿箱并记录耗时，绝不按客观题判错污染错题本', () => {
    const essay = database.listQuestions({ subject: 'shenlun' })[0]
    expect(essay).toBeTruthy()
    const result = database.submitAttempt({
      questionId: essay!.id,
      answer: ['一、问题表现；二、对策建议。'],
      durationSeconds: 120,
      mode: 'practice'
    })
    expect(result.correct).toBe(true)
    expect(result.nextReviewAt).toBeUndefined()
    expect(database.getDraft(`draft-${essay!.id}`)?.content).toBe('一、问题表现；二、对策建议。')
    expect(database.listQuestionLibrary({ tab: 'wrong' })).toHaveLength(0)
    expect(database.getDueReviews()).toHaveLength(0)
    const report = database.getReport('all')
    expect(report.studyMinutes).toBe(2)
    expect(report.wrongCauses).toEqual([])
  })

  it('findSimilarQuestions 优先检索同精确类目，超过 2000 条新题时老真题小类仍能找到相似题', () => {
    const vaultId = database.getActiveVault()!.id
    const rawDb = (
      database as unknown as {
        db: { prepare: (sql: string) => { run: (...v: unknown[]) => unknown } }
      }
    ).db
    const insert = rawDb.prepare(
      `INSERT INTO questions(
        id, vault_id, subject, category, type, stem, options_json, answer_json, explanation,
        difficulty, source, year, tags_json, content_hash, indexed_at
      ) VALUES (?, ?, 'xingce', ?, 'single', ?, '[{"key":"A","text":"甲"}]', '["A"]', '解析',
        3, '大库测试', ?, ?, ?, '2026-01-01')`
    )
    database.transaction(() => {
      // 2050 道 2026 年其他模块新题（若全库按 year DESC LIMIT 2000 会彻底截断老真题）
      for (let i = 1; i <= 2050; i += 1) {
        insert.run(
          `bulk-new-${i}`,
          vaultId,
          '言语理解与表达',
          `新题 ${i}`,
          2026,
          '["逻辑填空"]',
          `h-bulk-${i}`
        )
      }
      // 3 道 2016 年小类老真题
      for (let i = 1; i <= 3; i += 1) {
        insert.run(
          `old-rare-${i}`,
          vaultId,
          '判断推理-图形推理',
          `2016图推 ${i}`,
          2016,
          '["一笔画"]',
          `h-rare-${i}`
        )
      }
    })

    const similar = database.findSimilarQuestions('old-rare-1', 5)
    expect(similar.slice(0, 2).map((q) => q.id)).toEqual(['old-rare-2', 'old-rare-3'])
  })
})
