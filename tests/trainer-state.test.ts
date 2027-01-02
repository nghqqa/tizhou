import { describe, expect, it } from 'vitest'
import type { AttemptResult, PracticeSession, Question } from '../src/shared/contracts'
import {
  buildPracticeSelection,
  createInitialTrainerFilterState,
  trainerFilterReducer
} from '../src/renderer/src/pages/practice/trainer-filter-state'
import {
  createInitialTrainerSessionState,
  findNextUnansweredIndex,
  trainerSessionReducer
} from '../src/renderer/src/pages/practice/trainer-session-state'

function makeQuestion(overrides: Partial<Question> = {}): Question {
  return {
    id: 'q-1',
    subject: 'xingce',
    category: '言语理解',
    type: 'single',
    difficulty: 3,
    stem: '测试题干',
    options: [
      { key: 'A', text: 'A' },
      { key: 'B', text: 'B' }
    ],
    answer: ['A'],
    explanation: '原解析',
    source: 'test',
    contentHash: 'hash-1',
    tags: [],
    ...overrides
  }
}

function makeAttemptResult(overrides: Partial<AttemptResult> = {}): AttemptResult {
  return {
    attemptId: 'att-1',
    correct: true,
    expected: ['A'],
    explanation: '原解析',
    mastered: false,
    ...overrides
  }
}

function makeSession(
  questions: Question[],
  overrides: Partial<PracticeSession> = {}
): PracticeSession {
  return {
    id: 'sess-1',
    status: 'active',
    mode: 'adaptive',
    feedbackMode: 'immediate',
    questionIds: questions.map((q) => q.id),
    questionSnapshots: Object.fromEntries(questions.map((q) => [q.id, q])),
    currentIndex: 0,
    uncertainIds: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides
  }
}

describe('trainer-state 筛选器状态机不变量', () => {
  it('切换科目时联动清空旧科目下的分类、年份、地区、试卷', () => {
    let state = createInitialTrainerFilterState({
      review: false,
      defaultRegion: '国考',
      storedRegion: '江苏'
    })
    state = trainerFilterReducer(state, { type: 'SET_CATEGORY', category: '资料分析' })
    state = trainerFilterReducer(state, { type: 'SET_YEAR', year: '2025' })
    state = trainerFilterReducer(state, { type: 'SET_PAPER', paper: '2025江苏A卷' })
    expect(state.count % 5).toBe(0)

    state = trainerFilterReducer(state, { type: 'SET_SUBJECT', subject: 'shenlun' })
    expect(state.subject).toBe('shenlun')
    expect(state.category).toBe('')
    expect(state.year).toBe('')
    expect(state.region).toBe('')
    expect(state.paper).toBe('')
  })

  it('只看未做与只看错题互斥，且关闭错题时清空错因与最少错题数', () => {
    let state = createInitialTrainerFilterState({
      review: false,
      initial: { onlyWrong: true, wrongCause: '审题不清', minWrongCount: 2 },
      defaultRegion: '',
      storedRegion: ''
    })
    expect(state.onlyWrong).toBe(true)
    expect(state.wrongCauseFilter).toBe('审题不清')
    expect(state.minWrongCount).toBe(2)

    state = trainerFilterReducer(state, { type: 'SET_ONLY_UNATTEMPTED', checked: true })
    expect(state.onlyUnattempted).toBe(true)
    expect(state.onlyWrong).toBe(false)

    state = trainerFilterReducer(state, { type: 'SET_ONLY_WRONG', checked: true })
    expect(state.onlyWrong).toBe(true)
    expect(state.onlyUnattempted).toBe(false)

    state = trainerFilterReducer(state, { type: 'SET_ONLY_WRONG', checked: false })
    expect(state.wrongCauseFilter).toBe('')
    expect(state.minWrongCount).toBeUndefined()
  })

  it('buildPracticeSelection 正确组装非空筛选参数', () => {
    let state = createInitialTrainerFilterState({
      review: false,
      defaultRegion: '',
      storedRegion: ''
    })
    state = trainerFilterReducer(state, { type: 'SET_YEAR', year: '2025' })
    state = trainerFilterReducer(state, { type: 'SET_DIFFICULTY', difficulty: '4' })
    state = trainerFilterReducer(state, { type: 'SET_KEYWORD', keyword: '  基期  ' })

    const selection = buildPracticeSelection(state, 15)
    expect(selection.count).toBe(15)
    expect(selection.filter?.year).toBe(2025)
    expect(selection.filter?.difficulty).toBe(4)
    expect(selection.filter?.query).toBe('基期')
  })
})

describe('trainer-state 会话状态机不变量', () => {
  it('划除已选选项时同步取消选中，重新选中已划除选项时自动解除划除态', () => {
    let state = createInitialTrainerSessionState(false)
    state = trainerSessionReducer(state, {
      type: 'CHOOSE_OPTION',
      questionId: 'q-1',
      questionType: 'multiple',
      key: 'A'
    })
    expect(state.selected).toEqual(['A'])

    // 右键划除 A 时自动取消选中
    state = trainerSessionReducer(state, {
      type: 'TOGGLE_ELIMINATE',
      questionId: 'q-1',
      key: 'A',
      locked: false
    })
    expect(state.eliminatedByQuestion['q-1']).toEqual(['A'])
    expect(state.selected).toEqual([])

    // 左键再次选中 A 时自动解除划除
    state = trainerSessionReducer(state, {
      type: 'CHOOSE_OPTION',
      questionId: 'q-1',
      questionType: 'multiple',
      key: 'A'
    })
    expect(state.eliminatedByQuestion['q-1']).toEqual([])
    expect(state.selected).toEqual(['A'])

    // 锁定后划除操作为 no-op
    const lockedNext = trainerSessionReducer(state, {
      type: 'TOGGLE_ELIMINATE',
      questionId: 'q-1',
      key: 'B',
      locked: true
    })
    expect(lockedNext).toBe(state)
  })

  it('恢复会话拉取旧记录时，不会覆盖恢复期间用户刚刚提交的新作答', () => {
    const q1 = makeQuestion({ id: 'q-1' })
    const q2 = makeQuestion({ id: 'q-2' })
    const active = makeSession([q1, q2], { currentIndex: 0 })

    let state = createInitialTrainerSessionState(false)
    state = trainerSessionReducer(state, { type: 'RESTORE_SESSION', active })
    state = trainerSessionReducer(state, {
      type: 'RECORD_ATTEMPT',
      record: {
        questionId: 'q-1',
        answer: ['B'],
        result: makeAttemptResult({ correct: false })
      },
      immediateResult: makeAttemptResult({ correct: false })
    })

    state = trainerSessionReducer(state, {
      type: 'MERGE_RELOADED_RESULTS',
      active,
      currentQuestionId: 'q-1',
      rebuilt: [
        { questionId: 'q-1', answer: ['A'], result: makeAttemptResult({ correct: true }) },
        { questionId: 'q-2', answer: ['A'], result: makeAttemptResult({ correct: true }) }
      ]
    })

    const mergedQ1 = state.sessionResults.find((item) => item.questionId === 'q-1')
    expect(mergedQ1?.answer).toEqual(['B'])
    expect(state.sessionResults).toHaveLength(2)
  })

  it('勘误保存后同步刷新题目快照、历史作答判正与当前解析结果', () => {
    const q1 = makeQuestion({ id: 'q-1', answer: ['A'], explanation: '旧解析' })
    const active = makeSession([q1])

    let state = createInitialTrainerSessionState(false)
    state = trainerSessionReducer(state, { type: 'RESTORE_SESSION', active })
    state = trainerSessionReducer(state, {
      type: 'CHOOSE_OPTION',
      questionId: 'q-1',
      questionType: 'single',
      key: 'B'
    })
    state = trainerSessionReducer(state, {
      type: 'RECORD_ATTEMPT',
      record: {
        questionId: 'q-1',
        answer: ['B'],
        result: makeAttemptResult({ correct: false, expected: ['A'] })
      },
      immediateResult: makeAttemptResult({ correct: false, expected: ['A'] })
    })

    // 勘误把正确答案改为 B：判正应同步翻转为 true
    state = trainerSessionReducer(state, {
      type: 'APPLY_QUESTION_EDIT',
      updated: makeQuestion({ id: 'q-1', answer: ['B'], explanation: '新解析' })
    })

    expect(state.result?.correct).toBe(true)
    expect(state.result?.explanation).toBe('新解析')
    expect(state.sessionResults[0]?.result.correct).toBe(true)
    expect(state.session?.questionSnapshots['q-1']?.answer).toEqual(['B'])
  })

  it('切题原子重置旧题状态并正确回填已答记录；汇总模式正确查找下一未答题', () => {
    const q1 = makeQuestion({ id: 'q-1' })
    const q2 = makeQuestion({ id: 'q-2' })
    const q3 = makeQuestion({ id: 'q-3', type: 'essay' })

    expect(findNextUnansweredIndex([q1, q2, q3], new Set(['q-1', 'q-2']), 1)).toBe(2)
    expect(findNextUnansweredIndex([q1, q2, q3], new Set(['q-1', 'q-3']), 2)).toBe(1)
    expect(findNextUnansweredIndex([q1, q2, q3], new Set(['q-1', 'q-2', 'q-3']), 0)).toBe(-1)

    let state = createInitialTrainerSessionState(false)
    state = trainerSessionReducer(state, { type: 'SET_AI_EXPLANATION', content: '旧AI讲解' })
    state = trainerSessionReducer(state, { type: 'SET_ERROR', error: '旧报错' })
    state = trainerSessionReducer(state, {
      type: 'JUMP_TO_QUESTION',
      targetIndex: 2,
      target: q3,
      existing: { questionId: 'q-3', answer: ['申论要点'], result: makeAttemptResult() },
      feedbackMode: 'immediate'
    })

    expect(state.index).toBe(2)
    expect(state.aiExplanation).toBe('')
    expect(state.error).toBe('')
    expect(state.essayAnswer).toBe('申论要点')
    expect(state.result?.attemptId).toBe('att-1')
  })
})
