import { useEffect, useReducer, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { Button } from '@fluentui/react-components'
import type {
  AttemptResult,
  PracticeSelection,
  PracticeSession,
  Question,
  QuestionFacets
} from '@shared/contracts'
import {
  composeWrongQuestionPrompt,
  taskDataEnvelope,
  type WrongQuestionExplainStyle
} from '@shared/prompts'
import { APP_ROUTES } from '@shared/routes'
import { invoke } from '../../api'
import type { HighlightColor } from '../../components/HighlightableMaterial'
import { QuestionEditDialog } from '../../components/QuestionEditDialog'
import { QuestionFeedbackDialog } from '../../components/QuestionFeedbackDialog'
import { useReadingTypography } from '../../components/ReadingTypographyControl'
import { ScratchpadDrawer } from '../../components/ScratchpadDrawer'
import { EmptyState, ErrorState, LoadingState, Section } from '../../components/ui'
import {
  BOOLEAN_FLAG_CODEC,
  BOOLEAN_OPT_IN_CODEC,
  useLocalStorageState
} from '../../hooks/useLocalStorageState'
import { useMobileShell } from '../../hooks/useShellMode'
import { triggerHaptic } from '../../platform/capacitor-bridge'
import { streamAiAsk } from '../../services/ai-stream'
import { hasPreviousScreen } from '../../services/navigation'
import { hasOpenModal } from '../../services/shortcuts'
import { STORAGE_KEYS } from '../../services/storage-keys'
import {
  readStoredRegion,
  runFilterCascade,
  withCurrentCategoryOption,
  writeStoredRegion
} from '../../services/study-helpers'
import { useAppStore } from '../../store'
import { getCapabilities } from '../../transport'
import type { Category, SessionResult, TrainerInitial } from './constants'
import { PracticeFilterPanel } from './PracticeFilterPanel'
import { SessionSummaryView } from './SessionSummaryView'
import { TrainerMobileTopBar } from './TrainerHeader'
import { TrainerMobileOverlays } from './TrainerMobileOverlays'
import { TrainerQuestionWorkspace } from './TrainerQuestionWorkspace'
import { TrainerSidebar } from './TrainerSidebar'
import {
  buildPracticeSelection,
  createInitialTrainerFilterState,
  resolveEffectiveStartCount,
  trainerFilterReducer
} from './trainer-filter-state'
import {
  buildTrainerMaterialKey,
  createInitialTrainerSessionState,
  findNextUnansweredIndex,
  findTrainerSiblingIndices,
  isSameMaterialGroup,
  mergeSessionResult,
  trainerSessionReducer,
  type ReviewFeedback
} from './trainer-session-state'

export function Trainer({
  review = false,
  initial,
  onExit,
  onReviewMutated
}: {
  review?: boolean
  initial?: TrainerInitial
  onExit?: () => void
  onReviewMutated?: () => void
}): React.JSX.Element {
  const navigate = useNavigate()
  // 移动壳（网页/App 端窄屏）：长材料改抽屉、答题卡改贴底抽屉、操作收进贴底操作栏
  const mobile = useMobileShell()
  const refreshDashboard = useAppStore((state) => state.refreshDashboard)
  const refreshVault = useAppStore((state) => state.refreshVault)
  const showToast = useAppStore((state) => state.showToast)
  const zenMode = useAppStore((state) => state.zenMode)
  const toggleZenMode = useAppStore((state) => state.toggleZenMode)
  const vault = useAppStore((state) => state.data?.vault)
  const ai = useAppStore((state) => state.data!.ai)
  const defaultRegion = useAppStore((state) => state.data?.settings.defaultRegion ?? '')
  const [categories, setCategories] = useState<Category[]>([])
  const [categoriesLoaded, setCategoriesLoaded] = useState(false)
  const [facets, setFacets] = useState<QuestionFacets>({ years: [], regions: [], papers: [] })
  const [filter, dispatchFilter] = useReducer(trainerFilterReducer, undefined, () =>
    createInitialTrainerFilterState({
      review,
      initial,
      defaultRegion,
      storedRegion: readStoredRegion(STORAGE_KEYS.practiceRegion)
    })
  )
  const [debouncedKeyword, setDebouncedKeyword] = useState(initial?.query?.trim() ?? '')
  const [state, dispatch] = useReducer(
    trainerSessionReducer,
    review,
    createInitialTrainerSessionState
  )
  const reading = useReadingTypography()
  const [showTimer, setShowTimer] = useLocalStorageState<boolean>(
    STORAGE_KEYS.practiceShowTimer,
    true,
    BOOLEAN_FLAG_CODEC
  )
  const [materialSplit, setMaterialSplit] = useLocalStorageState<boolean>(
    STORAGE_KEYS.practiceMaterialSplit,
    true,
    BOOLEAN_FLAG_CODEC
  )
  const [rapidMode, setRapidMode] = useLocalStorageState<boolean>(
    STORAGE_KEYS.practiceRapidMode,
    false,
    BOOLEAN_OPT_IN_CODEC
  )
  // 局部弹窗/抽屉/笔刷等纯视觉开关
  const [editOpen, setEditOpen] = useState(false)
  const [feedbackOpen, setFeedbackOpen] = useState(false)
  const [materialOpen, setMaterialOpen] = useState(false)
  const [sheetOpen, setSheetOpen] = useState(false)
  const [showFormulaCard, setShowFormulaCard] = useState(false)
  const [showScratchpad, setShowScratchpad] = useState(false)
  const [brushOn, setBrushOn] = useState(false)
  const [highlightColor, setHighlightColor] = useState<HighlightColor>('yellow')
  const startedAt = useRef(Date.now())
  const currentQuestionIdRef = useRef('')
  const activeSessionIdRef = useRef('')
  const aiStreamCancelRef = useRef<(() => void) | null>(null)
  const rapidAdvanceTimerRef = useRef<number | undefined>(undefined)

  useEffect(() => {
    return () => {
      aiStreamCancelRef.current?.()
      window.clearTimeout(rapidAdvanceTimerRef.current)
    }
  }, [])

  useEffect(() => {
    const trimmed = filter.keyword.trim()
    if (!trimmed) {
      setDebouncedKeyword('')
      return
    }
    const timer = window.setTimeout(() => setDebouncedKeyword(trimmed), 180)
    return () => window.clearTimeout(timer)
  }, [filter.keyword])

  const hasInitialDeepLink = Boolean(initial)
  const startSessionRef = useRef<typeof startSession | null>(null)
  const restoreSessionRef = useRef<typeof restoreSession | null>(null)
  const reloadSessionResultsRef = useRef<typeof reloadSessionResults | null>(null)

  useEffect(() => {
    // 科目、地区及其余筛选变动时级联刷新：先取 facets 校正失效的地区 / 年份 / 试卷，再用有效值请求模块列表
    let cancelled = false
    const subjectFilter =
      filter.subject === 'xingce' || filter.subject === 'shenlun' ? filter.subject : undefined
    void runFilterCascade({
      region: filter.region,
      year: filter.year,
      paper: filter.paper,
      loadFacets: () =>
        invoke<QuestionFacets>({
          method: 'vault.facets',
          params: {
            subject: review ? undefined : subjectFilter,
            region: filter.region || undefined
          }
        }),
      loadCategories: (valid) =>
        invoke<Category[]>({
          method: 'vault.categories',
          params: review
            ? {}
            : {
                subject: subjectFilter,
                year: valid.year ? Number(valid.year) : undefined,
                region: filter.region || undefined,
                paper: valid.paper || undefined,
                difficulty: filter.difficulty
                  ? (Number(filter.difficulty) as 1 | 2 | 3 | 4 | 5)
                  : undefined,
                query: debouncedKeyword || undefined,
                onlyWrong: filter.onlyWrong || undefined,
                wrongCause:
                  filter.onlyWrong && filter.wrongCauseFilter ? filter.wrongCauseFilter : undefined,
                minWrongCount:
                  filter.onlyWrong && filter.minWrongCount ? filter.minWrongCount : undefined,
                onlyFavorite: filter.onlyFavorite || undefined,
                onlyUnattempted: filter.onlyUnattempted || undefined
              }
        })
    }).then((step) => {
      if (cancelled) return
      setFacets(step.facets ?? { years: [], regions: [], papers: [] })
      if (step.region !== filter.region && !review && !hasInitialDeepLink) {
        writeStoredRegion(STORAGE_KEYS.practiceRegion, step.region)
      }
      if (step.kind === 'categories-failed') {
        dispatchFilter({
          type: 'APPLY_CASCADE',
          region: step.region,
          year: step.year,
          paper: step.paper
        })
        setCategories([])
        setCategoriesLoaded(true)
        return
      }
      if (step.kind === 'ready') {
        setCategories(step.categories)
        setCategoriesLoaded(true)
        dispatchFilter({
          type: 'APPLY_CASCADE',
          region: step.region,
          year: step.year,
          paper: step.paper,
          availableCategories: step.categories.map((item) => item.name)
        })
      }
    })
    return () => {
      cancelled = true
    }
  }, [
    review,
    filter.subject,
    filter.region,
    filter.year,
    filter.paper,
    filter.difficulty,
    debouncedKeyword,
    filter.onlyWrong,
    filter.wrongCauseFilter,
    filter.minWrongCount,
    filter.onlyFavorite,
    filter.onlyUnattempted,
    hasInitialDeepLink,
    vault?.lastIndexedAt,
    state.configPanelRefreshKey
  ])

  // 会话恢复只在挂载时查一次；若带 questionId 或 resumeActive 则按需直达训练
  useEffect(() => {
    if (!review && initial?.questionId) {
      void startSessionRef.current?.({
        mode: 'sequence',
        count: 1,
        feedbackMode: 'immediate',
        questionIds: [initial.questionId]
      })
      return
    }
    void invoke<PracticeSession | undefined>({
      method: 'practice.session.active',
      params: { mode: review ? 'review' : 'practice' }
    })
      .then((active) => {
        if (active) {
          if (review || initial?.resumeActive) {
            restoreSessionRef.current?.(active)
            void reloadSessionResultsRef.current?.(active)
          } else dispatch({ type: 'SET_PENDING_SESSION', pendingSession: active })
        } else if (review) {
          void startSessionRef.current?.({ mode: 'review', count: 50, feedbackMode: 'immediate' })
        } else {
          dispatch({ type: 'SET_LOADING', loading: false })
        }
      })
      .catch(() => {
        if (review)
          void startSessionRef.current?.({ mode: 'review', count: 50, feedbackMode: 'immediate' })
        else dispatch({ type: 'SET_LOADING', loading: false })
      })
  }, [review, initial?.questionId, initial?.resumeActive])

  const jumpSeqRef = useRef(0)
  startSessionRef.current = startSession
  restoreSessionRef.current = restoreSession
  reloadSessionResultsRef.current = reloadSessionResults
  const current = state.questions[state.index]
  currentQuestionIdRef.current = current?.id ?? ''
  activeSessionIdRef.current = state.session?.id ?? ''
  const currentRecord = current
    ? state.sessionResults.find((item) => item.questionId === current.id)
    : undefined
  const currentEliminated = current ? (state.eliminatedByQuestion[current.id] ?? []) : []

  // 移动端换材料组时自动收起材料面板，同一材料的第 N 问之间切换保持展开
  let materialGroupKey = ''
  if (mobile && current?.material) {
    for (let qIdx = 0; qIdx < state.questions.length; qIdx += 1) {
      const candidate = state.questions[qIdx]
      if (candidate && isSameMaterialGroup(current, candidate)) {
        materialGroupKey = `mat-group:${candidate.id}`
        break
      }
    }
    if (!materialGroupKey) materialGroupKey = `q:${current.id}`
  }
  const materialGroupKeyRef = useRef('')
  useEffect(() => {
    if (materialGroupKeyRef.current === materialGroupKey) return
    materialGroupKeyRef.current = materialGroupKey
    setMaterialOpen(false)
  }, [materialGroupKey])

  function cancelRapidAdvance(): void {
    window.clearTimeout(rapidAdvanceTimerRef.current)
    dispatch({ type: 'SET_RAPID_ADVANCE_PENDING', pending: false })
  }

  function toggleTimerVisibility(): void {
    setShowTimer((value) => !value)
  }

  function toggleEliminate(key: string, event: React.MouseEvent): void {
    event.preventDefault()
    if (!current) return
    dispatch({
      type: 'TOGGLE_ELIMINATE',
      questionId: current.id,
      key,
      locked: Boolean(state.result || currentRecord)
    })
  }

  const currentQuestionId = current?.id

  useEffect(() => {
    if (!currentQuestionId) return
    let cancelled = false
    void invoke<string>({ method: 'note.get', params: { questionId: currentQuestionId } })
      .then((value) => {
        if (!cancelled) dispatch({ type: 'SET_NOTE', note: value })
      })
      .catch(() => {
        if (!cancelled) dispatch({ type: 'SET_NOTE', note: '' })
      })
    void invoke<boolean>({ method: 'favorite.get', params: { questionId: currentQuestionId } })
      .then((value) => {
        if (!cancelled) dispatch({ type: 'SET_FAVORITE', favorite: value })
      })
      .catch(() => {
        if (!cancelled) dispatch({ type: 'SET_FAVORITE', favorite: false })
      })
    return () => {
      cancelled = true
    }
  }, [currentQuestionId])

  const onKeyDownRef = useRef<(event: KeyboardEvent) => void>(() => {})
  onKeyDownRef.current = (event: KeyboardEvent): void => {
    const targetEl = event.target as HTMLElement | null
    const isOptionButton = Boolean(targetEl?.closest('.option-button'))
    if (
      !current ||
      state.loading ||
      hasOpenModal() ||
      targetEl?.isContentEditable ||
      Boolean(targetEl?.closest('.scratchpad-drawer')) ||
      event.target instanceof HTMLInputElement ||
      event.target instanceof HTMLTextAreaElement ||
      event.target instanceof HTMLSelectElement ||
      (event.target instanceof HTMLButtonElement &&
        !isOptionButton &&
        (event.key === 'Enter' || event.key === ' '))
    )
      return
    if (event.altKey && !event.ctrlKey && !event.metaKey && event.key.toLowerCase() === 'd') {
      event.preventDefault()
      setShowScratchpad((value) => !value)
      return
    }
    if (event.ctrlKey || event.metaKey || event.altKey) return
    const keyLower = event.key.toLowerCase()
    if (keyLower === 's') {
      event.preventDefault()
      setShowScratchpad((value) => !value)
      return
    }
    if (keyLower === 'u') {
      event.preventDefault()
      void toggleUncertain()
      return
    }
    if (event.key === 'ArrowLeft' && state.index > 0) {
      event.preventDefault()
      void jumpTo(state.index - 1)
      return
    }
    if (event.key === 'ArrowRight' && state.index + 1 < state.questions.length) {
      event.preventDefault()
      void jumpTo(state.index + 1)
      return
    }
    const optionIndex = /^[1-8]$/.test(event.key)
      ? Number(event.key) - 1
      : /^[a-h]$/i.test(event.key)
        ? event.key.toUpperCase().charCodeAt(0) - 65
        : -1
    const option = current.options[optionIndex]
    if (option && !state.result && !currentRecord) choose(option.key)
    if (review && state.result?.correct && /^[1-4]$/.test(event.key)) {
      const ratingMap = ['forgot', 'hard', 'normal', 'easy'] as const
      const chosenFeedback = ratingMap[Number(event.key) - 1]
      if (chosenFeedback) {
        event.preventDefault()
        void rateReview(chosenFeedback)
        return
      }
    }
    if (
      event.key === 'Enter' &&
      !state.result &&
      !currentRecord &&
      (state.selected.length || state.essayAnswer.trim())
    ) {
      event.preventDefault()
      void submit()
    }
    if (keyLower === 'n' && (state.result || currentRecord)) void next()
  }

  useEffect(() => {
    const listener = (event: KeyboardEvent): void => onKeyDownRef.current(event)
    window.addEventListener('keydown', listener)
    return () => window.removeEventListener('keydown', listener)
  }, [])

  function restoreSession(active: PracticeSession, clearAll = false): void {
    activeSessionIdRef.current = active.id
    startedAt.current = Date.now()
    dispatchFilter({ type: 'SET_FEEDBACK_MODE', feedbackMode: active.feedbackMode })
    dispatch({ type: 'RESTORE_SESSION', active, clearAll })
  }

  /** 会话恢复：从 attempts 重建本组已答记录，支撑「整组汇总解析」恢复与右侧答题卡回看 */
  async function reloadSessionResults(active: PracticeSession): Promise<void> {
    try {
      const records = await invoke<
        Array<{ questionId: string; answer: string[]; correct: boolean }>
      >({ method: 'practice.session.results', params: { id: active.id } })
      const rebuilt: SessionResult[] = records.map((record) => {
        const snapshot = active.questionSnapshots[record.questionId]
        return {
          questionId: record.questionId,
          answer: record.answer,
          result: {
            attemptId: '',
            correct: record.correct,
            expected: snapshot?.answer ?? [],
            explanation: snapshot?.explanation ?? '',
            nextReviewAt: undefined,
            mastered: false
          }
        }
      })
      if (activeSessionIdRef.current !== active.id) return
      dispatch({
        type: 'MERGE_RELOADED_RESULTS',
        rebuilt,
        active,
        currentQuestionId: currentQuestionIdRef.current
      })
    } catch {
      // 拉取失败退化为内存态：不阻塞恢复本身
    }
  }

  async function startSession(override?: PracticeSelection): Promise<void> {
    dispatch({ type: 'SET_LOADING', loading: true })
    dispatch({ type: 'SET_ERROR', error: '' })
    try {
      const effectiveCount = override ? override.count : resolveEffectiveStartCount(filter)
      if (!override && effectiveCount !== filter.count) {
        dispatchFilter({ type: 'SET_COUNT', count: effectiveCount })
      }
      const selection = override ?? buildPracticeSelection(filter, effectiveCount)
      const created = await invoke<PracticeSession>({
        method: 'practice.session.start',
        params: selection
      })
      restoreSession(created, true)
      // 速查卡展开状态属于「本组」，新开一组时收起
      setShowFormulaCard(false)
    } catch (cause) {
      const msg = cause instanceof Error ? cause.message : '选题失败'
      dispatch({
        type: 'START_SESSION_FAILED',
        error: review && msg.includes('没有可用题目') ? '' : msg
      })
    }
  }

  async function abandonPending(): Promise<void> {
    if (!state.pendingSession) return
    await invoke({
      method: 'practice.session.complete',
      params: { id: state.pendingSession.id, abandoned: true }
    })
    dispatch({ type: 'SET_PENDING_SESSION', pendingSession: undefined })
  }

  function choose(key: string): void {
    if (!current || state.result || currentRecord || state.loading) return
    dispatch({ type: 'CHOOSE_OPTION', questionId: current.id, questionType: current.type, key })
    if (current.type !== 'multiple' && rapidMode) {
      void submit([key])
    }
  }

  async function toggleUncertain(): Promise<void> {
    if (!state.session || !current) return
    cancelRapidAdvance()
    const uncertainIds = state.session.uncertainIds.includes(current.id)
      ? state.session.uncertainIds.filter((id) => id !== current.id)
      : [...state.session.uncertainIds, current.id]
    const updated = await invoke<PracticeSession>({
      method: 'practice.session.update',
      params: { id: state.session.id, uncertainIds }
    })
    dispatch({ type: 'SET_SESSION', session: updated })
  }

  async function toggleFavorite(): Promise<void> {
    if (!current) return
    cancelRapidAdvance()
    const targetId = current.id
    const nextVal = !state.favorite
    try {
      await invoke({ method: 'favorite.set', params: { questionId: targetId, favorite: nextVal } })
      if (currentQuestionIdRef.current === targetId) {
        dispatch({ type: 'SET_FAVORITE', favorite: nextVal })
      }
    } catch (cause) {
      if (currentQuestionIdRef.current === targetId) {
        dispatch({
          type: 'SET_ERROR',
          error: cause instanceof Error ? cause.message : '收藏操作失败'
        })
      }
    }
  }

  async function submit(overrideAnswer?: string[]): Promise<void> {
    if (!current || state.loading) return
    const answer =
      current.type === 'essay' ? [state.essayAnswer.trim()] : (overrideAnswer ?? state.selected)
    if (!answer[0]) {
      dispatch({ type: 'SET_ERROR', error: '请先填写或选择答案' })
      return
    }
    const submittedQuestionId = current.id
    const submittedSessionId = state.session?.id ?? ''
    void triggerHaptic('submit', useAppStore.getState().data?.settings.hapticsEnabled ?? true)
    dispatch({ type: 'SET_LOADING', loading: true })
    dispatch({ type: 'SET_ERROR', error: '' })
    cancelRapidAdvance()
    try {
      const response = await invoke<AttemptResult>({
        method: 'attempt.submit',
        params: {
          questionId: submittedQuestionId,
          answer,
          durationSeconds: Math.round((Date.now() - startedAt.current) / 1000),
          mode: review ? 'review' : 'practice',
          sessionId: state.session?.id,
          wrongCause: state.wrongCause
        }
      })
      void refreshDashboard()
      if (review) onReviewMutated?.()
      if (activeSessionIdRef.current !== submittedSessionId) return
      const record: SessionResult = { questionId: submittedQuestionId, result: response, answer }
      const updatedResults = mergeSessionResult(state.sessionResults, record)
      const isImmediateCurrent =
        filter.feedbackMode !== 'summary' && currentQuestionIdRef.current === submittedQuestionId
      dispatch({
        type: 'RECORD_ATTEMPT',
        record,
        immediateResult: isImmediateCurrent ? response : undefined
      })
      if (filter.feedbackMode === 'summary') {
        const answeredIds = new Set(updatedResults.map((item) => item.questionId))
        const nextUnanswered = findNextUnansweredIndex(state.questions, answeredIds, state.index)
        if (nextUnanswered === -1) {
          if (state.session)
            await invoke({ method: 'practice.session.complete', params: { id: state.session.id } })
          dispatch({ type: 'SET_SUMMARY_COMPLETE', complete: true })
        } else if (currentQuestionIdRef.current === submittedQuestionId) {
          await jumpTo(nextUnanswered, updatedResults)
        }
      } else if (isImmediateCurrent) {
        if (rapidMode && !review && response.correct && state.index + 1 < state.questions.length) {
          dispatch({ type: 'SET_RAPID_ADVANCE_PENDING', pending: true })
          const currentIdxSnapshot = state.index
          rapidAdvanceTimerRef.current = window.setTimeout(() => {
            dispatch({ type: 'SET_RAPID_ADVANCE_PENDING', pending: false })
            if (currentQuestionIdRef.current === submittedQuestionId) {
              void jumpTo(currentIdxSnapshot + 1, updatedResults)
            }
          }, 650)
        }
        void invoke<Question[]>({
          method: 'questions.similar',
          params: { id: submittedQuestionId, limit: 3 }
        })
          .then((similarList) => {
            if (currentQuestionIdRef.current === submittedQuestionId) {
              dispatch({ type: 'SET_SIMILAR', similar: similarList })
            }
          })
          .catch(() => {})
      }
    } catch (cause) {
      const msg = cause instanceof Error ? cause.message : '提交失败'
      if (currentQuestionIdRef.current === submittedQuestionId) {
        dispatch({ type: 'SET_ERROR', error: msg })
      } else {
        showToast(`上一题提交失败：${msg}`)
      }
    } finally {
      dispatch({ type: 'SET_LOADING', loading: false })
    }
  }

  async function jumpTo(
    targetIndex: number,
    resultsPool: SessionResult[] = state.sessionResults
  ): Promise<void> {
    if (targetIndex < 0 || targetIndex >= state.questions.length) return
    aiStreamCancelRef.current?.()
    aiStreamCancelRef.current = null
    window.clearTimeout(rapidAdvanceTimerRef.current)
    startedAt.current = Date.now()
    const target = state.questions[targetIndex]
    const existing = target ? resultsPool.find((item) => item.questionId === target.id) : undefined
    dispatch({
      type: 'JUMP_TO_QUESTION',
      targetIndex,
      existing,
      target,
      feedbackMode: filter.feedbackMode
    })
    if (existing && target && filter.feedbackMode === 'immediate') {
      void invoke<Question[]>({
        method: 'questions.similar',
        params: { id: target.id, limit: 3 }
      })
        .then((list) => {
          if (currentQuestionIdRef.current === target.id) {
            dispatch({ type: 'SET_SIMILAR', similar: list })
          }
        })
        .catch(() => {
          if (currentQuestionIdRef.current === target.id) {
            dispatch({ type: 'SET_SIMILAR', similar: [] })
          }
        })
    }
    if (state.session) {
      const seq = (jumpSeqRef.current += 1)
      const sessionId = state.session.id
      void invoke<PracticeSession>({
        method: 'practice.session.update',
        params: { id: sessionId, currentIndex: targetIndex }
      })
        .then((updated) => {
          if (jumpSeqRef.current === seq && activeSessionIdRef.current === sessionId) {
            dispatch({ type: 'SET_SESSION', session: updated })
          }
        })
        .catch(() => {})
    }
  }

  async function next(): Promise<void> {
    if (state.index + 1 >= state.questions.length) {
      if (state.session) {
        await invoke({ method: 'practice.session.complete', params: { id: state.session.id } })
      }
      if (review) onReviewMutated?.()
      setShowFormulaCard(false)
      dispatch({ type: 'EXIT_TO_CONFIG' })
      return
    }
    await jumpTo(state.index + 1)
  }

  function exitTraining(): void {
    if (review) {
      if (onExit) {
        onExit()
        return
      }
      if (hasPreviousScreen()) navigate(-1)
      else navigate(APP_ROUTES.home)
      return
    }
    aiStreamCancelRef.current?.()
    cancelRapidAdvance()
    setShowFormulaCard(false)
    setSheetOpen(false)
    dispatch({ type: 'EXIT_TO_CONFIG' })
    void invoke<PracticeSession | undefined>({
      method: 'practice.session.active',
      params: { mode: 'practice' }
    })
      .then((pendingSession) => dispatch({ type: 'SET_PENDING_SESSION', pendingSession }))
      .catch(() => {})
  }

  async function saveNote(): Promise<void> {
    if (!current) return
    try {
      await invoke({ method: 'note.save', params: { questionId: current.id, content: state.note } })
      showToast('笔记已保存')
    } catch (cause) {
      dispatch({
        type: 'SET_ERROR',
        error: cause instanceof Error ? cause.message : '笔记保存失败'
      })
    }
  }

  async function rateReview(feedback: ReviewFeedback): Promise<void> {
    if (!current || !state.result) return
    const targetQuestionId = current.id
    const baseResult = state.result
    cancelRapidAdvance()
    dispatch({ type: 'SET_REVIEW_FEEDBACK', feedback })
    try {
      const rated = await invoke<{
        nextReviewAt?: string
        mastered: boolean
        intervalDays?: number
        reviewStage: number
      }>({
        method: 'review.rate',
        params: {
          questionId: targetQuestionId,
          feedback,
          baselineStreak: baseResult.reviewBaseline?.streak,
          baselineStage: baseResult.reviewBaseline?.stage
        }
      })
      const updatedResult: AttemptResult = {
        ...baseResult,
        nextReviewAt: rated.nextReviewAt,
        mastered: rated.mastered,
        intervalDays: rated.intervalDays
      }
      dispatch({
        type: 'APPLY_REVIEW_RATING',
        questionId: targetQuestionId,
        updatedResult,
        isCurrent: currentQuestionIdRef.current === targetQuestionId
      })
      void refreshDashboard()
      onReviewMutated?.()
      const labelMap: Record<ReviewFeedback, string> = {
        forgot: '已标记重来，1 天后再次巩固',
        hard: `已标记困难，${rated.intervalDays ?? 1} 天后复习`,
        normal: rated.mastered
          ? '掌握达标，已移出待复习队列'
          : `已标记掌握，阶梯推进至 ${rated.intervalDays ?? 3} 天后复习`,
        easy: rated.mastered
          ? '秒杀达标，已移出待复习队列'
          : `已标记秒杀，跃迁至 ${rated.intervalDays ?? 7} 天后复习`
      }
      showToast(labelMap[feedback])
    } catch (cause) {
      if (currentQuestionIdRef.current === targetQuestionId) {
        dispatch({
          type: 'SET_ERROR',
          error: cause instanceof Error ? cause.message : '记忆评级更新失败'
        })
      }
    }
  }

  async function enqueueSingleUncertain(questionId: string): Promise<void> {
    if (state.enqueuedIds.includes(questionId)) return
    try {
      const res = await invoke<{ added: number; skipped: number }>({
        method: 'review.enqueue',
        params: { questionIds: [questionId], reason: '蒙对/不确定' }
      })
      dispatch({ type: 'MARK_ENQUEUED', questionId })
      void refreshDashboard()
      showToast(res.added > 0 ? '已加入明日间隔复习队列' : '该题已在待复习队列中')
    } catch (cause) {
      showToast(cause instanceof Error ? cause.message : '加入复习队列失败')
    }
  }

  async function appendSimilarQuestions(items: Question[]): Promise<void> {
    const existingIds = new Set(state.questions.map((item) => item.id))
    const toAppend = items.filter((item) => !existingIds.has(item.id))
    if (!toAppend.length) return
    try {
      let updatedSession: PracticeSession | undefined
      if (state.session) {
        updatedSession = await invoke<PracticeSession>({
          method: 'practice.session.update',
          params: { id: state.session.id, appendQuestionIds: toAppend.map((item) => item.id) }
        })
      }
      dispatch({ type: 'APPEND_QUESTIONS', items: toAppend, updatedSession })
      showToast(`已将 ${toAppend.length} 道相似题追加到本组末尾`)
    } catch (cause) {
      dispatch({
        type: 'SET_ERROR',
        error: cause instanceof Error ? cause.message : '追加相似题失败'
      })
    }
  }

  async function askAiAboutCurrent(overrideStyle?: WrongQuestionExplainStyle): Promise<void> {
    if (!current || !state.result || state.aiBusy) return
    const style = overrideStyle ?? state.aiExplainStyle
    const targetQuestionId = current.id
    aiStreamCancelRef.current?.()
    dispatch({ type: 'SET_AI_BUSY', busy: true })
    dispatch({ type: 'SET_AI_EXPLANATION', content: '' })
    dispatch({ type: 'SET_ERROR', error: '' })
    try {
      const handle = streamAiAsk(
        {
          purpose: 'explain',
          messages: [
            {
              role: 'system',
              content: composeWrongQuestionPrompt({
                subject: current.subject,
                category: current.category,
                style
              })
            },
            {
              role: 'user',
              content: taskDataEnvelope('错题讲解输入', {
                question: {
                  subject: current.subject,
                  category: current.category,
                  type: current.type,
                  material: current.material ?? '',
                  stem: current.stem,
                  options: current.options
                },
                studentAnswer: state.selected.length ? state.selected : state.essayAnswer,
                referenceAnswer: state.result.expected,
                referenceExplanation: state.result.explanation
              })
            }
          ]
        },
        (accumulated) => {
          if (currentQuestionIdRef.current === targetQuestionId) {
            dispatch({ type: 'SET_AI_EXPLANATION', content: accumulated })
          }
        }
      )
      aiStreamCancelRef.current = handle.cancel
      const response = await handle.promise
      if (currentQuestionIdRef.current === targetQuestionId) {
        dispatch({
          type: 'SET_AI_EXPLANATION',
          content:
            response.aborted && response.content.trim()
              ? `${response.content}\n\n*(已停止生成)*`
              : response.content
        })
      }
    } catch (cause) {
      if (currentQuestionIdRef.current === targetQuestionId) {
        dispatch({
          type: 'SET_ERROR',
          error: cause instanceof Error ? cause.message : 'AI 讲解失败'
        })
      }
    } finally {
      aiStreamCancelRef.current = null
      dispatch({ type: 'SET_AI_BUSY', busy: false })
    }
  }

  if (state.loading && !current) return <LoadingState label="正在准备题目" />

  if (state.summaryComplete) {
    return (
      <SessionSummaryView
        questions={state.questions}
        sessionResults={state.sessionResults}
        uncertainIds={state.session?.uncertainIds ?? []}
        summaryOnlyWrong={state.summaryOnlyWrong}
        onToggleOnlyWrong={() => dispatch({ type: 'TOGGLE_SUMMARY_ONLY_WRONG' })}
        onRetryWrong={(wrongQuestions) => {
          dispatch({ type: 'RESET_SUMMARY_FLAGS' })
          void startSession({
            mode: 'sequence',
            count: wrongQuestions.length,
            feedbackMode: filter.feedbackMode,
            questionIds: wrongQuestions.map((q) => q.id)
          })
        }}
        onBackToConfig={() => {
          setShowFormulaCard(false)
          dispatch({ type: 'EXIT_TO_CONFIG', clearSummary: true })
        }}
      />
    )
  }

  if (!state.questions.length) {
    if (state.pendingSession) {
      const pending = state.pendingSession
      return (
        <Section
          title="发现未完成训练"
          description={`上次停在第 ${pending.currentIndex + 1}/${pending.questionIds.length} 题，题目快照已保留。`}
        >
          <div className="button-row">
            <Button
              appearance="primary"
              onClick={() => {
                restoreSession(pending)
                void reloadSessionResults(pending)
              }}
            >
              继续上次训练
            </Button>
            <Button onClick={() => void abandonPending()}>放弃并新建</Button>
          </div>
        </Section>
      )
    }
    if (review) {
      return (
        <>
          {state.error && <ErrorState message={state.error} />}
          <EmptyState
            title="今天没有到期错题"
            description="答错后次日进入复习，反馈等级会调整下次间隔，稳定答对后标记为掌握。"
            actionLabel="刷新复习队列"
            onAction={() =>
              void startSession({ mode: 'review', count: 50, feedbackMode: 'immediate' })
            }
          />
        </>
      )
    }
    const clearFilterError = (): void => {
      if (state.error) dispatch({ type: 'SET_ERROR', error: '' })
    }
    return (
      <PracticeFilterPanel
        error={state.error}
        mode={filter.mode}
        onModeChange={(mode) => dispatchFilter({ type: 'SET_MODE', mode })}
        subject={filter.subject}
        onSubjectChange={(nextSubject) => {
          clearFilterError()
          dispatchFilter({ type: 'SET_SUBJECT', subject: nextSubject })
        }}
        category={filter.category}
        onCategoryChange={(nextCategory) => {
          clearFilterError()
          dispatchFilter({ type: 'SET_CATEGORY', category: nextCategory })
        }}
        categories={withCurrentCategoryOption(categories, filter.category)}
        categoriesLoaded={categoriesLoaded}
        difficulty={filter.difficulty}
        onDifficultyChange={(nextDifficulty) => {
          clearFilterError()
          dispatchFilter({ type: 'SET_DIFFICULTY', difficulty: nextDifficulty })
        }}
        feedbackMode={filter.feedbackMode}
        onFeedbackModeChange={(feedbackMode) =>
          dispatchFilter({ type: 'SET_FEEDBACK_MODE', feedbackMode })
        }
        keyword={filter.keyword}
        onKeywordChange={(nextKeyword) => {
          clearFilterError()
          dispatchFilter({ type: 'SET_KEYWORD', keyword: nextKeyword })
        }}
        year={filter.year}
        onYearChange={(nextYear) => {
          clearFilterError()
          dispatchFilter({ type: 'SET_YEAR', year: nextYear })
        }}
        facets={facets}
        region={filter.region}
        paper={filter.paper}
        onRegionOrPaperChange={(nextRegion, nextPaper) => {
          clearFilterError()
          dispatchFilter({ type: 'SET_REGION_OR_PAPER', region: nextRegion, paper: nextPaper })
          if (!review) writeStoredRegion(STORAGE_KEYS.practiceRegion, nextRegion)
        }}
        onPaperChange={(nextPaper) => {
          clearFilterError()
          dispatchFilter({ type: 'SET_PAPER', paper: nextPaper })
        }}
        count={filter.count}
        onCountChange={(count) => dispatchFilter({ type: 'SET_COUNT', count })}
        onlyUnattempted={filter.onlyUnattempted}
        onOnlyUnattemptedChange={(checked) => {
          clearFilterError()
          dispatchFilter({ type: 'SET_ONLY_UNATTEMPTED', checked })
        }}
        onlyWrong={filter.onlyWrong}
        onOnlyWrongChange={(checked) => {
          clearFilterError()
          dispatchFilter({ type: 'SET_ONLY_WRONG', checked })
        }}
        wrongCauseFilter={filter.onlyWrong ? filter.wrongCauseFilter : ''}
        onClearWrongCauseFilter={() => {
          clearFilterError()
          dispatchFilter({ type: 'CLEAR_WRONG_CAUSE' })
        }}
        minWrongCount={filter.onlyWrong ? filter.minWrongCount : undefined}
        onClearMinWrongCount={() => {
          clearFilterError()
          dispatchFilter({ type: 'CLEAR_MIN_WRONG_COUNT' })
        }}
        onlyFavorite={filter.onlyFavorite}
        onOnlyFavoriteChange={(checked) => {
          clearFilterError()
          dispatchFilter({ type: 'SET_ONLY_FAVORITE', checked })
        }}
        onStart={() => void startSession()}
      />
    )
  }

  if (!current) {
    return (
      <EmptyState
        title="题目快照不可用"
        description="该会话可能损坏，请放弃后重新生成。"
        actionLabel="返回配置"
        onAction={() => dispatch({ type: 'EXIT_TO_CONFIG' })}
      />
    )
  }

  const uncertain = state.session?.uncertainIds.includes(current.id) ?? false
  const answeredMap = new Map(state.sessionResults.map((item) => [item.questionId, item]))
  const locked = Boolean(state.result || currentRecord)
  const typeLabel =
    current.type === 'single'
      ? '单选题'
      : current.type === 'multiple'
        ? '多选题'
        : current.type === 'judge'
          ? '判断题'
          : '主观题'
  const siblingIndices = findTrainerSiblingIndices(state.questions, current)
  const sharedMaterialKey = buildTrainerMaterialKey(state.questions, current, siblingIndices)
  const canEditQuestion = Boolean(
    getCapabilities().localVault && !vault?.isBuiltin && !vault?.readOnly && current.filePath
  )
  const formulaCardAvailable = current.subject !== 'shenlun'

  return (
    <div className="question-shell">
      {mobile && (
        <TrainerMobileTopBar
          review={review}
          index={state.index}
          total={state.questions.length}
          currentId={current.id}
          timerResetKey={state.timerResetKey}
          startedAtRef={startedAt}
          locked={locked}
          showTimer={showTimer}
          showScratchpad={showScratchpad}
          rapidMode={rapidMode}
          formulaCardAvailable={formulaCardAvailable}
          showFormulaCard={showFormulaCard}
          zenMode={zenMode}
          brushOn={brushOn}
          highlightColor={highlightColor}
          reading={reading}
          onExit={exitTraining}
          onToggleTimer={toggleTimerVisibility}
          onToggleScratchpad={() => {
            cancelRapidAdvance()
            setShowScratchpad((value) => !value)
          }}
          onRapidModeChange={(checked) => {
            cancelRapidAdvance()
            setRapidMode(checked)
          }}
          onShowFormulaCardChange={setShowFormulaCard}
          onToggleZenMode={toggleZenMode}
          onBrushOnChange={setBrushOn}
          onHighlightColorChange={setHighlightColor}
        />
      )}
      <TrainerQuestionWorkspace
        review={review}
        mobile={mobile}
        index={state.index}
        questions={state.questions}
        current={current}
        typeLabel={typeLabel}
        error={state.error}
        loading={state.loading}
        locked={locked}
        uncertain={uncertain}
        favorite={state.favorite}
        rapidAdvancePending={state.rapidAdvancePending}
        startedAtRef={startedAt}
        timerResetKey={state.timerResetKey}
        showTimer={showTimer}
        materialSplit={materialSplit}
        materialOpen={materialOpen}
        rapidMode={rapidMode}
        formulaCardAvailable={formulaCardAvailable}
        showFormulaCard={showFormulaCard}
        showScratchpad={showScratchpad}
        canEditQuestion={canEditQuestion}
        vault={vault}
        zenMode={zenMode}
        brushOn={brushOn}
        highlightColor={highlightColor}
        reading={reading}
        siblingIndices={siblingIndices}
        sharedMaterialKey={sharedMaterialKey}
        answeredMap={answeredMap}
        selected={state.selected}
        essayAnswer={state.essayAnswer}
        currentEliminated={currentEliminated}
        result={state.result}
        reviewFeedback={state.reviewFeedback}
        enqueued={state.enqueuedIds.includes(current.id)}
        onToggleTimer={toggleTimerVisibility}
        onExit={exitTraining}
        onToggleMaterialSplit={() => setMaterialSplit((value) => !value)}
        onMaterialOpenChange={setMaterialOpen}
        onToggleRapidMode={() => {
          cancelRapidAdvance()
          setRapidMode((value) => !value)
        }}
        onToggleFormulaCard={() => setShowFormulaCard((value) => !value)}
        onToggleScratchpad={() => setShowScratchpad((value) => !value)}
        onOpenEdit={() => {
          cancelRapidAdvance()
          setEditOpen(true)
        }}
        onOpenFeedback={() => {
          cancelRapidAdvance()
          setFeedbackOpen(true)
        }}
        onToggleZenMode={toggleZenMode}
        onJumpTo={(qIdx) => void jumpTo(qIdx)}
        onOpenShenlun={(questionId) =>
          navigate(`${APP_ROUTES.shenlunSolution}?promptId=${encodeURIComponent(questionId)}`)
        }
        onEssayAnswerChange={(value) => dispatch({ type: 'SET_ESSAY_ANSWER', value })}
        onChooseOption={choose}
        onToggleEliminate={toggleEliminate}
        onRateReview={(feedback) => void rateReview(feedback)}
        onEnqueueUncertain={(questionId) => void enqueueSingleUncertain(questionId)}
        onToggleFavorite={() => void toggleFavorite()}
        onToggleUncertain={() => void toggleUncertain()}
        onSubmit={() => void submit()}
        onNext={() => void next()}
      />
      <TrainerSidebar
        questions={state.questions}
        index={state.index}
        current={current}
        session={state.session}
        sessionResults={state.sessionResults}
        answeredMap={answeredMap}
        feedbackMode={filter.feedbackMode}
        loading={state.loading}
        result={state.result}
        currentRecord={currentRecord}
        review={review}
        wrongCause={state.wrongCause}
        onWrongCauseChange={(nextCause, isWrongSubmitted) => {
          cancelRapidAdvance()
          dispatch({ type: 'SET_WRONG_CAUSE', wrongCause: nextCause })
          if (current && isWrongSubmitted) {
            void invoke({
              method: 'wrongQuestion.setCause',
              params: { questionId: current.id, wrongCause: nextCause }
            })
              .then(() => showToast('错因标注已更新'))
              .catch((cause) =>
                dispatch({
                  type: 'SET_ERROR',
                  error: cause instanceof Error ? cause.message : '错因更新失败'
                })
              )
          }
        }}
        note={state.note}
        onNoteChange={(nextNote) => {
          cancelRapidAdvance()
          dispatch({ type: 'SET_NOTE', note: nextNote })
        }}
        onSaveNote={() => {
          cancelRapidAdvance()
          void saveNote()
        }}
        similar={state.similar}
        onAppendSimilar={(items) => void appendSimilarQuestions(items)}
        aiCanAsk={ai.hasApiKey || ai.provider === 'ollama' || ai.provider === 'lmstudio'}
        aiExplainStyle={state.aiExplainStyle}
        onAiExplainStyleChange={(style) => {
          cancelRapidAdvance()
          dispatch({ type: 'SET_AI_EXPLAIN_STYLE', style })
        }}
        aiExplanation={state.aiExplanation}
        aiBusy={state.aiBusy}
        onAskAi={(style) => {
          cancelRapidAdvance()
          void askAiAboutCurrent(style)
        }}
        onCancelAi={() => aiStreamCancelRef.current?.()}
        onNavigateToAi={(questionId, style) =>
          navigate(
            `${APP_ROUTES.ai}?questionId=${encodeURIComponent(questionId)}${style === 'socratic' ? '&mode=socratic' : ''}`
          )
        }
        onJumpTo={(questionIndex) => void jumpTo(questionIndex)}
        hideNavigator={mobile}
      />
      {mobile && (
        <TrainerMobileOverlays
          questions={state.questions}
          index={state.index}
          session={state.session}
          sessionResults={state.sessionResults}
          answeredMap={answeredMap}
          feedbackMode={filter.feedbackMode}
          loading={state.loading}
          locked={locked}
          review={review}
          result={state.result}
          reviewFeedback={state.reviewFeedback}
          sheetOpen={sheetOpen}
          onSheetOpenChange={setSheetOpen}
          onRateReview={(feedback) => void rateReview(feedback)}
          onJumpTo={(questionIndex) => void jumpTo(questionIndex)}
          onSubmit={() => void submit()}
          onNext={() => void next()}
        />
      )}
      <ScratchpadDrawer
        open={showScratchpad}
        allowCalculator
        contextKey={sharedMaterialKey}
        onClose={() => setShowScratchpad(false)}
      />
      <QuestionFeedbackDialog
        questionId={current?.id}
        open={feedbackOpen}
        onClose={() => setFeedbackOpen(false)}
        onSubmitted={() => showToast('已收到反馈，感谢帮助完善题库')}
      />
      <QuestionEditDialog
        question={current}
        open={editOpen}
        onClose={() => setEditOpen(false)}
        onSaved={(updated) => {
          dispatch({ type: 'APPLY_QUESTION_EDIT', updated })
          void refreshVault()
          showToast('勘误已保存并重新索引')
        }}
      />
    </div>
  )
}
