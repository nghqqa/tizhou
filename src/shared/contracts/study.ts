import { APP_ROUTES } from '../routes'
import { classifyShenlunType, type ShenlunMaterialQualityLevel } from '../shenlun'
import { isShenlunCategoryName } from '../study-constants'
import type { Difficulty, Question, QuestionType, Subject, VaultInfo } from './vault'

export interface QuestionFilter {
  subject?: Subject
  category?: string
  /** 多模块别名/组合筛选（如国省考配比抽题兼容「言语理解」与「言语理解与表达」） */
  categories?: string[]
  type?: QuestionType
  difficulty?: Difficulty
  year?: number
  region?: string
  paper?: string
  query?: string
  onlyWrong?: boolean
  onlyFavorite?: boolean
  onlyUnattempted?: boolean
  wrongCause?: string
  minWrongCount?: number
  limit?: number
}

export interface QuestionSummary {
  id: string
  subject: Subject
  category: string
  type: QuestionType
  difficulty: Difficulty
  source: string
  year?: number
  region?: string
  paper?: string
  stemPreview: string
  materialQuality?: ShenlunMaterialQualityLevel
  materialIssues?: string[]
  hasReferenceAnswer?: boolean
}

export interface QuestionFacets {
  years: number[]
  regions: string[]
  regionCounts?: Array<{ region: string; count: number }>
  papers: string[]
}

export interface PracticeSelection {
  mode: 'random' | 'sequence' | 'adaptive' | 'review'
  filter?: QuestionFilter
  count: number
  feedbackMode?: 'immediate' | 'summary'
  /** 指定题号列表直达练习（用于模考错题重刷、全局检索直达单题） */
  questionIds?: string[]
}

export interface PracticeSession {
  id: string
  mode: PracticeSelection['mode']
  feedbackMode: 'immediate' | 'summary'
  createdAt: string
  updatedAt: string
  questionIds: string[]
  questionSnapshots: Record<string, Question>
  currentIndex: number
  uncertainIds: string[]
  status: 'active' | 'completed' | 'abandoned'
}

export interface AttemptInput {
  questionId: string
  answer: string[]
  durationSeconds: number
  mode: 'practice' | 'review' | 'exam' | 'ai'
  sessionId?: string
  wrongCause?: string
  reviewFeedback?: 'forgot' | 'hard' | 'normal' | 'easy'
  /** 幂等键（离线补传用）：同一个键的作答只落一次库，重复提交返回首次的结果 */
  clientMutationId?: string
}

export interface AttemptResult {
  attemptId: string
  correct: boolean
  expected: string[]
  explanation: string
  nextReviewAt?: string
  mastered: boolean
  intervalDays?: number
  /** 供提交看解析后二次记忆评级幂等重算使用的作答前基线 */
  reviewBaseline?: { streak: number; stage: number; wrongCount: number }
}

export interface ReviewItem {
  question: Question
  dueAt: string
  wrongCount: number
  correctStreak: number
  reviewStage?: number
  lastWrongCause?: string
}

export interface QuestionLibraryItem {
  question: Question
  wrongCount: number
  correctStreak: number
  lastWrongCause?: string
  lastAttemptAt?: string
  dueAt?: string
  favorite: boolean
  note: string
  noteUpdatedAt?: string
}

export interface QuestionUserMeta {
  favorite: boolean
  note: string
  wrongCause?: string
}

export interface QuestionLibraryExportParams {
  tab: 'wrong' | 'favorite' | 'notes'
  category?: string
  wrongCause?: string
  query?: string
  minWrongCount?: number
  includeAnswers: boolean
  includeNotes: boolean
  format: 'markdown' | 'html' | 'pdf'
  /** 仅 PDF 导出使用：exam 为无答案/答案附后试卷版，annotated 为每题题解对照版 */
  pdfLayout?: 'exam' | 'annotated'
}

export interface ExamConfig {
  title: string
  subject: Subject
  durationMinutes: number
  questionCount: number
  filter?: QuestionFilter
  /** 分模块抽题配比（国省考仿真组卷与专项冲刺预设使用） */
  categoryQuotas?: Array<{ category: string; count: number }>
}

export interface ExamAnswer {
  questionId: string
  answer: string[]
  durationSeconds: number
}

export interface ExamSession {
  id: string
  title: string
  subject: Subject
  startedAt: string
  updatedAt: string
  finishedAt?: string
  durationMinutes: number
  questionIds: string[]
  questionSnapshots: Record<string, Question>
  answers: Record<string, ExamAnswer>
  /** 交卷时持久化保存的「不确定/蒙题」题号列表，供复盘页一键转入间隔复习 */
  uncertainIds?: string[]
  status: 'active' | 'finished' | 'abandoned'
  score?: number
  correctCount?: number
}

export interface ConstructedDraft {
  id: string
  promptId: string
  title: string
  content: string
  updatedAt: string
}

export interface ConstructedEvaluationMeta {
  questionType: '单一题' | '综合题' | '公文题' | '作文题'
  subType: string
  fullScore?: number
  convertedScore?: number
  tierLabel: string
  wordCount: number
  sheetCellCount: number
  wordLimitLabel?: string
  penalties?: string[]
}

export interface ConstructedEvaluation {
  id: string
  promptId: string
  score: number
  dimensions: Array<{ name: string; score: number; comment: string }>
  summary: string
  suggestions: string[]
  createdAt: string
  provider: string
  rubricMeta?: ConstructedEvaluationMeta
}

export interface ConstructedAttemptRecord {
  id: string
  promptId: string
  title: string
  content: string
  evaluation: ConstructedEvaluation
  createdAt: string
}

export type PlanItemType = 'read_knowledge' | 'official_practice' | 'official_review' | 'ai_variant'

export type DocumentBuckets = VaultInfo['documentBuckets']

/** 判断指定路由对应的文档分类是否已由服务端明确报告为 0 篇 */
export function isEmptyDocumentBucket(path: string, documentBuckets?: DocumentBuckets): boolean {
  if (!documentBuckets) return false
  return documentBuckets[path as keyof NonNullable<DocumentBuckets>] === 0
}

/** 将申论分类映射为 /shenlun-solution（带题型预选参数） */
export function buildShenlunSolutionRoute(category?: string): string {
  const trimmed = (category ?? '').trim()
  if (
    trimmed &&
    /大作文|作文|申发论述|文章写作|贯彻执行|应用文|公文|综合分析|综合题|归纳概括|提出对策|单一题|概括|对策/.test(
      trimmed
    )
  ) {
    return `${APP_ROUTES.shenlunSolution}?type=${encodeURIComponent(classifyShenlunType(trimmed))}`
  }
  return APP_ROUTES.shenlunSolution
}

function resolvePlanItemRouteBase(item: LearningPlanItem): string {
  if (item.route) return item.route
  const catQuery =
    item.category && item.category !== '综合能力'
      ? `&category=${encodeURIComponent(item.category)}`
      : ''
  switch (item.type) {
    case 'read_knowledge':
      return isShenlunCategoryName(item.category ?? '')
        ? APP_ROUTES.thinkingShenlun
        : APP_ROUTES.thinkingXingce
    case 'official_practice':
      return isShenlunCategoryName(item.category ?? '')
        ? buildShenlunSolutionRoute(item.category)
        : `${APP_ROUTES.practice}?mode=adaptive&count=${item.target || 10}${catQuery}`
    case 'official_review':
      return APP_ROUTES.review
    case 'ai_variant':
      return APP_ROUTES.aiTraining
    default:
      return APP_ROUTES.practice
  }
}

/** 根据计划项类型推导默认跳转路由（route 字段优先）；目标知识分类在线为空时回退到专项训练 */
export function planItemRoute(item: LearningPlanItem, documentBuckets?: DocumentBuckets): string {
  const baseRoute = resolvePlanItemRouteBase(item)
  if (item.type === 'read_knowledge' && isEmptyDocumentBucket(baseRoute, documentBuckets)) {
    if (isShenlunCategoryName(item.category ?? '')) {
      return buildShenlunSolutionRoute(item.category)
    }
    const catQuery =
      item.category && item.category !== '综合能力'
        ? `&category=${encodeURIComponent(item.category)}`
        : ''
    return `${APP_ROUTES.practice}?mode=adaptive&count=10${catQuery}`
  }
  return baseRoute
}

/** 计划项执行按钮文案 */
export function planItemActionLabel(
  item: LearningPlanItem,
  documentBuckets?: DocumentBuckets
): string {
  if (
    item.type === 'read_knowledge' &&
    isEmptyDocumentBucket(resolvePlanItemRouteBase(item), documentBuckets)
  ) {
    return '去训练'
  }
  switch (item.type) {
    case 'read_knowledge':
      return '去阅读'
    case 'official_practice':
      return '去训练'
    case 'official_review':
      return '去复习'
    case 'ai_variant':
      return '去变式'
    default:
      return '去执行'
  }
}

export interface LearningPlanItem {
  id: string
  day: number
  type: PlanItemType
  title: string
  category?: string
  target: number
  completed: number
  done: boolean
  /** 点击计划项时跳转的路由（按 type 自动推导，也可显式指定） */
  route?: string
}

export interface LearningPlan {
  id: string
  title: string
  createdAt: string
  startDate: string
  durationDays: number
  dailyMinutes: number
  status: 'preview' | 'active' | 'completed' | 'cancelled'
  focus: string[]
  items: LearningPlanItem[]
}

export interface DiagnosisResult {
  generatedAt: string
  totalAttempts: number
  accuracy: number
  averageDurationSeconds: number
  strengths: Array<{ category: string; accuracy: number; attempts: number }>
  weaknesses: Array<{ category: string; accuracy: number; attempts: number }>
  recommendations: string[]
}

export interface DashboardData {
  todayAttempts: number
  todayMinutes: number
  dailyTarget: number
  accuracy: number
  dueReviews: number
  wrongQuestions: number
  masteredQuestions: number
  totalQuestions: number
  studyStreak: number
  subjectMastery: Array<{ subject: Subject; accuracy: number; attempts: number }>
  activeExam?: ExamSession
  activePlan?: LearningPlan
  recentAttempts: Array<{
    id: string
    questionId: string
    questionTitle: string
    correct: boolean
    createdAt: string
  }>
  activity: Array<{ date: string; attempts: number; accuracy: number }>
}

export interface ConstructedAttemptSummary {
  count: number
  uniquePrompts: number
  average: number
  best: number
}

export interface ReportData {
  range: '7d' | '30d' | 'all'
  totalAttempts: number
  correctAttempts: number
  accuracy: number
  studyMinutes: number
  categoryStats: Array<{
    category: string
    attempts: number
    correct: number
    accuracy: number
    averageDurationSeconds: number
  }>
  dailyStats: Array<{ date: string; attempts: number; accuracy: number; minutes: number }>
  wrongCauses: Array<{ cause: string; count: number }>
  essaySummary?: ConstructedAttemptSummary
}
