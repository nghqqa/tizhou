import type { PracticeSelection, Subject } from '@shared/contracts'
import {
  isDataAnalysisCategory,
  reconcileCategory,
  resolvePracticeEntryCount,
  resolvePracticeEntryRegion,
  snapDataAnalysisCount
} from '../../services/study-helpers'
import type { TrainerInitial } from './constants'

export interface TrainerFilterState {
  subject: '' | Subject
  category: string
  year: string
  region: string
  paper: string
  difficulty: string
  keyword: string
  onlyWrong: boolean
  wrongCauseFilter: string
  minWrongCount: number | undefined
  onlyFavorite: boolean
  onlyUnattempted: boolean
  mode: PracticeSelection['mode']
  feedbackMode: 'immediate' | 'summary'
  count: number
}

export function createInitialTrainerFilterState(args: {
  review: boolean
  initial?: TrainerInitial
  defaultRegion: string
  storedRegion: string
}): TrainerFilterState {
  const { review, initial, defaultRegion, storedRegion } = args
  return {
    subject: initial?.subject ?? 'xingce',
    category: initial?.category ?? '',
    year: '',
    region: resolvePracticeEntryRegion({
      review,
      deepLink: Boolean(initial),
      defaultRegion,
      storedRegion
    }),
    paper: '',
    difficulty: '',
    keyword: initial?.query ?? '',
    onlyWrong: Boolean(initial?.onlyWrong || initial?.wrongCause || initial?.minWrongCount),
    wrongCauseFilter: initial?.wrongCause ?? '',
    minWrongCount: initial?.minWrongCount,
    onlyFavorite: Boolean(initial?.onlyFavorite),
    onlyUnattempted: Boolean(initial?.onlyUnattempted),
    mode: initial?.mode ?? (review ? 'review' : 'adaptive'),
    feedbackMode: initial?.feedbackMode ?? 'immediate',
    count: resolvePracticeEntryCount(initial)
  }
}

export type TrainerFilterAction =
  | { type: 'SET_MODE'; mode: PracticeSelection['mode'] }
  | { type: 'SET_FEEDBACK_MODE'; feedbackMode: 'immediate' | 'summary' }
  | { type: 'SET_SUBJECT'; subject: '' | Subject }
  | { type: 'SET_CATEGORY'; category: string }
  | { type: 'SET_DIFFICULTY'; difficulty: string }
  | { type: 'SET_KEYWORD'; keyword: string }
  | { type: 'SET_YEAR'; year: string }
  | { type: 'SET_REGION_OR_PAPER'; region: string; paper?: string }
  | { type: 'SET_PAPER'; paper: string }
  | { type: 'SET_COUNT'; count: number }
  | { type: 'SET_ONLY_UNATTEMPTED'; checked: boolean }
  | { type: 'SET_ONLY_WRONG'; checked: boolean }
  | { type: 'CLEAR_WRONG_CAUSE' }
  | { type: 'CLEAR_MIN_WRONG_COUNT' }
  | { type: 'SET_ONLY_FAVORITE'; checked: boolean }
  | {
      type: 'APPLY_CASCADE'
      region: string
      year: string
      paper: string
      availableCategories?: string[]
    }

function canSnapDataAnalysisCount(state: TrainerFilterState, nextCategory: string): boolean {
  return (
    isDataAnalysisCategory(nextCategory) &&
    !state.onlyWrong &&
    !state.onlyFavorite &&
    !state.onlyUnattempted &&
    !state.difficulty &&
    !state.keyword.trim()
  )
}

export function resolveEffectiveStartCount(state: TrainerFilterState): number {
  return canSnapDataAnalysisCount(state, state.category)
    ? snapDataAnalysisCount(state.count)
    : state.count
}

export function buildPracticeSelection(
  state: TrainerFilterState,
  effectiveCount: number
): PracticeSelection {
  return {
    mode: state.mode,
    count: effectiveCount,
    feedbackMode: state.feedbackMode,
    filter: {
      subject:
        state.subject === 'xingce' || state.subject === 'shenlun' ? state.subject : undefined,
      category: state.category || undefined,
      year: state.year ? Number(state.year) : undefined,
      region: state.region || undefined,
      paper: state.paper || undefined,
      difficulty: state.difficulty ? (Number(state.difficulty) as 1 | 2 | 3 | 4 | 5) : undefined,
      query: state.keyword.trim() || undefined,
      onlyWrong: state.onlyWrong || undefined,
      wrongCause: state.onlyWrong && state.wrongCauseFilter ? state.wrongCauseFilter : undefined,
      minWrongCount: state.onlyWrong && state.minWrongCount ? state.minWrongCount : undefined,
      onlyFavorite: state.onlyFavorite || undefined,
      onlyUnattempted: state.onlyUnattempted || undefined
    }
  }
}

export function trainerFilterReducer(
  state: TrainerFilterState,
  action: TrainerFilterAction
): TrainerFilterState {
  switch (action.type) {
    case 'SET_MODE':
      return { ...state, mode: action.mode }
    case 'SET_FEEDBACK_MODE':
      return { ...state, feedbackMode: action.feedbackMode }
    case 'SET_SUBJECT':
      // 切科目时联动清空旧科目维度的残余筛选，避免「申论科目 + 行测模块」这类矛盾组合
      return {
        ...state,
        subject: action.subject,
        category: '',
        year: '',
        region: '',
        paper: ''
      }
    case 'SET_CATEGORY': {
      const nextCount = canSnapDataAnalysisCount(state, action.category)
        ? snapDataAnalysisCount(state.count)
        : state.count
      return { ...state, category: action.category, count: nextCount }
    }
    case 'SET_DIFFICULTY':
      return { ...state, difficulty: action.difficulty }
    case 'SET_KEYWORD':
      return { ...state, keyword: action.keyword }
    case 'SET_YEAR':
      return { ...state, year: action.year }
    case 'SET_REGION_OR_PAPER':
      return {
        ...state,
        region: action.region,
        paper: action.paper !== undefined ? action.paper : state.paper
      }
    case 'SET_PAPER':
      return { ...state, paper: action.paper }
    case 'SET_COUNT':
      return { ...state, count: action.count }
    case 'SET_ONLY_UNATTEMPTED':
      return {
        ...state,
        onlyUnattempted: action.checked,
        onlyWrong: action.checked ? false : state.onlyWrong
      }
    case 'SET_ONLY_WRONG':
      return {
        ...state,
        onlyWrong: action.checked,
        onlyUnattempted: action.checked ? false : state.onlyUnattempted,
        wrongCauseFilter: action.checked ? state.wrongCauseFilter : '',
        minWrongCount: action.checked ? state.minWrongCount : undefined
      }
    case 'CLEAR_WRONG_CAUSE':
      return { ...state, wrongCauseFilter: '' }
    case 'CLEAR_MIN_WRONG_COUNT':
      return { ...state, minWrongCount: undefined }
    case 'SET_ONLY_FAVORITE':
      return { ...state, onlyFavorite: action.checked }
    case 'APPLY_CASCADE':
      return {
        ...state,
        region: action.region,
        year: action.year,
        paper: action.paper,
        category: action.availableCategories
          ? reconcileCategory(state.category, action.availableCategories)
          : state.category
      }
  }
}
