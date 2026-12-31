import { copyFileSync, existsSync, mkdirSync, unlinkSync } from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'
import type {
  AiConversation,
  AiMessage,
  AiTrainingRecord,
  AppSettings,
  AttemptInput,
  AttemptResult,
  BackupInfo,
  ConstructedAttemptRecord,
  ConstructedDraft,
  DashboardData,
  ExamAnswer,
  ExamConfig,
  ExamSession,
  KnowledgeDocument,
  LearnerMemory,
  LearningPlan,
  PaperProgressItem,
  PracticeSelection,
  PracticeSession,
  Question,
  QuestionFacets,
  QuestionLibraryItem,
  QuestionSummary,
  QuestionUserMeta,
  ReportData,
  ReviewItem,
  ShenlunPaperSummary,
  StudySnippet,
  Subject,
  VaultIndexResult,
  VaultInfo,
  VaultSnapshotInfo
} from '../../shared/contracts'
import { localDateKeyOf } from '../utils/common'
import * as analyticsRepo from './db/analytics-repo'
import {
  type QuestionListFilter,
  type QuestionPoolMeta,
  type QuestionPoolRef,
  type Row,
  type VaultQueryCaches,
  runInTransaction
} from './db/mappers'
import { migrateDatabase, openDatabase, reconcileWithCatalog } from './db/migrations'
import * as questionRepo from './db/question-repo'
import { openCatalogDatabase, openSplitUserDatabase } from './db/split-database'
import * as studyRepo from './db/study-repo'
import * as systemRepo from './db/system-repo'

export { localDateKeyOf }
export type { Row }

export interface DatabaseOpenOptions {
  /** 只读题库文件路径：传入即进入分库模式（服务端每个用户一份学习库，题库全体共享） */
  catalogPath?: string
  /** 已打开的只读题库连接，多个用户共用一条；缺省时本实例自己打开并在关闭时释放 */
  catalogDb?: DatabaseSync
  /** 题库内容指纹：分库模式下用户库记录的指纹与它不一致时，清理题库里已下架题目的学习记录 */
  catalogFingerprint?: string
}

/** 这些筛选条件要查用户表（错题、收藏、作答记录），分库模式下必须走看得到用户表的连接 */
function touchesUserTables(
  filter:
    | {
        onlyWrong?: boolean
        onlyFavorite?: boolean
        onlyUnattempted?: boolean
        wrongCause?: string
        minWrongCount?: number
      }
    | undefined
): boolean {
  return Boolean(
    filter?.onlyWrong ||
    filter?.onlyFavorite ||
    filter?.onlyUnattempted ||
    filter?.wrongCause?.trim() ||
    (filter?.minWrongCount && filter.minWrongCount > 0)
  )
}

export class DatabaseService {
  /**
   * 分库模式下的只读题库连接；单库模式（桌面端）为 undefined，题库与用户数据在同一个文件里。
   * 分库模式下它是题库文件的只读连接，全体用户共享
   */
  private readonly splitCatalogDb: DatabaseSync | undefined
  /** 分库模式下本实例自己打开的题库连接（关闭时需要释放）；外部注入的共享连接不归本实例管 */
  private readonly ownedCatalogDb: DatabaseSync | undefined
  /** 用户学习库连接；单库模式下同时也是题库连接 */
  private connection: DatabaseSync | undefined
  private closed = false
  private readonly caches: VaultQueryCaches = {
    facets: new Map(),
    shenlunQuality: null,
    poolDerived: null
  }

  constructor(
    readonly databasePath: string,
    readonly dataDirectory: string,
    readonly backupDirectory: string,
    options: DatabaseOpenOptions = {}
  ) {
    if (!options.catalogPath) {
      mkdirSync(dataDirectory, { recursive: true })
      mkdirSync(backupDirectory, { recursive: true })
      this.connection = openDatabase(this.databasePath)
      migrateDatabase(this.connection)
      this.splitCatalogDb = undefined
      this.ownedCatalogDb = undefined
      return
    }
    // 外部注入的共享题库连接由注入方负责关闭；只有自己打开的那条才在 close() 里释放
    this.splitCatalogDb =
      options.catalogDb ?? (this.ownedCatalogDb = openCatalogDatabase(options.catalogPath))
    try {
      this.connection = openSplitUserDatabase(this.databasePath, options.catalogPath)
      if (options.catalogFingerprint !== undefined)
        reconcileWithCatalog(this.connection, options.catalogFingerprint)
    } catch (error) {
      // 用户库打不开（文件损坏、混入了题库表等）时，自己打开的题库连接不能跟着泄漏
      this.ownedCatalogDb?.close()
      this.closed = true
      throw error
    }
  }

  /** 用户学习库连接。已关闭后一律报「数据库已关闭」：
   *  分库模式下纯题库读取走的是共享连接，关闭后不会像用户表那样自己报错，必须在这里统一拦住 */
  private get handle(): DatabaseSync {
    if (this.closed || !this.connection) throw new Error('数据库已关闭')
    return this.connection
  }

  /**
   * 只读题库连接：题库注册、题目与知识文档都在这里。
   * 单库模式与 userDb 是同一条连接；分库模式是题库文件的只读连接
   */
  get catalogDb(): DatabaseSync {
    return this.closed ? this.handle : (this.splitCatalogDb ?? this.handle)
  }

  /**
   * 用户学习库连接：作答、错题、笔记、模考、模型凭据与设置。
   * 分库模式下题库已以只读方式挂载为 catalog，跨库 JOIN 直接在这条连接上执行，SQL 与单库模式完全一致
   */
  get userDb(): DatabaseSync {
    return this.handle
  }

  /** userDb 的旧名：此前是私有字段，既有测试经类型断言取用它，保留取值器以兼容 */
  get db(): DatabaseSync {
    return this.handle
  }

  /** 分库模式：题库与用户数据在两个文件里，题库只读。桌面端恒为 false */
  get isSplit(): boolean {
    return this.splitCatalogDb !== undefined
  }

  /** 是否支持本地备份与恢复：分库模式面向服务端多用户，学习库由服务端统一管理 */
  get backupsEnabled(): boolean {
    return !this.isSplit
  }

  /** 关闭连接；重复调用无害 */
  close(): void {
    if (this.closed) return
    this.closed = true
    try {
      this.connection?.close()
    } finally {
      this.ownedCatalogDb?.close()
    }
  }

  transaction<T>(operation: () => T): T {
    return runInTransaction(this.handle, operation)
  }

  /** 纯题库查询走哪条连接：带错题、收藏、未做等用户表筛选条件时必须用看得到用户数据的连接，
   *  其余走共享的只读题库连接（分库模式下全体用户共用一份页缓存） */
  private catalogRead(filter?: {
    onlyWrong?: boolean
    onlyFavorite?: boolean
    onlyUnattempted?: boolean
    wrongCause?: string
    minWrongCount?: number
  }): DatabaseSync {
    return touchesUserTables(filter) ? this.handle : this.catalogDb
  }

  /** 分库模式的题库是只读文件：改写题库内容的操作直接拒绝，不留给 SQLite 报底层错误 */
  private assertCatalogWritable(): void {
    if (this.isSplit) throw new Error('服务端题库为只读，不支持修改题库内容')
  }

  /** 备份与恢复是桌面端对本机文件的操作，服务端的学习库不走这条路 */
  private assertBackupsEnabled(): void {
    if (!this.backupsEnabled) throw new Error('服务端模式不支持本地备份与恢复')
  }

  getSetting<T>(key: string, fallback: T): T {
    return systemRepo.getSetting(this.handle, key, fallback)
  }

  setSetting<T>(key: string, value: T): void {
    systemRepo.setSetting(this.handle, key, value)
  }

  /** 读写 app_meta 内部迁移标记（与用户设置分表） */
  getMeta(key: string): string | undefined {
    return systemRepo.getAppMeta(this.handle, key)
  }

  setMeta(key: string, value: string): void {
    systemRepo.setAppMeta(this.handle, key, value)
  }

  getAppSettings(): AppSettings {
    return systemRepo.getAppSettings(this.handle)
  }

  saveAppSettings(patch: Partial<AppSettings>): AppSettings {
    return systemRepo.saveAppSettings(this.handle, patch)
  }

  upsertVault(vault: VaultInfo, active = true): void {
    this.assertCatalogWritable()
    questionRepo.upsertVault(this.handle, vault, active)
    // 题库内容/活动库已变化：与 switchVault、replaceVaultContent 一致地清空查询缓存
    questionRepo.clearVaultQueryCaches(this.caches, this.catalogDb)
  }

  private annotateVault(vault: VaultInfo): VaultInfo {
    const publicVaultId = this.getMeta('public_bank_vault_id')
    return publicVaultId && vault.id === publicVaultId ? { ...vault, readOnly: true } : vault
  }

  getActiveVault(): VaultInfo | undefined {
    const active = questionRepo.getActiveVault(this.catalogDb)
    return active ? this.annotateVault(active) : undefined
  }

  listVaults(): VaultInfo[] {
    return questionRepo.listVaults(this.catalogDb).map((vault) => this.annotateVault(vault))
  }

  switchVault(id: string): VaultInfo {
    this.assertCatalogWritable()
    return this.annotateVault(questionRepo.switchVault(this.handle, id, this.caches))
  }

  importCatalogVault(params: {
    catalogPath: string
    vault: VaultInfo
    parseVersion: number
    publicBankStateJson: string
  }): {
    added: number
    updated: number
    removed: number
    questionCount: number
    documentCount: number
  } {
    this.assertCatalogWritable()
    return questionRepo.importCatalogVault(this.handle, this.caches, params)
  }

  clearVaultQueryCaches(): void {
    questionRepo.clearVaultQueryCaches(this.caches, this.catalogDb)
  }

  clearActiveVaultWarnings(): void {
    this.assertCatalogWritable()
    questionRepo.clearActiveVaultWarnings(this.handle)
  }

  listVaultQuestionIndexMeta(vaultId: string) {
    return questionRepo.listVaultQuestionIndexMeta(this.catalogDb, vaultId)
  }

  replaceVaultContent(
    vault: VaultInfo,
    questions: Array<
      | Question
      | {
          id: string
          contentHash: string
          filePath?: string
          fileMtimeMs?: number
          fileSize?: number
          _reused: true
        }
    >,
    documents: KnowledgeDocument[],
    captureSnapshot = true
  ): { added: number; updated: number; removed: number } {
    this.assertCatalogWritable()
    return questionRepo.replaceVaultContent(
      this.handle,
      this.caches,
      vault,
      questions,
      documents,
      captureSnapshot
    )
  }

  listQuestionSummaries(filter: QuestionListFilter = {}): QuestionSummary[] {
    return questionRepo.listQuestionSummaries(this.catalogRead(filter), this.caches, filter)
  }

  listQuestions(filter: QuestionListFilter = {}): Question[] {
    return questionRepo.listQuestions(this.catalogRead(filter), filter)
  }

  /** 练习抽题池：与 listQuestions 同过滤，不设人为题量上限——
   *  超五万题的大型题库全库采样时也不因 LIMIT 截断而漏抽旧题 */
  listQuestionsForPool(filter: QuestionListFilter = {}): Question[] {
    return questionRepo.listQuestionsForPool(this.catalogRead(filter), filter)
  }

  /** 两阶段抽题第一阶段：仅读取轻量分组与排序元数据，彻底避免全库大字段水合引发的内存暴涨 */
  listQuestionPoolMeta(
    filter: QuestionListFilter = {},
    options: { includeTags?: boolean } = {}
  ): QuestionPoolMeta[] {
    return questionRepo.listQuestionPoolMeta(
      this.catalogRead(filter),
      this.caches,
      this.catalogDb,
      filter,
      options
    )
  }

  /** 离线题包轻量抽样池：只读取 id / groupId / groupOrder */
  listQuestionPoolRefs(filter: QuestionListFilter = {}): QuestionPoolRef[] {
    return questionRepo.listQuestionPoolRefs(this.catalogRead(filter), filter)
  }

  /** 原卷组卷专用：按 papers 复现记录取整卷题目并按卷内题号排序，
   *  不经 listQuestions 的 5000 截断（大题库的旧年份真题卷不能被截掉） */
  listQuestionsByPaper(paper: string): Question[] {
    return questionRepo.listQuestionsByPaper(this.catalogDb, paper)
  }

  getQuestion(id: string): Question | undefined {
    return questionRepo.getQuestion(this.catalogDb, id)
  }

  upsertSingleQuestion(vaultId: string, question: Question): void {
    this.assertCatalogWritable()
    questionRepo.upsertSingleQuestion(this.handle, this.caches, vaultId, question)
  }

  /** 错题本 / 收藏夹 / 笔记库全景查询：限定当前活动知识库，支持按模块、顽固次数、错因与关键词过滤 */
  listQuestionLibrary(params: {
    tab: 'wrong' | 'favorite' | 'notes'
    category?: string
    categories?: string[]
    wrongCause?: string
    query?: string
    minWrongCount?: number
    limit?: number
  }): QuestionLibraryItem[] {
    return questionRepo.listQuestionLibrary(this.handle, params)
  }

  /** 按题号顺序批量取题（用于模考错题重刷、全局检索直达单题），自动去重并保序 */
  getQuestionsByIds(ids: string[]): Question[] {
    return questionRepo.getQuestionsByIds(this.catalogDb, ids)
  }

  /** 批量获取题目用户元数据（收藏 / 笔记 / 最近错因），供模考复盘页一次 IPC 拉齐 */
  getQuestionsUserMeta(questionIds: string[]): Record<string, QuestionUserMeta> {
    return questionRepo.getQuestionsUserMeta(this.handle, questionIds)
  }

  /** 更新错题的错因标注（仅对已入错题表或存在题目记录的题生效） */
  setWrongQuestionCause(questionId: string, wrongCause: string): void {
    questionRepo.setWrongQuestionCause(this.handle, questionId, wrongCause)
  }

  listAiConversations(limit = 50): AiConversation[] {
    return systemRepo.listAiConversations(this.handle, limit)
  }

  saveAiConversation(input: {
    id?: string
    title: string
    questionId?: string
    messages: AiMessage[]
  }): AiConversation {
    return systemRepo.saveAiConversation(this.handle, input)
  }

  deleteAiConversation(id: string): void {
    systemRepo.deleteAiConversation(this.handle, id)
  }

  listLearnerMemories(onlyEnabled = false): LearnerMemory[] {
    return systemRepo.listLearnerMemories(this.handle, onlyEnabled)
  }

  saveLearnerMemory(input: {
    id?: string
    category: string
    content: string
    evidence?: string
    source?: 'agent' | 'user'
  }): LearnerMemory {
    return systemRepo.saveLearnerMemory(this.handle, input)
  }

  toggleLearnerMemory(id: string, enabled: boolean): LearnerMemory {
    return systemRepo.toggleLearnerMemory(this.handle, id, enabled)
  }

  deleteLearnerMemory(id: string): void {
    systemRepo.deleteLearnerMemory(this.handle, id)
  }

  /** 整库题目一次取出（供快照与增量索引复用未变文件的记录） */
  listVaultQuestions(vaultId: string): Question[] {
    return questionRepo.listVaultQuestions(this.catalogDb, vaultId)
  }

  /** 汇总真题卷列表：每卷在当前活动知识库中的可用题量（联考共用题去重后按复现记录聚合）。
   *  题量不足 30 的卷不返回：与 exam.createPaper 的组卷校验及模考页描述保持同一口径 */
  listPapers(): Array<{ paper: string; count: number; year?: number }> {
    return questionRepo.listPapers(this.catalogDb)
  }

  listShenlunPapers(): ShenlunPaperSummary[] {
    return questionRepo.listShenlunPapers(this.catalogDb)
  }

  listShenlunQuestionsByPaper(paper: string): Question[] {
    return questionRepo.listShenlunQuestionsByPaper(this.catalogDb, paper)
  }

  listPaperProgressMatrix(subject?: Subject): PaperProgressItem[] {
    return questionRepo.listPaperProgressMatrix(this.handle, subject)
  }

  /** 轻量去重签名：只取题干/材料/选项列，供题库导入前比对（8k+ 题秒级） */
  listQuestionSignatures(vaultId: string): string[] {
    return questionRepo.listQuestionSignatures(this.catalogDb, vaultId)
  }

  listDocuments(filter: { subject?: string; kind?: string; query?: string }): KnowledgeDocument[] {
    return questionRepo.listDocuments(this.catalogDb, filter)
  }

  listVaultSnapshots(vaultId: string): VaultSnapshotInfo[] {
    return questionRepo.listVaultSnapshots(this.catalogDb, vaultId)
  }

  rollbackVaultSnapshot(snapshotId: string): VaultIndexResult {
    this.assertCatalogWritable()
    return questionRepo.rollbackVaultSnapshot(this.handle, this.caches, snapshotId)
  }

  listCategories(
    filterOrSubject?: string | Omit<QuestionListFilter, 'category' | 'categories' | 'limit'>
  ): Array<{ name: string; count: number }> {
    const filter = typeof filterOrSubject === 'string' ? undefined : filterOrSubject
    return questionRepo.listCategories(this.catalogRead(filter), filterOrSubject)
  }

  getQuestionFacets(subject?: string, region?: string): QuestionFacets {
    return questionRepo.getQuestionFacets(this.catalogDb, this.caches, subject, region)
  }

  /** 对当前活动题库批量规整/补齐地区标签（不改文件、不改题目 ID） */
  normalizeActiveVaultRegions(): { updated: number } {
    this.assertCatalogWritable()
    return questionRepo.normalizeActiveVaultRegions(this.handle, this.caches)
  }

  findSimilarQuestions(questionId: string, limit = 5): Question[] {
    return questionRepo.findSimilarQuestions(this.catalogDb, questionId, limit)
  }

  getRecentAttemptQuestionIds(limit = 100): string[] {
    return studyRepo.getRecentAttemptQuestionIds(this.handle, limit)
  }

  getAttemptedQuestionIds(): Set<string> {
    return studyRepo.getAttemptedQuestionIds(this.handle)
  }

  createPracticeSession(selection: PracticeSelection, questions: Question[]): PracticeSession {
    return studyRepo.createPracticeSession(this.handle, selection, questions)
  }

  getActivePracticeSession(mode: 'practice' | 'review'): PracticeSession | undefined {
    return studyRepo.getActivePracticeSession(this.handle, mode)
  }

  /** 会话已持久化的作答记录（汇总模式恢复时重建内存态结果用），按提交顺序返回 */
  getSessionAttempts(
    sessionId: string
  ): Array<{ questionId: string; answer: string[]; correct: boolean }> {
    return studyRepo.getSessionAttempts(this.handle, sessionId)
  }

  updatePracticeSession(
    id: string,
    patch: { currentIndex?: number; uncertainIds?: string[]; appendQuestionIds?: string[] }
  ): PracticeSession {
    return studyRepo.updatePracticeSession(this.handle, id, patch)
  }

  completePracticeSession(id: string, abandoned = false): PracticeSession {
    return studyRepo.completePracticeSession(this.handle, id, abandoned)
  }

  submitAttempt(input: AttemptInput): AttemptResult {
    const { result, replayed } = studyRepo.submitAttemptOnce(this.handle, input)
    // 重复提交（离线补传重试）返回的是首次结果，学习计划进度不能再跟着加一次
    if (!replayed && (input.mode === 'practice' || input.mode === 'review')) {
      const question = this.getQuestion(input.questionId)
      try {
        analyticsRepo.syncActivePlanProgress(this.handle, {
          type: input.mode === 'review' ? 'official_review' : 'official_practice',
          category: question?.category,
          delta: 1
        })
      } catch {
        /* 计划联动异常不阻断作答提交主链路 */
      }
    }
    return result
  }

  rateReviewAttempt(params: {
    questionId: string
    feedback: 'forgot' | 'hard' | 'normal' | 'easy'
    baselineStreak?: number
    baselineStage?: number
  }) {
    return studyRepo.rateReviewAttempt(this.handle, params)
  }

  enqueueReviewQuestions(questionIds: string[], reason?: string) {
    return studyRepo.enqueueReviewQuestions(this.handle, questionIds, reason)
  }

  getActiveReviewQueueIds(questionIds: string[]): Set<string> {
    return studyRepo.getActiveReviewQueueIds(this.handle, questionIds)
  }

  setFavorite(questionId: string, favorite: boolean): void {
    studyRepo.setFavorite(this.handle, questionId, favorite)
  }

  isFavorite(questionId: string): boolean {
    return studyRepo.isFavorite(this.handle, questionId)
  }

  saveNote(questionId: string, content: string): void {
    studyRepo.saveNote(this.handle, questionId, content)
  }

  getNote(questionId: string): string {
    return studyRepo.getNote(this.handle, questionId)
  }

  getDueReviews(limit = 100): ReviewItem[] {
    return studyRepo.getDueReviews(this.handle, limit)
  }

  createExam(config: ExamConfig, questions: Question[]): ExamSession {
    return studyRepo.createExam(this.handle, config, questions)
  }

  getActiveExam(): ExamSession | undefined {
    return studyRepo.getActiveExam(this.handle)
  }

  saveExamAnswer(examId: string, answer: ExamAnswer): ExamSession {
    return studyRepo.saveExamAnswer(this.handle, examId, answer)
  }

  finishExam(examId: string, uncertainIds?: string[]): ExamSession {
    return studyRepo.finishExam(this.handle, examId, uncertainIds)
  }

  abandonExam(examId: string): ExamSession {
    return studyRepo.abandonExam(this.handle, examId)
  }

  getExamById(id: string): ExamSession | undefined {
    return studyRepo.getExamById(this.handle, id)
  }

  listExams(): ExamSession[] {
    return studyRepo.listExams(this.handle)
  }

  saveDraft(draft: Omit<ConstructedDraft, 'updatedAt'>): ConstructedDraft {
    return studyRepo.saveDraft(this.handle, draft)
  }

  getDraft(id: string): ConstructedDraft | undefined {
    return studyRepo.getDraft(this.handle, id)
  }

  saveConstructedAttempt(payload: {
    id: string
    promptId: string
    title: string
    content: string
    evaluation: unknown
    createdAt: string
  }): void {
    studyRepo.saveConstructedAttempt(this.handle, payload)
  }

  saveSelfCheckConstructed(input: {
    promptId: string
    title: string
    content: string
    hitPoints: string[]
    totalPoints: number
    score: number
  }): ConstructedAttemptRecord {
    return studyRepo.saveSelfCheckConstructed(this.handle, input)
  }

  listConstructedAttempts(params?: {
    promptId?: string
    limit?: number
    range?: ReportData['range']
  }): ConstructedAttemptRecord[] {
    return studyRepo.listConstructedAttempts(this.handle, params)
  }

  getConstructedAttemptSummary(
    range: ReportData['range'] = 'all'
  ): NonNullable<ReportData['essaySummary']> {
    return studyRepo.getConstructedAttemptSummary(this.handle, range)
  }

  listStudySnippets(params?: { kind?: 'norm' | 'quote'; query?: string }): StudySnippet[] {
    return studyRepo.listStudySnippets(this.handle, params)
  }

  saveStudySnippet(input: {
    id?: string
    kind: 'norm' | 'quote'
    title: string
    content: string
    sourceDocId?: string
    tags?: string[]
  }): StudySnippet {
    return studyRepo.saveStudySnippet(this.handle, input)
  }

  deleteStudySnippet(id: string): boolean {
    return studyRepo.deleteStudySnippet(this.handle, id)
  }

  getDashboard(): DashboardData {
    return analyticsRepo.getDashboard(this.handle)
  }

  getReport(range: ReportData['range']): ReportData {
    return analyticsRepo.getReport(this.handle, range)
  }

  savePlan(plan: LearningPlan): LearningPlan {
    return analyticsRepo.savePlan(this.handle, plan)
  }

  getActivePlan(): LearningPlan | undefined {
    return analyticsRepo.getActivePlan(this.handle)
  }

  completePlanItem(planId: string, itemId: string, completed: number): LearningPlan {
    return analyticsRepo.completePlanItem(this.handle, planId, itemId, completed)
  }

  recordPlanRead(category?: string, minutes = 10): LearningPlan | undefined {
    return analyticsRepo.syncActivePlanProgress(this.handle, {
      type: 'read_knowledge',
      category,
      delta: Math.max(1, Math.round(minutes))
    })
  }

  cancelPlan(planId: string): void {
    analyticsRepo.cancelPlan(this.handle, planId)
  }

  getAiRecord(): Row | undefined {
    return systemRepo.getAiRecord(this.handle)
  }

  saveAiRecord(
    payloadJson: string,
    encryptedKey: string | null,
    verified: boolean,
    lastCheckedAt?: string,
    lastError?: string,
    clearKey = false
  ): void {
    systemRepo.saveAiRecord(
      this.handle,
      payloadJson,
      encryptedKey,
      verified,
      lastCheckedAt,
      lastError,
      clearKey
    )
  }

  clearAiCredential(): void {
    systemRepo.clearAiCredential(this.handle)
  }

  getVlmRecord(): Row | undefined {
    return systemRepo.getVlmRecord(this.handle)
  }

  saveVlmRecord(
    payloadJson: string,
    encryptedKey: string | null,
    verified: boolean,
    lastCheckedAt?: string,
    lastError?: string,
    clearKey = false
  ): void {
    systemRepo.saveVlmRecord(
      this.handle,
      payloadJson,
      encryptedKey,
      verified,
      lastCheckedAt,
      lastError,
      clearKey
    )
  }

  clearVlmCredential(): void {
    systemRepo.clearVlmCredential(this.handle)
  }

  saveAiTrainingRecord(
    input: Omit<AiTrainingRecord, 'id' | 'correct' | 'createdAt'>
  ): AiTrainingRecord {
    const record = systemRepo.saveAiTrainingRecord(this.handle, input)
    try {
      analyticsRepo.syncActivePlanProgress(this.handle, { type: 'ai_variant', delta: 1 })
    } catch {
      /* 计划联动异常不阻断变式训练记录 */
    }
    return record
  }

  listAiTrainingRecords(): AiTrainingRecord[] {
    return systemRepo.listAiTrainingRecords(this.handle)
  }

  getIntegrationRecord(): Row | undefined {
    return systemRepo.getIntegrationRecord(this.handle)
  }

  saveIntegrationRecord(payloadJson: string): void {
    systemRepo.saveIntegrationRecord(this.handle, payloadJson)
  }

  createBackup(reason: BackupInfo['reason'] = 'manual'): BackupInfo {
    this.assertBackupsEnabled()
    return systemRepo.createBackup(this.handle, this.databasePath, this.backupDirectory, reason)
  }

  createAutomaticBackupIfChanged(): BackupInfo | undefined {
    this.assertBackupsEnabled()
    return systemRepo.createAutomaticBackupIfChanged(
      this.handle,
      this.databasePath,
      this.backupDirectory
    )
  }

  listBackups(): BackupInfo[] {
    return systemRepo.listBackups(this.backupDirectory)
  }

  restoreBackup(path: string): void {
    this.assertBackupsEnabled()
    const resolved = this.listBackups().find((backup) => backup.path === path)
    if (!resolved) throw new Error('只能恢复由本应用创建且仍位于备份目录中的备份')
    systemRepo.validateBackup(resolved.path)
    const recovery = this.createBackup('pre-restore')
    this.handle.close()
    try {
      for (const suffix of ['-wal', '-shm']) {
        const sidecar = `${this.databasePath}${suffix}`
        if (existsSync(sidecar)) unlinkSync(sidecar)
      }
      copyFileSync(resolved.path, this.databasePath)
      this.connection = openDatabase(this.databasePath)
      migrateDatabase(this.handle)
      if (this.integrityCheck() !== 'ok') throw new Error('恢复后的数据库完整性检查未通过')
      questionRepo.clearVaultQueryCaches(this.caches, this.catalogDb)
    } catch (error) {
      try {
        this.connection?.close()
      } catch {
        // 忽略已关闭的连接
      }
      for (const suffix of ['-wal', '-shm']) {
        const sidecar = `${this.databasePath}${suffix}`
        if (existsSync(sidecar)) unlinkSync(sidecar)
      }
      copyFileSync(recovery.path, this.databasePath)
      this.connection = openDatabase(this.databasePath)
      migrateDatabase(this.handle)
      questionRepo.clearVaultQueryCaches(this.caches, this.catalogDb)
      throw new Error(
        `恢复失败，已自动回到操作前快照：${error instanceof Error ? error.message : '未知错误'}`
      )
    }
  }

  pruneBackups(retention: number): void {
    systemRepo.pruneBackups(this.backupDirectory, retention)
  }

  integrityCheck(): string {
    return systemRepo.integrityCheck(this.handle)
  }

  databaseSize(): number {
    return systemRepo.databaseSize(this.databasePath)
  }

  resetLearningData(): void {
    systemRepo.resetLearningData(this.handle)
  }
}
