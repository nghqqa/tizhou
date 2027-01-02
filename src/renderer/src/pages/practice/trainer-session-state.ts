import type { AttemptResult, PracticeSession, Question } from '@shared/contracts'
import type { WrongQuestionExplainStyle } from '@shared/prompts'
import { isAnswerCorrect } from '@shared/study-constants'
import type { SessionResult } from './constants'

export type ReviewFeedback = 'forgot' | 'hard' | 'normal' | 'easy'

export function normalizeMaterialText(material?: string): string {
  return (material ?? '').replace(/\r\n?/g, '\n').trim()
}

export function isSameMaterialGroup(a: Question, b: Question): boolean {
  const matA = normalizeMaterialText(a.material)
  if (!matA || a.category !== b.category) return false
  if (normalizeMaterialText(b.material) !== matA) return false
  return !a.groupId || !b.groupId || a.groupId === b.groupId
}

export function findTrainerSiblingIndices(questions: Question[], current: Question): number[] {
  if (!current.material) return []
  const indices: number[] = []
  questions.forEach((question, qIdx) => {
    if (isSameMaterialGroup(current, question)) indices.push(qIdx)
  })
  return indices
}

export function buildTrainerMaterialKey(
  questions: Question[],
  current: Question,
  siblingIndices: number[]
): string {
  return siblingIndices.length > 1
    ? `mat-group:${questions[siblingIndices[0]!]!.id}`
    : `q:${current.id}`
}

export function mergeSessionResult(
  prev: SessionResult[],
  incoming: SessionResult
): SessionResult[] {
  return [...prev.filter((item) => item.questionId !== incoming.questionId), incoming]
}

/** 整组汇总模式下从当前位置循环查找下一道未答题，全部已答返回 -1 */
export function findNextUnansweredIndex(
  questions: Question[],
  answeredIds: ReadonlySet<string>,
  currentIndex: number
): number {
  if (!questions.length) return -1
  for (let offset = 1; offset <= questions.length; offset += 1) {
    const candidate = (currentIndex + offset) % questions.length
    const candidateQuestion = questions[candidate]
    if (candidateQuestion && !answeredIds.has(candidateQuestion.id)) {
      return candidate
    }
  }
  return -1
}

export interface TrainerSessionState {
  session?: PracticeSession
  pendingSession?: PracticeSession
  questions: Question[]
  index: number
  selected: string[]
  essayAnswer: string
  result?: AttemptResult
  sessionResults: SessionResult[]
  summaryComplete: boolean
  summaryOnlyWrong: boolean
  similar: Question[]
  aiExplanation: string
  aiExplainStyle: WrongQuestionExplainStyle
  aiBusy: boolean
  wrongCause: string
  reviewFeedback: ReviewFeedback
  note: string
  favorite: boolean
  eliminatedByQuestion: Record<string, string[]>
  enqueuedIds: string[]
  rapidAdvancePending: boolean
  loading: boolean
  error: string
  timerResetKey: number
  configPanelRefreshKey: number
}

export function createInitialTrainerSessionState(review: boolean): TrainerSessionState {
  return {
    session: undefined,
    pendingSession: undefined,
    questions: [],
    index: 0,
    selected: [],
    essayAnswer: '',
    result: undefined,
    sessionResults: [],
    summaryComplete: false,
    summaryOnlyWrong: false,
    similar: [],
    aiExplanation: '',
    aiExplainStyle: 'step-by-step',
    aiBusy: false,
    wrongCause: '',
    reviewFeedback: 'normal',
    note: '',
    favorite: false,
    eliminatedByQuestion: {},
    enqueuedIds: [],
    rapidAdvancePending: false,
    loading: review,
    error: '',
    timerResetKey: 0,
    configPanelRefreshKey: 0
  }
}

export type TrainerSessionAction =
  | { type: 'SET_LOADING'; loading: boolean }
  | { type: 'SET_ERROR'; error: string }
  | { type: 'SET_PENDING_SESSION'; pendingSession?: PracticeSession }
  | { type: 'SET_SESSION'; session?: PracticeSession }
  | { type: 'RESTORE_SESSION'; active: PracticeSession; clearAll?: boolean }
  | { type: 'START_SESSION_FAILED'; error?: string }
  | {
      type: 'MERGE_RELOADED_RESULTS'
      rebuilt: SessionResult[]
      active: PracticeSession
      currentQuestionId: string
    }
  | {
      type: 'JUMP_TO_QUESTION'
      targetIndex: number
      existing?: SessionResult
      target?: Question
      feedbackMode: 'immediate' | 'summary'
    }
  | { type: 'CHOOSE_OPTION'; questionId: string; questionType: Question['type']; key: string }
  | { type: 'TOGGLE_ELIMINATE'; questionId: string; key: string; locked: boolean }
  | { type: 'SET_ESSAY_ANSWER'; value: string }
  | { type: 'RECORD_ATTEMPT'; record: SessionResult; immediateResult?: AttemptResult }
  | { type: 'SET_SUMMARY_COMPLETE'; complete: boolean }
  | { type: 'TOGGLE_SUMMARY_ONLY_WRONG' }
  | { type: 'RESET_SUMMARY_FLAGS' }
  | { type: 'SET_SIMILAR'; similar: Question[] }
  | { type: 'SET_AI_EXPLANATION'; content: string }
  | { type: 'SET_AI_EXPLAIN_STYLE'; style: WrongQuestionExplainStyle }
  | { type: 'SET_AI_BUSY'; busy: boolean }
  | { type: 'SET_WRONG_CAUSE'; wrongCause: string }
  | { type: 'SET_REVIEW_FEEDBACK'; feedback: ReviewFeedback }
  | {
      type: 'APPLY_REVIEW_RATING'
      questionId: string
      updatedResult: AttemptResult
      isCurrent: boolean
    }
  | { type: 'SET_NOTE'; note: string }
  | { type: 'SET_FAVORITE'; favorite: boolean }
  | { type: 'MARK_ENQUEUED'; questionId: string }
  | { type: 'SET_RAPID_ADVANCE_PENDING'; pending: boolean }
  | { type: 'APPEND_QUESTIONS'; items: Question[]; updatedSession?: PracticeSession }
  | { type: 'APPLY_QUESTION_EDIT'; updated: Question }
  | { type: 'EXIT_TO_CONFIG'; clearSummary?: boolean }

export function trainerSessionReducer(
  state: TrainerSessionState,
  action: TrainerSessionAction
): TrainerSessionState {
  switch (action.type) {
    case 'SET_LOADING':
      return { ...state, loading: action.loading }
    case 'SET_ERROR':
      return { ...state, error: action.error }
    case 'SET_PENDING_SESSION':
      return { ...state, pendingSession: action.pendingSession }
    case 'SET_SESSION':
      return { ...state, session: action.session }
    case 'RESTORE_SESSION': {
      const restored = action.active.questionIds
        .map((id) => action.active.questionSnapshots[id])
        .filter((question): question is Question => Boolean(question))
      const base: TrainerSessionState = {
        ...state,
        session: action.active,
        questions: restored,
        index: Math.min(action.active.currentIndex, Math.max(0, restored.length - 1)),
        pendingSession: undefined,
        eliminatedByQuestion: {},
        loading: false,
        timerResetKey: state.timerResetKey + 1
      }
      if (!action.clearAll) return base
      return {
        ...base,
        selected: [],
        essayAnswer: '',
        result: undefined,
        sessionResults: [],
        summaryComplete: false,
        similar: [],
        aiExplanation: '',
        wrongCause: ''
      }
    }
    case 'START_SESSION_FAILED':
      return {
        ...state,
        loading: false,
        questions: [],
        error: action.error !== undefined ? action.error : state.error
      }
    case 'MERGE_RELOADED_RESULTS': {
      const merged = new Map<string, SessionResult>()
      for (const item of action.rebuilt) merged.set(item.questionId, item)
      // 保留恢复期间用户已经提交的新记录，避免被旧查询结果覆盖
      for (const item of state.sessionResults) merged.set(item.questionId, item)
      const nextResults = [...merged.values()]
      const currentId = action.active.questionIds[action.active.currentIndex]
      if (!currentId || action.currentQuestionId !== currentId) {
        return { ...state, sessionResults: nextResults }
      }
      const currentHit = action.rebuilt.find((item) => item.questionId === currentId)
      if (!currentHit) {
        return { ...state, sessionResults: nextResults }
      }
      const snapshot = action.active.questionSnapshots[currentId]
      return {
        ...state,
        sessionResults: nextResults,
        essayAnswer: snapshot?.type === 'essay' ? (currentHit.answer[0] ?? '') : state.essayAnswer,
        selected: snapshot?.type === 'essay' ? state.selected : currentHit.answer,
        result: action.active.feedbackMode === 'immediate' ? currentHit.result : state.result
      }
    }
    case 'JUMP_TO_QUESTION': {
      const { targetIndex, existing, target, feedbackMode } = action
      return {
        ...state,
        index: targetIndex,
        rapidAdvancePending: false,
        aiBusy: false,
        selected: existing && target && target.type !== 'essay' ? existing.answer : [],
        essayAnswer: existing && target?.type === 'essay' ? (existing.answer[0] ?? '') : '',
        result: existing && target && feedbackMode === 'immediate' ? existing.result : undefined,
        wrongCause: '',
        reviewFeedback: 'normal',
        similar: [],
        aiExplanation: '',
        note: '',
        favorite: false,
        error: '',
        timerResetKey: state.timerResetKey + 1
      }
    }
    case 'CHOOSE_OPTION': {
      const currentEliminated = state.eliminatedByQuestion[action.questionId] ?? []
      const nextEliminated = currentEliminated.includes(action.key)
        ? {
            ...state.eliminatedByQuestion,
            [action.questionId]: currentEliminated.filter((item) => item !== action.key)
          }
        : state.eliminatedByQuestion
      const nextSelected =
        action.questionType === 'multiple'
          ? state.selected.includes(action.key)
            ? state.selected.filter((value) => value !== action.key)
            : [...state.selected, action.key]
          : [action.key]
      return {
        ...state,
        eliminatedByQuestion: nextEliminated,
        selected: nextSelected
      }
    }
    case 'TOGGLE_ELIMINATE': {
      if (action.locked) return state
      const list = state.eliminatedByQuestion[action.questionId] ?? []
      const alreadyEliminated = list.includes(action.key)
      const nextList = alreadyEliminated
        ? list.filter((item) => item !== action.key)
        : [...list, action.key]
      // 右键划除当前已选中的选项时同步取消选中，确保划除态即时可见
      const nextSelected =
        !alreadyEliminated && state.selected.includes(action.key)
          ? state.selected.filter((item) => item !== action.key)
          : state.selected
      return {
        ...state,
        eliminatedByQuestion: {
          ...state.eliminatedByQuestion,
          [action.questionId]: nextList
        },
        selected: nextSelected
      }
    }
    case 'SET_ESSAY_ANSWER':
      return { ...state, essayAnswer: action.value }
    case 'RECORD_ATTEMPT':
      return {
        ...state,
        sessionResults: mergeSessionResult(state.sessionResults, action.record),
        result: action.immediateResult !== undefined ? action.immediateResult : state.result
      }
    case 'SET_SUMMARY_COMPLETE':
      return { ...state, summaryComplete: action.complete }
    case 'TOGGLE_SUMMARY_ONLY_WRONG':
      return { ...state, summaryOnlyWrong: !state.summaryOnlyWrong }
    case 'RESET_SUMMARY_FLAGS':
      return { ...state, summaryComplete: false, summaryOnlyWrong: false }
    case 'SET_SIMILAR':
      return { ...state, similar: action.similar }
    case 'SET_AI_EXPLANATION':
      return { ...state, aiExplanation: action.content }
    case 'SET_AI_EXPLAIN_STYLE':
      return { ...state, aiExplainStyle: action.style }
    case 'SET_AI_BUSY':
      return { ...state, aiBusy: action.busy }
    case 'SET_WRONG_CAUSE':
      return { ...state, wrongCause: action.wrongCause }
    case 'SET_REVIEW_FEEDBACK':
      return { ...state, reviewFeedback: action.feedback }
    case 'APPLY_REVIEW_RATING':
      return {
        ...state,
        result: action.isCurrent ? action.updatedResult : state.result,
        sessionResults: state.sessionResults.map((item) =>
          item.questionId === action.questionId ? { ...item, result: action.updatedResult } : item
        )
      }
    case 'SET_NOTE':
      return { ...state, note: action.note }
    case 'SET_FAVORITE':
      return { ...state, favorite: action.favorite }
    case 'MARK_ENQUEUED':
      return state.enqueuedIds.includes(action.questionId)
        ? state
        : { ...state, enqueuedIds: [...state.enqueuedIds, action.questionId] }
    case 'SET_RAPID_ADVANCE_PENDING':
      return { ...state, rapidAdvancePending: action.pending }
    case 'APPEND_QUESTIONS':
      return {
        ...state,
        session: action.updatedSession ?? state.session,
        questions: [...state.questions, ...action.items]
      }
    case 'APPLY_QUESTION_EDIT': {
      const updated = action.updated
      return {
        ...state,
        questions: state.questions.map((q) => (q.id === updated.id ? updated : q)),
        session: state.session
          ? {
              ...state.session,
              questionSnapshots: { ...state.session.questionSnapshots, [updated.id]: updated }
            }
          : state.session,
        sessionResults: state.sessionResults.map((item) =>
          item.questionId === updated.id
            ? {
                ...item,
                result: {
                  ...item.result,
                  expected: updated.answer,
                  explanation: updated.explanation,
                  correct:
                    updated.type === 'essay'
                      ? item.result.correct
                      : isAnswerCorrect(updated.answer, item.answer, { requireNonEmpty: true })
                }
              }
            : item
        ),
        result: state.result
          ? {
              ...state.result,
              expected: updated.answer,
              explanation: updated.explanation,
              correct:
                updated.type === 'essay'
                  ? state.result.correct
                  : isAnswerCorrect(updated.answer, state.selected, { requireNonEmpty: true })
            }
          : state.result
      }
    }
    case 'EXIT_TO_CONFIG':
      return {
        ...state,
        summaryComplete: action.clearSummary ? false : state.summaryComplete,
        summaryOnlyWrong: action.clearSummary ? false : state.summaryOnlyWrong,
        questions: [],
        session: undefined,
        sessionResults: [],
        eliminatedByQuestion: {},
        index: 0,
        rapidAdvancePending: false,
        configPanelRefreshKey: state.configPanelRefreshKey + 1
      }
  }
}
