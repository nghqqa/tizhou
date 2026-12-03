import { describe, expect, it } from 'vitest'
import type { DashboardData } from '../src/shared/contracts'
import {
  buildDashboardTodayPlan,
  buildPracticeRoute,
  estimatePracticeMinutes,
  findWeakestSubject
} from '../src/renderer/src/services/dashboard-helpers'

function makeDashboard(overrides: Partial<DashboardData> = {}): DashboardData {
  return {
    todayAttempts: 0,
    todayMinutes: 0,
    dailyTarget: 30,
    accuracy: 0,
    dueReviews: 0,
    wrongQuestions: 0,
    masteredQuestions: 0,
    totalQuestions: 120,
    studyStreak: 0,
    subjectMastery: [],
    recentAttempts: [],
    activity: [],
    ...overrides
  }
}

describe('dashboard-helpers（今日工作台五态与推荐同源）', () => {
  it('验收主场景：0 / 30 题、行测正确率 25%（12 次作答）、到期复习 8 题', () => {
    const plan = buildDashboardTodayPlan(
      makeDashboard({
        todayAttempts: 0,
        dailyTarget: 30,
        accuracy: 25,
        dueReviews: 8,
        wrongQuestions: 9,
        totalQuestions: 200,
        subjectMastery: [
          { subject: 'xingce', attempts: 12, accuracy: 25 },
          { subject: 'shenlun', attempts: 4, accuracy: 75 }
        ]
      })
    )

    expect(plan.state).toBe('weakest-focus')
    expect(plan.recommendedSubject).toBe('xingce')
    expect(plan.recommendCount).toBe(12)
    expect(plan.estimatedMinutes).toBe(10)
    expect(plan.primaryAction.label).toBe('练行测 12 题')
    expect(plan.detail).toBe('行测正确率 25%（共作答 12 次）· 本组约 10 分钟')

    const parsed = new URL(plan.primaryAction.to, 'http://localhost')
    expect(parsed.pathname).toBe('/practice')
    expect(parsed.searchParams.get('mode')).toBe('adaptive')
    expect(parsed.searchParams.get('subject')).toBe('xingce')
    expect(parsed.searchParams.get('count')).toBe('12')
    expect(parsed.searchParams.get('recommended')).toBe('行测')

    expect(plan.dailyGoal).toEqual({
      completed: 0,
      target: 30,
      remaining: 30,
      completedRatio: 0,
      achieved: false,
      detail: '还差 30 题'
    })
    expect(plan.dueReviewAction).toEqual({ label: '复习 8 题', to: '/review' })
    expect(plan.noDueReviewNote).toBeUndefined()
  })

  it('剩余目标不足 12 题时：按钮文案、预计耗时与预填题数保持同源', () => {
    const plan = buildDashboardTodayPlan(
      makeDashboard({
        todayAttempts: 25,
        todayMinutes: 18,
        dailyTarget: 30,
        accuracy: 60,
        dueReviews: 0,
        subjectMastery: [{ subject: 'xingce', attempts: 25, accuracy: 60 }]
      })
    )

    expect(plan.state).toBe('weakest-focus')
    expect(plan.recommendCount).toBe(5)
    expect(plan.estimatedMinutes).toBe(5)
    expect(plan.primaryAction.label).toBe('练行测 5 题')
    expect(plan.detail).toBe('行测正确率 60%（共作答 25 次）· 本组约 5 分钟')
    expect(plan.primaryAction.to).toContain('count=5')
    expect(plan.dueReviewAction).toBeUndefined()
    expect(plan.noDueReviewNote).toBe('暂无到期复习')
    expect(plan.minutesDetail).toBe('今日累计作答用时')
  })

  it('首次使用：题库非空但无作答历史，推荐首组 10 题且无到期复习按钮', () => {
    const plan = buildDashboardTodayPlan(
      makeDashboard({
        totalQuestions: 50,
        todayAttempts: 0,
        dailyTarget: 30,
        dueReviews: 0,
        subjectMastery: []
      })
    )

    expect(plan.state).toBe('first-use')
    expect(plan.recommendedSubject).toBeUndefined()
    expect(plan.recommendCount).toBe(10)
    expect(plan.estimatedMinutes).toBe(8)
    expect(plan.primaryAction.label).toBe('开始首组 10 题')
    expect(plan.primaryAction.to).toBe('/practice?mode=adaptive&count=10')
    expect(plan.detail).toContain('本组约 8 分钟')
    expect(plan.dueReviewAction).toBeUndefined()
    expect(plan.noDueReviewNote).toBe('暂无到期复习')
    expect(plan.accuracyDetail).toBe('暂无作答记录')
    expect(plan.minutesDetail).toBe('今日尚未作答')
  })

  it('题库为空：提供导入题库与连接本地题库入口，不显示练习与复习主按钮', () => {
    const plan = buildDashboardTodayPlan(
      makeDashboard({
        totalQuestions: 0,
        todayAttempts: 0,
        dailyTarget: 30,
        dueReviews: 0
      })
    )

    expect(plan.state).toBe('empty-bank')
    expect(plan.recommendedSubject).toBeUndefined()
    expect(plan.recommendCount).toBe(0)
    expect(plan.estimatedMinutes).toBe(0)
    expect(plan.primaryAction).toEqual({ label: '导入题库', to: '/knowledge-builder' })
    expect(plan.secondaryImportAction).toEqual({ label: '连接本地题库', to: '/settings' })
    expect(plan.dueReviewAction).toBeUndefined()
    expect(plan.noDueReviewNote).toBeUndefined()
    expect(plan.dailyGoal.detail).toBe('导入题库后开始记录')
  })

  it('无到期复习：隐藏复习按钮并展示静默状态文案', () => {
    const plan = buildDashboardTodayPlan(
      makeDashboard({
        totalQuestions: 80,
        todayAttempts: 4,
        todayMinutes: 0,
        dailyTarget: 30,
        accuracy: 50,
        dueReviews: 0,
        subjectMastery: [{ subject: 'shenlun', attempts: 4, accuracy: 50 }]
      })
    )

    expect(plan.state).toBe('weakest-focus')
    expect(plan.primaryAction.label).toBe('练申论 12 题')
    expect(plan.dueReviewAction).toBeUndefined()
    expect(plan.noDueReviewNote).toBe('暂无到期复习')
    expect(plan.minutesDetail).toBe('今日作答不足 1 分钟')
  })

  it('今日目标已完成：标明达成并保留自愿加练入口（含超出目标与无薄弱科目兜底）', () => {
    const withWeakest = buildDashboardTodayPlan(
      makeDashboard({
        totalQuestions: 200,
        todayAttempts: 30,
        todayMinutes: 28,
        dailyTarget: 30,
        accuracy: 70,
        dueReviews: 3,
        subjectMastery: [
          { subject: 'xingce', attempts: 20, accuracy: 65 },
          { subject: 'shenlun', attempts: 10, accuracy: 80 }
        ]
      })
    )
    expect(withWeakest.state).toBe('goal-completed')
    expect(withWeakest.dailyGoal.achieved).toBe(true)
    expect(withWeakest.dailyGoal.completedRatio).toBe(1)
    expect(withWeakest.dailyGoal.detail).toBe('今日目标已完成，可自愿加练')
    expect(withWeakest.recommendedSubject).toBe('xingce')
    expect(withWeakest.recommendCount).toBe(10)
    expect(withWeakest.estimatedMinutes).toBe(8)
    expect(withWeakest.primaryAction.label).toBe('加练行测 10 题')
    expect(withWeakest.primaryAction.to).toContain('subject=xingce')
    expect(withWeakest.primaryAction.to).toContain('count=10')
    expect(withWeakest.dueReviewAction).toEqual({ label: '复习 3 题', to: '/review' })

    const overTargetNoWeakest = buildDashboardTodayPlan(
      makeDashboard({
        totalQuestions: 200,
        todayAttempts: 36,
        todayMinutes: 35,
        dailyTarget: 30,
        accuracy: 80,
        dueReviews: 0,
        subjectMastery: []
      })
    )
    expect(overTargetNoWeakest.state).toBe('goal-completed')
    expect(overTargetNoWeakest.dailyGoal.detail).toBe('今日目标已完成 · 已加练 6 题')
    expect(overTargetNoWeakest.primaryAction.label).toBe('加练 10 题')
    expect(overTargetNoWeakest.primaryAction.to).toBe('/practice?mode=adaptive&count=10')
  })

  it('辅助函数：findWeakestSubject、estimatePracticeMinutes 与 buildPracticeRoute', () => {
    expect(findWeakestSubject(makeDashboard())).toBeUndefined()
    expect(
      findWeakestSubject(
        makeDashboard({
          subjectMastery: [
            { subject: 'xingce', attempts: 10, accuracy: 50 },
            { subject: 'shenlun', attempts: 6, accuracy: 50 }
          ]
        })
      )?.subject
    ).toBe('xingce')

    expect(estimatePracticeMinutes(0)).toBe(0)
    expect(estimatePracticeMinutes(1)).toBe(5)
    expect(estimatePracticeMinutes(12)).toBe(10)
    expect(buildPracticeRoute({ count: 10, subject: 'shenlun' })).toBe(
      '/practice?mode=adaptive&count=10&subject=shenlun'
    )
  })
})
