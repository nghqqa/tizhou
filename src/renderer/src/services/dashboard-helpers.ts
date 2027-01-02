import type { DashboardData, Subject } from '../../../shared/contracts'
import { APP_ROUTES } from '../../../shared/routes'

export const DASHBOARD_SUBJECT_LABELS: Record<string, string> = {
  xingce: '行测',
  shenlun: '申论',
  common: '公基'
}

export type DashboardTaskState = 'empty-bank' | 'first-use' | 'weakest-focus' | 'goal-completed'

export interface WeakestSubject {
  subject: Subject
  label: string
  accuracy: number
  attempts: number
}

export interface DashboardActionLink {
  label: string
  to: string
}

export interface DashboardTodayPlan {
  state: DashboardTaskState
  eyebrow: string
  headline: string
  detail: string
  primaryAction: DashboardActionLink
  secondaryImportAction?: DashboardActionLink
  /** 本次首页推荐对应的科目（仅在该科目已被作为主推荐时提供，用于避免「科目掌握」重复按钮） */
  recommendedSubject?: Subject
  /** 本组推荐题量（与主按钮文案、预计耗时、练习配置预填题数严格同源；空题库时为 0） */
  recommendCount: number
  /** 本组预计耗时（分钟，与 recommendCount 同源；空题库时为 0） */
  estimatedMinutes: number
  /** 今日每日目标（已完成 / 目标 / 剩余 / 是否达成） */
  dailyGoal: {
    completed: number
    target: number
    remaining: number
    completedRatio: number
    achieved: boolean
    detail: string
  }
  /** 累计正确率说明 */
  accuracyDetail: string
  /** 今日投入说明（不含连续天数，连续天数仅在训练节奏显示） */
  minutesDetail: string
  /** 到期复习入口（工作台内容区唯一可点击入口；无到期时为 undefined） */
  dueReviewAction?: DashboardActionLink
  /** 无到期复习时的静默状态文案（仅在题库非空且无到期复习时提供） */
  noDueReviewNote?: string
}

export function getSubjectLabel(subject: string): string {
  return DASHBOARD_SUBJECT_LABELS[subject] ?? subject
}

export function findWeakestSubject(dashboard: DashboardData): WeakestSubject | undefined {
  const mastered = dashboard.subjectMastery.filter((item) => item.attempts > 0)
  if (!mastered.length) return undefined
  const weakest = mastered.reduce((best, item) => (item.accuracy < best.accuracy ? item : best))
  return {
    subject: weakest.subject,
    label: getSubjectLabel(weakest.subject),
    accuracy: weakest.accuracy,
    attempts: weakest.attempts
  }
}

export function estimatePracticeMinutes(count: number): number {
  if (count <= 0) return 0
  return Math.max(5, Math.round(count * 0.8))
}

export function buildPracticeRoute(options: {
  count: number
  subject?: Subject
  recommended?: string
}): string {
  const params = new URLSearchParams()
  params.set('mode', 'adaptive')
  params.set('count', String(options.count))
  if (options.subject) params.set('subject', options.subject)
  if (options.recommended) params.set('recommended', options.recommended)
  return `${APP_ROUTES.practice}?${params.toString()}`
}

export function buildDashboardTodayPlan(
  dashboard: DashboardData,
  options?: { canBuildKnowledge?: boolean }
): DashboardTodayPlan {
  const canBuildKnowledge = options?.canBuildKnowledge ?? true
  const target = Math.max(1, Math.round(dashboard.dailyTarget || 30))
  const completed = Math.max(0, Math.round(dashboard.todayAttempts))
  const remaining = Math.max(0, target - completed)
  const achieved = completed >= target
  const completedRatio = Math.min(1, completed / target)
  const extraCount = Math.max(0, completed - target)

  const hasAnyAttempt =
    completed > 0 ||
    dashboard.accuracy > 0 ||
    dashboard.subjectMastery.some((item) => item.attempts > 0)

  const accuracyDetail = hasAnyAttempt ? '全部有效作答' : '暂无作答记录'
  const minutesDetail =
    dashboard.todayMinutes > 0
      ? '今日累计作答用时'
      : completed > 0
        ? '今日作答不足 1 分钟'
        : '今日尚未作答'

  // 1. 题库为空：桌面端引导导入题库或连接本地知识库，网页端避免指向不可用的 /knowledge-builder
  if (dashboard.totalQuestions <= 0) {
    return {
      state: 'empty-bank',
      eyebrow: '准备题库',
      headline: '当前题库暂无题目',
      detail: canBuildKnowledge
        ? '先导入 PDF、Word 或 Markdown 资料，或在应用设置中连接本地知识库目录'
        : '当前在线题库暂无可用题目，请稍后刷新或查看应用设置中的题库状态',
      primaryAction: canBuildKnowledge
        ? {
            label: '导入题库',
            to: APP_ROUTES.knowledgeBuilder
          }
        : {
            label: '查看题库状态',
            to: APP_ROUTES.settings
          },
      secondaryImportAction: canBuildKnowledge
        ? {
            label: '连接本地题库',
            to: APP_ROUTES.settings
          }
        : undefined,
      recommendCount: 0,
      estimatedMinutes: 0,
      dailyGoal: {
        completed,
        target,
        remaining,
        completedRatio,
        achieved,
        detail: canBuildKnowledge ? '导入题库后开始记录' : '题库就绪后开始记录'
      },
      accuracyDetail,
      minutesDetail
    }
  }

  const weakest = findWeakestSubject(dashboard)
  const dailyGoalDetail = achieved
    ? extraCount > 0
      ? `今日目标已完成 · 已加练 ${extraCount} 题`
      : '今日目标已完成，可自愿加练'
    : `还差 ${remaining} 题`

  const dueReviewAction: DashboardActionLink | undefined =
    dashboard.dueReviews > 0
      ? { label: `复习 ${dashboard.dueReviews} 题`, to: APP_ROUTES.review }
      : undefined
  const noDueReviewNote = dashboard.dueReviews === 0 ? '暂无到期复习' : undefined

  // 2. 今日目标已完成：清晰告知已达成，仍提供自愿加练入口
  if (achieved) {
    const recommendCount = 10
    const estimatedMinutes = estimatePracticeMinutes(recommendCount)
    if (weakest) {
      return {
        state: 'goal-completed',
        eyebrow: '今日目标已完成 · 可选加练',
        headline: `加练${weakest.label}`,
        detail: `${weakest.label}正确率 ${weakest.accuracy}%（共作答 ${weakest.attempts} 次）· 本组约 ${estimatedMinutes} 分钟`,
        primaryAction: {
          label: `加练${weakest.label} ${recommendCount} 题`,
          to: buildPracticeRoute({
            count: recommendCount,
            subject: weakest.subject,
            recommended: weakest.label
          })
        },
        recommendedSubject: weakest.subject,
        recommendCount,
        estimatedMinutes,
        dailyGoal: {
          completed,
          target,
          remaining,
          completedRatio,
          achieved,
          detail: dailyGoalDetail
        },
        accuracyDetail,
        minutesDetail,
        dueReviewAction,
        noDueReviewNote
      }
    }

    return {
      state: 'goal-completed',
      eyebrow: '今日目标已完成 · 可选加练',
      headline: '自愿加练一组',
      detail: `今日计划已达成，可继续保持手感 · 本组约 ${estimatedMinutes} 分钟`,
      primaryAction: {
        label: `加练 ${recommendCount} 题`,
        to: buildPracticeRoute({ count: recommendCount })
      },
      recommendCount,
      estimatedMinutes,
      dailyGoal: {
        completed,
        target,
        remaining,
        completedRatio,
        achieved,
        detail: dailyGoalDetail
      },
      accuracyDetail,
      minutesDetail,
      dueReviewAction,
      noDueReviewNote
    }
  }

  // 3. 已识别薄弱科目：直接推荐薄弱科目与同源题量
  if (weakest) {
    const recommendCount = Math.min(12, remaining || 10)
    const estimatedMinutes = estimatePracticeMinutes(recommendCount)
    return {
      state: 'weakest-focus',
      eyebrow: '今日补强',
      headline: weakest.label,
      detail: `${weakest.label}正确率 ${weakest.accuracy}%（共作答 ${weakest.attempts} 次）· 本组约 ${estimatedMinutes} 分钟`,
      primaryAction: {
        label: `练${weakest.label} ${recommendCount} 题`,
        to: buildPracticeRoute({
          count: recommendCount,
          subject: weakest.subject,
          recommended: weakest.label
        })
      },
      recommendedSubject: weakest.subject,
      recommendCount,
      estimatedMinutes,
      dailyGoal: {
        completed,
        target,
        remaining,
        completedRatio,
        achieved,
        detail: dailyGoalDetail
      },
      accuracyDetail,
      minutesDetail,
      dueReviewAction,
      noDueReviewNote
    }
  }

  // 4. 首次使用（有题库、尚无作答历史）
  const recommendCount = Math.min(10, remaining || 10)
  const estimatedMinutes = estimatePracticeMinutes(recommendCount)
  return {
    state: 'first-use',
    eyebrow: '首组训练',
    headline: '完成第一组训练',
    detail: `暂无作答记录，完成本组后自动识别薄弱科目 · 本组约 ${estimatedMinutes} 分钟`,
    primaryAction: {
      label: `开始首组 ${recommendCount} 题`,
      to: buildPracticeRoute({ count: recommendCount })
    },
    recommendCount,
    estimatedMinutes,
    dailyGoal: {
      completed,
      target,
      remaining,
      completedRatio,
      achieved,
      detail: dailyGoalDetail
    },
    accuracyDetail,
    minutesDetail,
    dueReviewAction,
    noDueReviewNote
  }
}
