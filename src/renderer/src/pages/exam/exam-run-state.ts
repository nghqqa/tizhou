import type { ExamSession, Question } from '@shared/contracts'
import { XINGCE_MODULE_ORDER } from '@shared/study-constants'
import type { HighlightColor } from '../../components/HighlightableMaterial'
import type { EssaySaveStatus } from '../../services/exam-essay-save'

/** 模块作答顺序持久化编解码器（自动兼容旧版五大模块存档，补齐独立后的「政治理论」） */
export const MODULE_ORDER_CODEC = {
  parse: (raw: string): string[] => {
    try {
      const parsed = JSON.parse(raw)
      if (!Array.isArray(parsed)) return [...XINGCE_MODULE_ORDER]
      const list = parsed.map(String)
      if (!list.includes('政治理论') && list.includes('常识判断')) {
        const next = [...list]
        next.splice(next.indexOf('常识判断'), 0, '政治理论')
        return next
      }
      return list
    } catch {
      return [...XINGCE_MODULE_ORDER]
    }
  },
  serialize: (val: string[]): string => JSON.stringify(val)
}

export function isSameExamMaterialGroup(a: Question, b: Question): boolean {
  const matA = (a.material ?? '').replace(/\r\n?/g, '\n').trim()
  if (!matA || a.category !== b.category) return false
  if ((b.material ?? '').replace(/\r\n?/g, '\n').trim() !== matA) return false
  return !a.groupId || !b.groupId || a.groupId === b.groupId
}

export function findExamSiblingIndices(questions: Question[], current: Question): number[] {
  if (!current.material) return []
  const indices: number[] = []
  questions.forEach((question, qIdx) => {
    if (isSameExamMaterialGroup(current, question)) indices.push(qIdx)
  })
  return indices
}

export function buildExamMaterialKey(
  examId: string,
  questions: Question[],
  current: Question,
  siblingIndices: number[]
): string {
  return siblingIndices.length > 1
    ? `exam-${examId}-mat-${questions[siblingIndices[0]!]!.id}`
    : `exam-${examId}-q-${current.id}`
}

export function computeNextExamAnswer(
  questionType: Question['type'],
  currentAnswer: string[],
  key: string
): string[] {
  if (questionType === 'multiple') {
    return currentAnswer.includes(key)
      ? currentAnswer.filter((item) => item !== key)
      : [...currentAnswer, key]
  }
  return [key]
}

export function toggleIdInList(list: string[], id: string): string[] {
  return list.includes(id) ? list.filter((item) => item !== id) : [...list, id]
}

/** 将高亮摘录追加到主观题草稿中（自动去重，返回是否发生变更） */
export function appendShenlunExcerpts(
  currentText: string,
  excerpts: string[]
): { nextText: string; changed: boolean } {
  let nextText = currentText
  let changed = false
  for (const raw of excerpts) {
    const clean = raw.trim()
    if (!clean || nextText.includes(clean)) continue
    nextText = `${nextText}${nextText.trim() ? '\n' : ''}· ${clean}`
    changed = true
  }
  return { nextText, changed }
}

export interface ExamRunUiState {
  index: number
  error: string
  confirmOpen: boolean
  abandonOpen: boolean
  abandoning: boolean
  finishing: boolean
  showScratchpad: boolean
  materialOpen: boolean
  sheetOpen: boolean
  saveStatus: EssaySaveStatus
  essayText: string
  saveBlocked: boolean
  uncertainIds: string[]
  eliminatedByQuestion: Record<string, string[]>
  shenlunUseSheet: boolean
  shenlunMaterialTab: 'all' | number
  snippetOpen: boolean
  brushOn: boolean
  highlightColor: HighlightColor
  cardAlertDismissed: boolean
}

export function createInitialExamRunUiState(): ExamRunUiState {
  return {
    index: 0,
    error: '',
    confirmOpen: false,
    abandonOpen: false,
    abandoning: false,
    finishing: false,
    showScratchpad: false,
    materialOpen: false,
    sheetOpen: false,
    saveStatus: 'idle',
    essayText: '',
    saveBlocked: false,
    uncertainIds: [],
    eliminatedByQuestion: {},
    shenlunUseSheet: false,
    shenlunMaterialTab: 'all',
    snippetOpen: false,
    brushOn: false,
    highlightColor: 'yellow',
    cardAlertDismissed: false
  }
}

export type ExamRunUiAction =
  | {
      type: 'RESTORE_EXAM'
      index: number
      uncertainIds: string[]
      essayText: string
    }
  | {
      type: 'SELECT_QUESTION'
      nextIndex: number
      prevQuestion?: Question
      nextQuestion?: Question
      nextEssayText: string
    }
  | { type: 'SET_ERROR'; error: string }
  | { type: 'SET_CONFIRM_OPEN'; open: boolean }
  | { type: 'SET_ABANDON_OPEN'; open: boolean }
  | { type: 'SET_ABANDONING'; abandoning: boolean }
  | { type: 'SET_FINISHING'; finishing: boolean }
  | { type: 'SET_SHOW_SCRATCHPAD'; open: boolean }
  | { type: 'TOGGLE_SCRATCHPAD' }
  | { type: 'SET_MATERIAL_OPEN'; open: boolean }
  | { type: 'SET_SHEET_OPEN'; open: boolean }
  | { type: 'SET_SAVE_STATUS'; saveStatus: EssaySaveStatus }
  | { type: 'SET_ESSAY_TEXT'; essayText: string }
  | { type: 'SET_SAVE_BLOCKED'; blocked: boolean }
  | { type: 'SET_UNCERTAIN_IDS'; uncertainIds: string[] }
  | { type: 'TOGGLE_ELIMINATE'; questionId: string; key: string; currentAnswer: string[] }
  | { type: 'CLEAR_ELIMINATED_KEY'; questionId: string; key: string }
  | { type: 'SET_SHENLUN_USE_SHEET'; useSheet: boolean }
  | { type: 'TOGGLE_SHENLUN_USE_SHEET' }
  | { type: 'SET_SHENLUN_MATERIAL_TAB'; tab: 'all' | number }
  | { type: 'SET_SNIPPET_OPEN'; open: boolean }
  | { type: 'TOGGLE_SNIPPET' }
  | { type: 'SET_BRUSH_ON'; brushOn: boolean }
  | { type: 'SET_HIGHLIGHT_COLOR'; color: HighlightColor }
  | { type: 'DISMISS_CARD_ALERT' }
  | { type: 'BLOCK_FINISH_ON_SAVE_FAILURE'; error: string }

export function resolveQuestionEssayText(
  exam: ExamSession | undefined,
  question: Question | undefined
): string {
  if (!question || question.type !== 'essay') return ''
  return exam?.answers[question.id]?.answer?.[0] ?? ''
}

export function examRunUiReducer(state: ExamRunUiState, action: ExamRunUiAction): ExamRunUiState {
  switch (action.type) {
    case 'RESTORE_EXAM':
      return {
        ...state,
        index: action.index,
        uncertainIds: action.uncertainIds,
        essayText: action.essayText,
        shenlunMaterialTab: 'all',
        cardAlertDismissed: false
      }
    case 'SELECT_QUESTION': {
      // 换到不同材料组时自动收起材料抽屉；同一材料内切小问保持阅读位置
      const shouldCloseMaterial = Boolean(
        action.prevQuestion &&
        action.nextQuestion &&
        !isSameExamMaterialGroup(action.prevQuestion, action.nextQuestion)
      )
      return {
        ...state,
        index: action.nextIndex,
        shenlunMaterialTab: 'all',
        materialOpen: shouldCloseMaterial ? false : state.materialOpen,
        essayText: action.nextEssayText
      }
    }
    case 'SET_ERROR':
      return { ...state, error: action.error }
    case 'SET_CONFIRM_OPEN':
      return { ...state, confirmOpen: action.open }
    case 'SET_ABANDON_OPEN':
      return { ...state, abandonOpen: action.open }
    case 'SET_ABANDONING':
      return { ...state, abandoning: action.abandoning }
    case 'SET_FINISHING':
      return { ...state, finishing: action.finishing }
    case 'SET_SHOW_SCRATCHPAD':
      return { ...state, showScratchpad: action.open }
    case 'TOGGLE_SCRATCHPAD':
      return { ...state, showScratchpad: !state.showScratchpad }
    case 'SET_MATERIAL_OPEN':
      return { ...state, materialOpen: action.open }
    case 'SET_SHEET_OPEN':
      return { ...state, sheetOpen: action.open }
    case 'SET_SAVE_STATUS':
      return { ...state, saveStatus: action.saveStatus }
    case 'SET_ESSAY_TEXT':
      return { ...state, essayText: action.essayText }
    case 'SET_SAVE_BLOCKED':
      return { ...state, saveBlocked: action.blocked }
    case 'SET_UNCERTAIN_IDS':
      return { ...state, uncertainIds: action.uncertainIds }
    case 'TOGGLE_ELIMINATE': {
      // 已选中的选项不进入划除态，避免出现“内部已划除但界面仍显示选中”的无反馈状态
      if (action.currentAnswer.includes(action.key)) return state
      const list = state.eliminatedByQuestion[action.questionId] ?? []
      const nextList = list.includes(action.key)
        ? list.filter((item) => item !== action.key)
        : [...list, action.key]
      return {
        ...state,
        eliminatedByQuestion: {
          ...state.eliminatedByQuestion,
          [action.questionId]: nextList
        }
      }
    }
    case 'CLEAR_ELIMINATED_KEY': {
      const list = state.eliminatedByQuestion[action.questionId]
      if (!list || !list.includes(action.key)) return state
      return {
        ...state,
        eliminatedByQuestion: {
          ...state.eliminatedByQuestion,
          [action.questionId]: list.filter((item) => item !== action.key)
        }
      }
    }
    case 'SET_SHENLUN_USE_SHEET':
      return { ...state, shenlunUseSheet: action.useSheet }
    case 'TOGGLE_SHENLUN_USE_SHEET':
      return { ...state, shenlunUseSheet: !state.shenlunUseSheet }
    case 'SET_SHENLUN_MATERIAL_TAB':
      return { ...state, shenlunMaterialTab: action.tab }
    case 'SET_SNIPPET_OPEN':
      return { ...state, snippetOpen: action.open }
    case 'TOGGLE_SNIPPET':
      return { ...state, snippetOpen: !state.snippetOpen }
    case 'SET_BRUSH_ON':
      return { ...state, brushOn: action.brushOn }
    case 'SET_HIGHLIGHT_COLOR':
      return { ...state, highlightColor: action.color }
    case 'DISMISS_CARD_ALERT':
      return { ...state, cardAlertDismissed: true }
    case 'BLOCK_FINISH_ON_SAVE_FAILURE':
      return {
        ...state,
        saveBlocked: true,
        error: action.error,
        confirmOpen: false
      }
  }
}
