// 分库模式对等测试：同一份题库内容，一边走桌面端的单库（VaultService 连库索引），
// 一边走服务端的只读题库（server:build-bank 发布）+ 独立用户库。
// 两边执行同一套学习操作脚本后，逐个读接口比对输出，保证分库模式下统计、刷题、错题、
// SM-2 复习、模考、报告、诊断与桌面单库完全一致。
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { Question } from '../src/shared/contracts'
import { QUESTION_LINKED_TABLES } from '../src/main/services/db/migrations'
import { DatabaseService } from '../src/main/services/database'
import { StudyService } from '../src/main/services/study'
import { VaultService } from '../src/main/services/vault'
import { readCatalogSummary } from '../src/main/services/bank/catalog'
import { buildBank } from '../src/server/build-bank'
import {
  PARITY_SHENLUN_COUNT,
  PARITY_XINGCE_COUNT,
  createParityVault,
  type ParityVault
} from './support/parity-vault'

const BANK_ID = 'parity-bank'
const UUID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g
const ISO_TIME_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
/** 这些列表按时间倒序返回：同一毫秒内的先后由扫描顺序决定，与模式无关，比对前按内容重排 */
const TIME_ORDERED_KEYS = new Set([
  'recent',
  'recentAttempts',
  'due',
  'sessionAttempts',
  'libraryWrong',
  'libraryWrongByCause',
  'libraryWrongUnlabeled',
  'libraryWrongByCategory',
  'libraryWrongByQuery',
  'libraryWrongMinCount',
  'libraryFavorite',
  'libraryNotes',
  'exams',
  'constructedHistory',
  'conversations',
  'memories',
  'snippets',
  'trainingHistory'
])

function byCanonicalText(a: unknown, b: unknown): number {
  const left = JSON.stringify(a)
  const right = JSON.stringify(b)
  return left < right ? -1 : left > right ? 1 : 0
}

interface Pair {
  vault: ParityVault
  single: DatabaseService
  split: DatabaseService
  catalogPath: string
  /** 桌面题库 ID 与发布 ID：题目、文档的 ID 前缀，比对前统一去掉 */
  prefixes: string[]
}

function buildPair(): Pair {
  const vault = createParityVault()
  const singleDir = join(vault.dir, 'single')
  const single = new DatabaseService(
    join(singleDir, 'workbench.sqlite'),
    singleDir,
    join(singleDir, 'backups')
  )
  const indexed = new VaultService(single).connect(vault.root)
  const bankDir = join(vault.dir, 'bank')
  buildBank({ vaultPath: vault.root, outDir: bankDir, bankId: BANK_ID })
  const catalogPath = join(bankDir, 'catalog.sqlite')
  const splitDir = join(vault.dir, 'server-data')
  const split = new DatabaseService(
    join(splitDir, 'users', 'user-a.sqlite'),
    splitDir,
    join(splitDir, 'backups'),
    { catalogPath, catalogFingerprint: readCatalogSummary(catalogPath).fingerprint }
  )
  return { vault, single, split, catalogPath, prefixes: [`${indexed.vault.id}:`, `${BANK_ID}:`] }
}

/** 去掉两边天然不同的部分：ID 前缀（题库 ID 不同）、随机 UUID、时间戳、文件路径的根目录 */
function stable(value: unknown, prefixes: string[], key = ''): unknown {
  if (Array.isArray(value)) {
    const items = value.map((item) => stable(item, prefixes))
    return TIME_ORDERED_KEYS.has(key) ? items.sort(byCanonicalText) : items
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [entryKey, entry] of Object.entries(value as Record<string, unknown>))
      out[String(stable(entryKey, prefixes))] = stable(entry, prefixes, entryKey)
    return out
  }
  if (typeof value !== 'string') return value
  if (key === 'filePath') return value.split(/[\\/]/).slice(-2).join('/')
  let text = value.replace(UUID_PATTERN, '<uuid>')
  for (const prefix of prefixes) text = text.split(prefix).join(':')
  return ISO_TIME_PATTERN.test(text) ? '<time>' : text
}

function pick(database: DatabaseService, relativeId: string): Question {
  const question = database
    .listQuestions({ limit: 5000 })
    .find((item) => item.id.endsWith(`:${relativeId}`))
  if (!question) throw new Error(`题库里没有 ${relativeId}`)
  return question
}

function wrongAnswer(question: Question): string[] {
  return ['不在答案里的选项']
}

/** 同一套学习操作：在单库与分库上各跑一遍 */
function runLearningScript(database: DatabaseService): Record<string, unknown> {
  const study = new StudyService(database, {} as never)
  const q = (n: number): string => pick(database, `q-${n}`).id
  const log: Record<string, unknown> = {}
  log.sequence = study
    .selectPractice({ mode: 'sequence', count: 6, filter: { subject: 'xingce' } })
    .map((item) => item.id)
  log.wrongFirst = database.submitAttempt({
    questionId: q(1),
    answer: wrongAnswer(pick(database, 'q-1')),
    durationSeconds: 12,
    mode: 'practice',
    wrongCause: '审题偏差'
  })
  log.rightFirst = database.submitAttempt({
    questionId: q(2),
    answer: pick(database, 'q-2').answer,
    durationSeconds: 9,
    mode: 'practice'
  })
  log.thirdWrong = database.submitAttempt({
    questionId: q(9),
    answer: wrongAnswer(pick(database, 'q-9')),
    durationSeconds: 30,
    mode: 'practice'
  })
  log.reviewHard = database.rateReviewAttempt({ questionId: q(1), feedback: 'hard' })
  log.reviewCorrect = database.submitAttempt({
    questionId: q(1),
    answer: pick(database, 'q-1').answer,
    durationSeconds: 7,
    mode: 'review',
    reviewFeedback: 'normal'
  })
  log.reviewMastered = database.submitAttempt({
    questionId: q(1),
    answer: pick(database, 'q-1').answer,
    durationSeconds: 6,
    mode: 'review',
    reviewFeedback: 'easy'
  })
  database.setFavorite(q(3), true)
  database.setFavorite(q(5), true)
  database.saveNote(q(3), '笔记：先看问法再定位')
  database.saveNote(q(1), '错题笔记')
  database.setWrongQuestionCause(q(9), '计算失误')
  log.enqueue = database.enqueueReviewQuestions([q(4), q(6)], '蒙对/不确定')

  const picked = study.selectPractice({
    mode: 'sequence',
    count: 4,
    filter: { category: '判断推理' }
  })
  const session = database.createPracticeSession(
    { mode: 'sequence', count: 4, feedbackMode: 'summary' },
    picked
  )
  database.updatePracticeSession(session.id, { currentIndex: 2, uncertainIds: [picked[1]!.id] })
  for (const [index, item] of picked.entries())
    database.submitAttempt({
      questionId: item.id,
      answer: index === 0 ? wrongAnswer(item) : item.answer,
      durationSeconds: 4,
      mode: 'practice',
      sessionId: session.id
    })
  log.sessionAttempts = database.getSessionAttempts(session.id)
  log.activeSession = database.getActivePracticeSession('practice')
  log.completedSession = database.completePracticeSession(session.id)

  const examQuestions = study.selectPractice({
    mode: 'sequence',
    count: 6,
    filter: { subject: 'xingce' }
  })
  const exam = database.createExam(
    { title: '对等模考', subject: 'xingce', durationMinutes: 60, questionCount: 6 },
    examQuestions
  )
  examQuestions.forEach((item, index) =>
    database.saveExamAnswer(exam.id, {
      questionId: item.id,
      answer: index % 2 ? item.answer : wrongAnswer(item),
      durationSeconds: 20
    })
  )
  log.finishedExam = database.finishExam(exam.id, [examQuestions[2]!.id])
  log.activeExamAfterFinish = database.getActiveExam()

  const essays = database.listQuestions({ subject: 'shenlun' })
  const essayExam = database.createExam(
    {
      title: '2024年国考申论',
      subject: 'shenlun',
      durationMinutes: 90,
      questionCount: essays.length
    },
    essays
  )
  database.saveExamAnswer(essayExam.id, {
    questionId: essays[0]!.id,
    answer: ['我的作答全文'],
    durationSeconds: 300
  })
  log.essayExam = database.finishExam(essayExam.id)

  log.draft = database.saveDraft({
    id: `draft-${q(10)}`,
    promptId: q(10),
    title: '草稿标题',
    content: '草稿正文'
  })
  log.draftFetched = database.getDraft(`draft-${q(10)}`)
  log.selfCheck = database.saveSelfCheckConstructed({
    promptId: q(11),
    title: '自查',
    content: '自查正文',
    hitPoints: ['要点一'],
    totalPoints: 3,
    score: 66
  })

  const plan = study.previewPlan({ durationDays: 7, dailyMinutes: 60, focus: ['判断推理'] })
  log.plan = database.savePlan({ ...plan, status: 'active', startDate: new Date().toISOString() })
  log.planItem = database.completePlanItem(plan.id, plan.items[0]!.id, 2)
  log.planRead = database.recordPlanRead('言语理解', 15)
  log.activePlan = database.getActivePlan()

  log.snippet = database.saveStudySnippet({
    kind: 'norm',
    title: '规律一',
    content: '规律内容',
    tags: ['判断推理']
  })
  log.snippets = database.listStudySnippets()
  log.memory = database.saveLearnerMemory({
    category: '易错点',
    content: '容易混淆充分与必要条件',
    source: 'user'
  })
  log.memories = database.listLearnerMemories()
  log.conversation = database.saveAiConversation({
    title: '对话一',
    questionId: q(1),
    messages: [
      { role: 'user', content: '问题' },
      { role: 'assistant', content: '回答' }
    ]
  })
  log.conversations = database.listAiConversations()
  log.training = database.saveAiTrainingRecord({
    sourceQuestionId: q(2),
    stem: '变式题干',
    options: [],
    answer: ['A'],
    explanation: '解析',
    userAnswer: ['A']
  })
  log.trainingHistory = database.listAiTrainingRecords()
  return log
}

/** 所有读接口的输出 */
function readEverything(database: DatabaseService): Record<string, unknown> {
  const study = new StudyService(database, {} as never)
  const first = pick(database, 'q-1').id
  return {
    vault: (({ name, questionCount, documentCount, warnings, isBuiltin }) => ({
      name,
      questionCount,
      documentCount,
      warnings,
      isBuiltin
    }))(database.getActiveVault()!),
    questions: database.listQuestions({ limit: 5000 }),
    summaries: database.listQuestionSummaries({ limit: 5000 }),
    pool: database.listQuestionsForPool({ subject: 'xingce' }),
    shenlun: database.listQuestions({ subject: 'shenlun' }),
    byCategory: database.listQuestions({ category: '资料分析', limit: 5000 }),
    byCategories: database.listQuestions({ categories: ['言语理解', '数量关系'], limit: 5000 }),
    byYear: database.listQuestions({ year: 2024, limit: 5000 }),
    byRegion: database.listQuestions({ region: '国考', limit: 5000 }),
    byPaper: database.listQuestions({ paper: '2023年国考公务员考试行测', limit: 5000 }),
    byQuery: database.listQuestions({ query: '知识点 5', limit: 5000 }),
    byDifficulty: database.listQuestions({ difficulty: 3, limit: 5000 }),
    wrongOnly: database.listQuestions({ onlyWrong: true, limit: 5000 }),
    favoriteOnly: database.listQuestions({ onlyFavorite: true, limit: 5000 }),
    unattempted: database.listQuestions({ onlyUnattempted: true, limit: 5000 }),
    wrongSummaries: database.listQuestionSummaries({ onlyWrong: true, limit: 5000 }),
    unattemptedPool: database.listQuestionsForPool({ onlyUnattempted: true }),
    categories: database.listCategories('xingce'),
    categoriesWrong: database.listCategories({ onlyWrong: true }),
    categoriesUnattempted: database.listCategories({ onlyUnattempted: true }),
    facetsXingce: database.getQuestionFacets('xingce', '国考'),
    facetsAll: database.getQuestionFacets(),
    documents: database.listDocuments({}),
    documentsShenlun: database.listDocuments({ subject: 'shenlun' }),
    documentsQuery: database.listDocuments({ query: '速算' }),
    papers: database.listPapers(),
    shenlunPapers: database.listShenlunPapers(),
    matrix: database.listPaperProgressMatrix(),
    matrixShenlun: database.listPaperProgressMatrix('shenlun'),
    libraryWrong: database.listQuestionLibrary({ tab: 'wrong' }),
    libraryWrongByCause: database.listQuestionLibrary({ tab: 'wrong', wrongCause: '计算失误' }),
    libraryWrongUnlabeled: database.listQuestionLibrary({ tab: 'wrong', wrongCause: '未标注' }),
    libraryWrongByCategory: database.listQuestionLibrary({ tab: 'wrong', category: '判断推理' }),
    libraryWrongByQuery: database.listQuestionLibrary({ tab: 'wrong', query: '判断' }),
    libraryWrongMinCount: database.listQuestionLibrary({ tab: 'wrong', minWrongCount: 2 }),
    libraryFavorite: database.listQuestionLibrary({ tab: 'favorite' }),
    libraryNotes: database.listQuestionLibrary({ tab: 'notes' }),
    userMeta: database.getQuestionsUserMeta([
      first,
      pick(database, 'q-2').id,
      pick(database, 'q-3').id,
      '不存在的题目'
    ]),
    favoriteFlag: database.isFavorite(first),
    note: database.getNote(first),
    due: database.getDueReviews(),
    recent: database.getRecentAttemptQuestionIds(20),
    attempted: [...database.getAttemptedQuestionIds()].sort(),
    queue: database.getActiveReviewQueueIds([first, pick(database, 'q-4').id]),
    dashboard: database.getDashboard(),
    report7d: database.getReport('7d'),
    report30d: database.getReport('30d'),
    reportAll: database.getReport('all'),
    diagnosis: study.getDiagnosis(),
    exams: database.listExams(),
    constructedHistory: database.listConstructedAttempts(),
    constructedByPrompt: database.listConstructedAttempts({ promptId: pick(database, 'q-11').id }),
    essaySummary: database.getConstructedAttemptSummary('all'),
    similar: database.findSimilarQuestions(first),
    byPaperQuestions: database.listQuestionsByPaper('2024年国考公务员考试行测'),
    shenlunByPaper: database.listShenlunQuestionsByPaper('2024年国考申论'),
    adaptiveCount: study.selectPractice({ mode: 'adaptive', count: 8 }).length,
    reviewCount: study.selectPractice({ mode: 'review', count: 10 }).length,
    wrongCount: study.selectPractice({ mode: 'random', count: 20, filter: { onlyWrong: true } })
      .length,
    unattemptedCount: study.selectPractice({
      mode: 'random',
      count: 50,
      filter: { subject: 'xingce', onlyUnattempted: true }
    }).length
  }
}

describe('分库模式对等（只读题库 + 独立用户库）', () => {
  let pair: Pair

  beforeAll(() => {
    pair = buildPair()
  })

  afterAll(() => {
    pair.single.close()
    pair.split.close()
    pair.vault.cleanup()
  })

  it('题库内容一致：题目数、文档数与题目逐题对应', () => {
    expect(pair.single.listQuestions({ limit: 5000 })).toHaveLength(
      PARITY_XINGCE_COUNT + PARITY_SHENLUN_COUNT
    )
    expect(pair.split.isSplit).toBe(true)
    expect(pair.single.isSplit).toBe(false)
    expect(pair.single.catalogDb).toBe(pair.single.userDb)
    expect(stable(pair.split.listQuestions({ limit: 5000 }), pair.prefixes)).toEqual(
      stable(pair.single.listQuestions({ limit: 5000 }), pair.prefixes)
    )
  })

  it('纯题库查询与带用户表筛选的查询都走通，且结果与单库一致', () => {
    const single = stable(readEverything(pair.single), pair.prefixes)
    const split = stable(readEverything(pair.split), pair.prefixes)
    expect(split).toEqual(single)
    // 没有任何作答时的几个关键读数
    expect((split as { dashboard: { totalQuestions: number } }).dashboard.totalQuestions).toBe(
      PARITY_XINGCE_COUNT + PARITY_SHENLUN_COUNT
    )
  })

  it('学习闭环（作答、错题、SM-2 复习、模考、申论、计划、记忆、对话）与单库逐步一致', () => {
    const singleLog = stable(runLearningScript(pair.single), pair.prefixes) as Record<
      string,
      unknown
    >
    const splitLog = stable(runLearningScript(pair.split), pair.prefixes)
    expect(splitLog).toEqual(singleLog)
    // 脚本确实覆盖到了预期路径，而不是两边都空转
    expect((singleLog.wrongFirst as { correct: boolean }).correct).toBe(false)
    expect((singleLog.reviewMastered as { mastered: boolean }).mastered).toBe(true)
    expect((singleLog.finishedExam as { status: string }).status).toBe('finished')
    expect((singleLog.essayExam as { status: string }).status).toBe('finished')
  })

  it('学习数据写入后，工作台、错题本、模考记录、学习报告与能力诊断与单库一致', () => {
    const single = stable(readEverything(pair.single), pair.prefixes)
    const split = stable(readEverything(pair.split), pair.prefixes)
    expect(split).toEqual(single)
    const dashboard = (split as { dashboard: Record<string, unknown> }).dashboard
    expect(dashboard.todayAttempts).toBeGreaterThan(15)
    expect(dashboard.wrongQuestions).toBeGreaterThan(0)
    const diagnosis = (split as { diagnosis: { totalAttempts: number } }).diagnosis
    expect(diagnosis.totalAttempts).toBeGreaterThan(15)
    expect((split as { libraryWrong: unknown[] }).libraryWrong.length).toBeGreaterThan(0)
  })

  it('分库模式下用户库不含题库表，也没有悬空引用', () => {
    const tables = (
      pair.split.userDb
        .prepare(
          "SELECT name FROM main.sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"
        )
        .all() as Array<{ name: string }>
    ).map((row) => row.name)
    for (const table of ['questions', 'documents', 'vault_registry', 'vault_snapshots'])
      expect(tables, table).not.toContain(table)
    for (const table of [
      'attempts',
      'wrong_questions',
      'review_tasks',
      'favorites',
      'user_notes',
      'settings'
    ])
      expect(tables, table).toContain(table)
    expect(pair.split.userDb.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    expect(pair.split.integrityCheck()).toBe('ok')
  })

  it('题库是只读的：改写题库内容的操作被拒绝，题库文件不被改动', () => {
    const before = createHash('sha256').update(readFileSync(pair.catalogPath)).digest('hex')
    const { split } = pair
    expect(() => split.upsertVault(split.getActiveVault()!)).toThrow('只读')
    expect(() => split.switchVault(BANK_ID)).toThrow('只读')
    expect(() => split.clearActiveVaultWarnings()).toThrow('只读')
    expect(() => split.replaceVaultContent(split.getActiveVault()!, [], [])).toThrow('只读')
    expect(() => split.upsertSingleQuestion(BANK_ID, pick(split, 'q-1'))).toThrow('只读')
    expect(() => split.rollbackVaultSnapshot('nope')).toThrow('只读')
    expect(() => split.normalizeActiveVaultRegions()).toThrow('只读')
    expect(() => split.createBackup()).toThrow('备份')
    expect(() => split.restoreBackup('nope')).toThrow('备份')
    expect(split.backupsEnabled).toBe(false)
    expect(pair.single.backupsEnabled).toBe(true)
    // 绕过服务层直接写也不行：只读挂载让 SQLite 自己拒绝
    expect(() =>
      split.userDb
        .prepare("UPDATE questions SET stem = '篡改' WHERE id = ?")
        .run(pick(split, 'q-1').id)
    ).toThrow(/readonly/i)
    expect(() =>
      split.catalogDb.prepare('DELETE FROM questions WHERE id = ?').run(pick(split, 'q-1').id)
    ).toThrow(/readonly/i)
    expect(createHash('sha256').update(readFileSync(pair.catalogPath)).digest('hex')).toBe(before)
    // 被拒绝的写没有留下任何痕迹
    expect(stable(split.listQuestions({ limit: 5000 }), pair.prefixes)).toEqual(
      stable(pair.single.listQuestions({ limit: 5000 }), pair.prefixes)
    )
  })

  it('收藏与笔记只能挂在题库里存在的题目上（替代单库模式的题目外键）', () => {
    for (const database of [pair.single, pair.split]) {
      expect(() => database.setFavorite('题库里没有的题目', true)).toThrow('题目不存在')
      expect(() => database.saveNote('题库里没有的题目', '笔记')).toThrow('题目不存在')
      // 取消收藏一个不存在的题目是无害的
      expect(() => database.setFavorite('题库里没有的题目', false)).not.toThrow()
      expect(() =>
        database.submitAttempt({
          questionId: '题库里没有的题目',
          answer: ['A'],
          durationSeconds: 1,
          mode: 'practice'
        })
      ).toThrow('题目不存在')
    }
    expect(pair.split.userDb.prepare('SELECT COUNT(*) AS count FROM favorites').get()).toEqual(
      pair.single.userDb.prepare('SELECT COUNT(*) AS count FROM favorites').get()
    )
    expect(pair.split.userDb.prepare('SELECT COUNT(*) AS count FROM user_notes').get()).toEqual(
      pair.single.userDb.prepare('SELECT COUNT(*) AS count FROM user_notes').get()
    )
  })
})

describe('分库模式：题库重新发布与离线补传', () => {
  let vault: ParityVault
  let bankDir: string
  let catalogPath: string
  let single: DatabaseService
  let prefixes: string[]

  function openSplit(userId: string): DatabaseService {
    const dataDir = join(vault.dir, 'server-data')
    return new DatabaseService(
      join(dataDir, 'users', `${userId}.sqlite`),
      dataDir,
      join(dataDir, 'backups'),
      { catalogPath, catalogFingerprint: readCatalogSummary(catalogPath).fingerprint }
    )
  }

  function count(database: DatabaseService, sql: string, ...params: unknown[]): number {
    return Number(
      (database.userDb.prepare(sql).get(...(params as any[])) as { count: number } | undefined)
        ?.count ?? -1
    )
  }

  beforeEach(() => {
    vault = createParityVault()
    const singleDir = join(vault.dir, 'single')
    single = new DatabaseService(
      join(singleDir, 'workbench.sqlite'),
      singleDir,
      join(singleDir, 'backups')
    )
    const indexed = new VaultService(single).connect(vault.root)
    prefixes = [`${indexed.vault.id}:`, `${BANK_ID}:`]
    bankDir = join(vault.dir, 'bank')
    buildBank({ vaultPath: vault.root, outDir: bankDir, bankId: BANK_ID })
    catalogPath = join(bankDir, 'catalog.sqlite')
  })

  afterEach(() => {
    single.close()
    vault.cleanup()
  })

  it('题库重新发布后：已下架题目的错题、复习、收藏、笔记被清理，作答历史保留，与桌面端重新索引一致', () => {
    // 桌面端：q-1 与 q-2 各留一条错题、收藏与笔记，然后重新索引（移走 q-1.md）触发外键级联
    const singleIds = [pick(single, 'q-1').id, pick(single, 'q-2').id]
    for (const id of singleIds) {
      single.submitAttempt({
        questionId: id,
        answer: ['答错'],
        durationSeconds: 3,
        mode: 'practice'
      })
      single.setFavorite(id, true)
      single.saveNote(id, '笔记')
    }
    vault.remove('xingce/q-1.md')
    new VaultService(single).reindex()

    // 服务端：同一份学习数据落在独立用户库里，然后题库按新内容重新发布
    let split = openSplit('user-a')
    for (const n of [1, 2]) {
      const id = pick(split, `q-${n}`).id
      split.submitAttempt({
        questionId: id,
        answer: ['答错'],
        durationSeconds: 3,
        mode: 'practice'
      })
      split.setFavorite(id, true)
      split.saveNote(id, '笔记')
      split.enqueueReviewQuestions([pick(split, 'q-3').id])
    }
    const removedId = pick(split, 'q-1').id
    const keptId = pick(split, 'q-2').id
    split.close()
    vault.remove('xingce/q-1.md')
    const report = buildBank({ vaultPath: vault.root, outDir: bankDir, bankId: BANK_ID })
    expect(report.questions).toBe(PARITY_XINGCE_COUNT + PARITY_SHENLUN_COUNT - 1)

    split = openSplit('user-a')
    try {
      // 四张题目关联表里已下架题目的行全部清掉；仍在题库里的原样保留
      for (const table of QUESTION_LINKED_TABLES)
        expect(
          count(split, `SELECT COUNT(*) AS count FROM ${table} WHERE question_id = ?`, removedId),
          table
        ).toBe(0)
      expect(
        count(split, 'SELECT COUNT(*) AS count FROM wrong_questions WHERE question_id = ?', keptId)
      ).toBe(1)
      expect(
        count(split, 'SELECT COUNT(*) AS count FROM favorites WHERE question_id = ?', keptId)
      ).toBe(1)
      expect(
        count(split, 'SELECT COUNT(*) AS count FROM user_notes WHERE question_id = ?', keptId)
      ).toBe(1)
      // 作答历史不依赖题目，全部保留；q-3 因「蒙对/不确定」也进了错题队列
      expect(count(split, 'SELECT COUNT(*) AS count FROM attempts')).toBe(2)
      expect(
        split
          .listQuestions({ onlyWrong: true })
          .map((item) => item.id)
          .sort()
      ).toEqual([keptId, pick(split, 'q-3').id].sort())
      expect(
        split.listQuestionLibrary({ tab: 'favorite' }).map((item) => item.question.id)
      ).toEqual([keptId])
      expect(split.getDashboard().wrongQuestions).toBe(2)

      // 与桌面端重新索引后的结果一致
      const singleKept = pick(single, 'q-2').id
      expect(single.listQuestions({ onlyWrong: true }).map((item) => item.id)).toEqual([singleKept])
      expect(count(single, 'SELECT COUNT(*) AS count FROM attempts')).toBe(2)
      for (const table of QUESTION_LINKED_TABLES)
        expect(
          count(
            single,
            `SELECT COUNT(*) AS count FROM ${table} WHERE question_id NOT IN (?)`,
            singleKept
          ),
          table
        ).toBe(0)

      // 指纹没变时再打开不重复清理，也不动任何数据
      split.close()
      split = openSplit('user-a')
      expect(count(split, 'SELECT COUNT(*) AS count FROM attempts')).toBe(2)
      expect(
        count(split, 'SELECT COUNT(*) AS count FROM wrong_questions WHERE question_id = ?', keptId)
      ).toBe(1)
    } finally {
      split.close()
    }
  })

  it('离线补传幂等：同一 clientMutationId 重复提交只落一次库并返回首次结果；学习计划不重复计数', () => {
    const split = openSplit('user-b')
    try {
      for (const [label, database] of [
        ['single', single],
        ['split', split]
      ] as const) {
        const question = pick(database, 'q-1')
        const plan = new StudyService(database, {} as never).previewPlan({
          durationDays: 7,
          dailyMinutes: 60,
          focus: ['言语理解']
        })
        // q-1 属于言语理解：重放不应让计划项重复计数
        database.savePlan({ ...plan, status: 'active', startDate: new Date().toISOString() })
        const first = database.submitAttempt({
          questionId: question.id,
          answer: ['答错'],
          durationSeconds: 3,
          mode: 'practice',
          clientMutationId: 'device-1:attempt-0001'
        })
        const replay = database.submitAttempt({
          questionId: question.id,
          answer: ['答错'],
          durationSeconds: 3,
          mode: 'practice',
          clientMutationId: 'device-1:attempt-0001'
        })
        expect(replay, label).toEqual(first)
        expect(database.getReport('all').totalAttempts, label).toBe(1)
        expect(database.getDashboard().wrongQuestions, label).toBe(1)
        expect(count(database, 'SELECT COUNT(*) AS count FROM sync_mutations'), label).toBe(1)
        const progressed = database
          .getActivePlan()!
          .items.filter((item) => item.completed > 0)
          .reduce((sum, item) => sum + item.completed, 0)
        expect(progressed, label).toBe(1)
        // 不带幂等键的提交照常落库
        database.submitAttempt({
          questionId: question.id,
          answer: ['答错'],
          durationSeconds: 3,
          mode: 'practice'
        })
        expect(database.getReport('all').totalAttempts, label).toBe(2)
        // 幂等键格式非法时拒绝，不留记录
        expect(() =>
          database.submitAttempt({
            questionId: question.id,
            answer: ['答错'],
            durationSeconds: 3,
            mode: 'practice',
            clientMutationId: '带 空格/斜杠'
          })
        ).toThrow('clientMutationId')
        expect(count(database, 'SELECT COUNT(*) AS count FROM sync_mutations'), label).toBe(1)
      }
    } finally {
      split.close()
    }
  })

  it('多个用户共享同一条只读题库连接：关闭其中一个不影响其余用户', () => {
    const shared = new DatabaseSync(catalogPath, { readOnly: true })
    const dataDir = join(vault.dir, 'server-data')
    const open = (userId: string): DatabaseService =>
      new DatabaseService(
        join(dataDir, 'users', `${userId}.sqlite`),
        dataDir,
        join(dataDir, 'backups'),
        {
          catalogPath,
          catalogDb: shared,
          catalogFingerprint: readCatalogSummary(catalogPath).fingerprint
        }
      )
    const a = open('user-a')
    const b = open('user-b')
    try {
      expect(a.catalogDb).toBe(shared)
      expect(b.catalogDb).toBe(shared)
      expect(a.userDb).not.toBe(b.userDb)
      a.submitAttempt({
        questionId: pick(a, 'q-1').id,
        answer: ['答错'],
        durationSeconds: 1,
        mode: 'practice'
      })
      // 学习数据各写各的库
      expect(b.getReport('all').totalAttempts).toBe(0)
      a.close()
      expect(b.listQuestions({ limit: 5000 })).toHaveLength(
        PARITY_XINGCE_COUNT + PARITY_SHENLUN_COUNT
      )
      expect(b.getQuestionFacets('xingce').years.sort()).toEqual([2023, 2024])
      // 已关闭的实例不再可用：纯题库读取走共享连接，也必须报「已关闭」而不是静默成功
      expect(() => a.getQuestion(pick(b, 'q-1').id)).toThrow('数据库已关闭')
      expect(() => a.getDashboard()).toThrow('数据库已关闭')
      expect(() => a.getQuestion(pick(b, 'q-1').id)).toThrow('数据库已关闭')
      // 重复关闭无害；共享连接仍由注入方持有，其余用户照常使用
      expect(() => a.close()).not.toThrow()
      expect(b.getQuestion(pick(b, 'q-1').id)!.id).toContain(':q-1')
    } finally {
      b.close()
      shared.close()
    }
  })

  it('用户库里若混入了题库表则拒绝打开（否则未限定的 questions 会读到过期的题库副本）', () => {
    const dataDir = join(vault.dir, 'server-data')
    mkdirSync(join(dataDir, 'users'), { recursive: true })
    const path = join(dataDir, 'users', 'legacy.sqlite')
    const legacy = new DatabaseService(path, dataDir, join(dataDir, 'backups'))
    legacy.close()
    expect(() => openSplit('legacy')).toThrow('不应包含题库表')
    // 失败的打开不留下锁住的连接：文件仍可正常删除
    unlinkSync(path)
    expect(existsSync(path)).toBe(false)
  })
})
