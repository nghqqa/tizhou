import { useEffect, useMemo, useReducer, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { Button } from '@fluentui/react-components'
import type { ExamSession, Question } from '@shared/contracts'
import { APP_ROUTES, examResultRoute } from '@shared/routes'
import {
  XINGCE_MODULE_ORDER,
  formatAnswerPositionLabel,
  isPaperDefaultSequence,
  isSameModuleOrder,
  normalizeXingceModule,
  resolveAnswerPosition,
  resolveExamResumeIndex,
  resolveModuleOrderJumpIndex,
  suggestedModuleSeconds
} from '@shared/study-constants'
import { formatDate, invoke } from '../../api'
import {
  QuestionNavigatorGrid,
  buildOrderedModuleIndices
} from '../../components/QuestionNavigatorGrid'
import { useReadingTypography } from '../../components/ReadingTypographyControl'
import { ScratchpadDrawer } from '../../components/ScratchpadDrawer'
import {
  ConfirmDialog,
  EmptyState,
  ErrorState,
  LoadingState,
  PageHeader,
  Section
} from '../../components/ui'
import {
  BOOLEAN_FLAG_CODEC,
  readLocalStorageJson,
  removeLocalStorage,
  useLocalStorageState,
  writeLocalStorageJson
} from '../../hooks/useLocalStorageState'
import { useMobileShell } from '../../hooks/useShellMode'
import { triggerHaptic } from '../../platform/capacitor-bridge'
import { EssaySaveController, ExamAnswerSaveController } from '../../services/exam-essay-save'
import { hasOpenModal } from '../../services/shortcuts'
import { STORAGE_KEYS } from '../../services/storage-keys'
import { useAppStore } from '../../store'
import { ShenlunSnippetDrawer } from '../shenlun/ShenlunSnippetDrawer'
import { ExamDesktopStickyBar, ExamMobileOverlays, ExamMobileTopBar } from './ExamChrome'
import { ExamQuestionWorkspace } from './ExamQuestionWorkspace'
import { ExamLastFiveMinutesAlert } from './ExamTimers'
import {
  MODULE_ORDER_CODEC,
  appendShenlunExcerpts,
  buildExamMaterialKey,
  computeNextExamAnswer,
  createInitialExamRunUiState,
  examRunUiReducer,
  findExamSiblingIndices,
  resolveQuestionEssayText,
  toggleIdInList
} from './exam-run-state'
import { EXAM_UNCERTAIN_PREFIX, pruneStaleExamUncertainKeys } from './shared'

export function ExamRunPage(): React.JSX.Element {
  const navigate = useNavigate()
  const refresh = useAppStore((state) => state.refreshDashboard)
  const showToast = useAppStore((state) => state.showToast)
  const zenMode = useAppStore((state) => state.zenMode)
  const toggleZenMode = useAppStore((state) => state.toggleZenMode)
  const mobile = useMobileShell()
  const [exam, setExam] = useState<ExamSession>()
  const [loading, setLoading] = useState(true)
  const [questions, setQuestions] = useState<Question[]>([])
  const [ui, dispatch] = useReducer(examRunUiReducer, undefined, createInitialExamRunUiState)
  const [materialSplit, setMaterialSplit] = useLocalStorageState<boolean>(
    STORAGE_KEYS.examMaterialSplit,
    true,
    BOOLEAN_FLAG_CODEC
  )
  const [moduleOrder, setModuleOrder] = useLocalStorageState<string[]>(
    STORAGE_KEYS.examModuleOrder,
    [...XINGCE_MODULE_ORDER],
    MODULE_ORDER_CODEC
  )
  const moduleOrderRef = useRef(moduleOrder)
  moduleOrderRef.current = moduleOrder
  const [cardAlertEnabled, setCardAlertEnabled] = useLocalStorageState<boolean>(
    STORAGE_KEYS.examCardAlert,
    true,
    BOOLEAN_FLAG_CODEC
  )
  const reading = useReadingTypography()
  const essayTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const mountedRef = useRef(true)
  const finishingRef = useRef(false)
  // 每题累计耗时（秒）与当前题目进入时间戳：切题、保存答案及交卷前实时累计，支撑复盘页模块耗时分析
  const questionDurationsRef = useRef<Record<string, number>>({})
  const timingAnchorRef = useRef<{ questionId: string; enteredAt: number } | null>(null)
  const examRef = useRef<ExamSession | undefined>(undefined)
  examRef.current = exam

  function flushActiveQuestionDuration(questionId?: string): number {
    const anchor = timingAnchorRef.current
    const nowMs = Date.now()
    if (anchor) {
      const delta = Math.max(0, Math.round((nowMs - anchor.enteredAt) / 1000))
      if (delta > 0) {
        questionDurationsRef.current[anchor.questionId] =
          (questionDurationsRef.current[anchor.questionId] ?? 0) + delta
      }
      timingAnchorRef.current = { questionId: anchor.questionId, enteredAt: nowMs }
    }
    return questionId ? (questionDurationsRef.current[questionId] ?? 0) : 0
  }

  // 客观题答案保存控制器：串行化 + 同题去重 + 失败保留 + 交卷前 drain
  const answerSaveRef = useRef<ExamAnswerSaveController | null>(null)
  if (!answerSaveRef.current) {
    answerSaveRef.current = new ExamAnswerSaveController(async (request) => {
      await invoke({
        method: 'exam.save',
        params: {
          examId: request.examId,
          answer: {
            questionId: request.questionId,
            answer: request.answer,
            durationSeconds: questionDurationsRef.current[request.questionId] ?? 0
          }
        }
      })
    })
  }
  // 主观题保存控制器：串行化队列 + 失败保留 + 重试 + drain 检查
  const saveControllerRef = useRef<EssaySaveController | null>(null)
  if (!saveControllerRef.current && exam) {
    saveControllerRef.current = new EssaySaveController(
      async (save) => {
        const saved = await invoke<ExamSession>({
          method: 'exam.save',
          params: {
            examId: save.examId,
            answer: {
              questionId: save.questionId,
              answer: save.answer,
              durationSeconds: questionDurationsRef.current[save.questionId] ?? 0
            }
          }
        })
        if (mountedRef.current) {
          setExam((prev) => {
            if (!prev || prev.id !== saved.id) return saved
            const savedAnswer = saved.answers[save.questionId]
            return {
              ...prev,
              updatedAt: saved.updatedAt,
              answers: {
                ...prev.answers,
                [save.questionId]: savedAnswer ?? {
                  questionId: save.questionId,
                  answer: save.answer,
                  durationSeconds: questionDurationsRef.current[save.questionId] ?? 0
                }
              }
            }
          })
        }
      },
      (status) => {
        if (mountedRef.current) dispatch({ type: 'SET_SAVE_STATUS', saveStatus: status })
      }
    )
  }

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (essayTimerRef.current) clearTimeout(essayTimerRef.current)
      // 组件卸载时把挂起答案保存完成后再停止，并清空 ref 以便 StrictMode/重挂重建活跃控制器
      const answerCtrl = answerSaveRef.current
      const essayCtrl = saveControllerRef.current
      answerSaveRef.current = null
      saveControllerRef.current = null
      void answerCtrl?.destroy()
      void essayCtrl?.destroy()
    }
  }, [])

  useEffect(() => {
    void invoke<ExamSession | undefined>({ method: 'exam.active' })
      .then((active) => {
        pruneStaleExamUncertainKeys(active?.id)
        if (!active) return
        // 从持久化答案恢复已累计耗时，断点续答不丢耗时
        const restoredDurations: Record<string, number> = {}
        for (const [qId, ans] of Object.entries(active.answers)) {
          restoredDurations[qId] = Math.max(0, Math.round(ans.durationSeconds ?? 0))
        }
        questionDurationsRef.current = restoredDurations
        setExam(active)
        const savedUncertain = readLocalStorageJson<unknown>(
          `${EXAM_UNCERTAIN_PREFIX}${active.id}`,
          null
        )
        const uncertainIds = Array.isArray(savedUncertain) ? savedUncertain.map(String) : []
        const loadedQuestions = active.questionIds
          .map((id) => active.questionSnapshots[id])
          .filter((item): item is Question => Boolean(item))
        setQuestions(loadedQuestions)
        let resumeIndex = 0
        if (active.subject === 'xingce') {
          const orderedGroups = buildOrderedModuleIndices(loadedQuestions, moduleOrderRef.current)
          if (orderedGroups.length > 1) {
            // 断点续答：按个人作答顺序定位到首个未答题，全部已答则落回首模块第 1 题
            resumeIndex = resolveExamResumeIndex(
              orderedGroups.flatMap((group) => group.indices),
              (questionIdx) => {
                const question = loadedQuestions[questionIdx]
                return Boolean(
                  question &&
                  (active.answers[question.id]?.answer ?? []).some((value) => value.trim())
                )
              }
            )
          }
        }
        dispatch({
          type: 'RESTORE_EXAM',
          index: resumeIndex,
          uncertainIds,
          essayText: resolveQuestionEssayText(active, loadedQuestions[resumeIndex])
        })
      })
      .catch((cause) =>
        dispatch({
          type: 'SET_ERROR',
          error: cause instanceof Error ? cause.message : '模考读取失败'
        })
      )
      .finally(() => {
        if (mountedRef.current) setLoading(false)
      })
  }, [])

  // 离开保护：存在未落盘草稿或保存队列未完成/失败时提示确认
  useEffect(() => {
    const onBeforeUnload = (event: BeforeUnloadEvent): void => {
      const hasPendingEssay = Boolean(essayTimerRef.current)
      const hasEssayIssue = Boolean(saveControllerRef.current?.hasFailedSave)
      const hasAnswerIssue = (answerSaveRef.current?.failedQuestionIds().length ?? 0) > 0
      const hasActiveSave = saveControllerRef.current?.status === 'saving'
      if (hasPendingEssay || hasEssayIssue || hasAnswerIssue || hasActiveSave) {
        event.preventDefault()
        event.returnValue = ''
      }
    }
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => window.removeEventListener('beforeunload', onBeforeUnload)
  }, [])

  const answered = exam
    ? Object.values(exam.answers).filter((item) => item.answer.some((value) => value.trim())).length
    : 0
  const current = questions[ui.index]
  const currentId = current?.id
  const questionsRef = useRef(questions)
  questionsRef.current = questions

  // 切题时结算上一题停留耗时并切换计时锚点；无论是否作答均落盘耗时，确保沉没成本分析覆盖高耗时未答题
  useEffect(() => {
    const nextId = currentId
    const prevAnchor = timingAnchorRef.current
    const nowMs = Date.now()
    if (prevAnchor && prevAnchor.questionId !== nextId) {
      const delta = Math.max(0, Math.round((nowMs - prevAnchor.enteredAt) / 1000))
      if (delta > 0) {
        questionDurationsRef.current[prevAnchor.questionId] =
          (questionDurationsRef.current[prevAnchor.questionId] ?? 0) + delta
        const activeExam = examRef.current
        if (activeExam) {
          const prevQuestion = questionsRef.current.find((q) => q.id === prevAnchor.questionId)
          const prevAnswer = activeExam.answers[prevAnchor.questionId]?.answer ?? []
          if (prevQuestion?.type === 'essay') {
            saveControllerRef.current?.enqueueIfIdle(
              activeExam.id,
              prevAnchor.questionId,
              prevAnswer
            )
          } else {
            answerSaveRef.current?.save({
              examId: activeExam.id,
              questionId: prevAnchor.questionId,
              answer: prevAnswer
            })
          }
        }
      }
    }
    timingAnchorRef.current = nextId ? { questionId: nextId, enteredAt: nowMs } : null
  }, [currentId])

  // 切题时先结算停留耗时，再 flush 上一题未保存主观题内容（controller 已捕获旧题 ID）
  useEffect(() => {
    return () => {
      flushActiveQuestionDuration()
      if (essayTimerRef.current) {
        clearTimeout(essayTimerRef.current)
        essayTimerRef.current = undefined
      }
      void saveControllerRef.current?.flushPending()
    }
  }, [ui.index])

  const currentAnswer =
    current && exam?.answers[current.id]?.answer ? exam.answers[current.id]!.answer : []
  const currentUncertain = current ? ui.uncertainIds.includes(current.id) : false
  const currentEliminated = current ? (ui.eliminatedByQuestion[current.id] ?? []) : []
  const title = useMemo(() => exam?.title ?? '模拟考试', [exam?.title])

  const moduleGroups = useMemo(
    () => (exam?.subject === 'xingce' ? buildOrderedModuleIndices(questions, moduleOrder) : []),
    [exam?.subject, questions, moduleOrder]
  )
  const hasMultipleModules = moduleGroups.length > 1
  const orderedIndices = useMemo(
    () =>
      hasMultipleModules
        ? moduleGroups.flatMap((group) => group.indices)
        : questions.map((_, idx) => idx),
    [hasMultipleModules, moduleGroups, questions]
  )
  const currentOrderPos = orderedIndices.indexOf(ui.index)
  const prevQuestionIdx = currentOrderPos > 0 ? orderedIndices[currentOrderPos - 1]! : -1
  const nextQuestionIdx =
    currentOrderPos >= 0 && currentOrderPos + 1 < orderedIndices.length
      ? orderedIndices[currentOrderPos + 1]!
      : -1
  const showAnswerPosition = hasMultipleModules && !isPaperDefaultSequence(orderedIndices)
  const answerPositionLabel = showAnswerPosition
    ? formatAnswerPositionLabel(resolveAnswerPosition(orderedIndices, ui.index))
    : ''

  function selectQuestion(targetIdx: number): void {
    if (targetIdx < 0 || targetIdx >= questions.length || targetIdx === ui.index) return
    const nextQuestion = questions[targetIdx]
    dispatch({
      type: 'SELECT_QUESTION',
      nextIndex: targetIdx,
      prevQuestion: current,
      nextQuestion,
      nextEssayText: resolveQuestionEssayText(examRef.current, nextQuestion)
    })
  }

  function handleModuleOrderChange(nextOrder: string[]): void {
    const jumpTarget = resolveModuleOrderJumpIndex(
      buildOrderedModuleIndices(questions, nextOrder).flatMap((group) => group.indices),
      { answeredCount: answered, orderChanged: !isSameModuleOrder(moduleOrder, nextOrder) }
    )
    setModuleOrder(nextOrder)
    if (jumpTarget !== null) selectQuestion(jumpTarget)
  }

  function toggleUncertain(): void {
    if (!exam || !current) return
    const nextIds = toggleIdInList(ui.uncertainIds, current.id)
    writeLocalStorageJson(`${EXAM_UNCERTAIN_PREFIX}${exam.id}`, nextIds)
    dispatch({ type: 'SET_UNCERTAIN_IDS', uncertainIds: nextIds })
  }

  function toggleEliminate(key: string, event: React.MouseEvent): void {
    event.preventDefault()
    if (!current) return
    dispatch({
      type: 'TOGGLE_ELIMINATE',
      questionId: current.id,
      key,
      currentAnswer
    })
  }

  const onKeyDownRef = useRef<(event: KeyboardEvent) => void>(() => {})
  onKeyDownRef.current = (event: KeyboardEvent): void => {
    const targetEl = event.target as HTMLElement | null
    if (
      !current ||
      ui.confirmOpen ||
      hasOpenModal() ||
      targetEl?.isContentEditable ||
      Boolean(targetEl?.closest('.scratchpad-drawer')) ||
      event.target instanceof HTMLInputElement ||
      event.target instanceof HTMLTextAreaElement ||
      event.target instanceof HTMLSelectElement ||
      (event.target instanceof HTMLButtonElement && (event.key === 'Enter' || event.key === ' '))
    )
      return
    if (event.altKey && !event.ctrlKey && !event.metaKey && event.key.toLowerCase() === 'd') {
      event.preventDefault()
      dispatch({ type: 'TOGGLE_SCRATCHPAD' })
      return
    }
    if (event.ctrlKey || event.metaKey || event.altKey) return
    const keyLower = event.key.toLowerCase()
    if (keyLower === 's') {
      event.preventDefault()
      dispatch({ type: 'TOGGLE_SCRATCHPAD' })
      return
    }
    if (event.key === 'ArrowLeft' && prevQuestionIdx >= 0) {
      event.preventDefault()
      selectQuestion(prevQuestionIdx)
      return
    }
    if (event.key === 'ArrowRight' && nextQuestionIdx >= 0) {
      event.preventDefault()
      selectQuestion(nextQuestionIdx)
      return
    }
    if (keyLower === 'u') {
      event.preventDefault()
      toggleUncertain()
      return
    }
    if (current.type !== 'essay') {
      const optionIndex = /^[1-8]$/.test(event.key)
        ? Number(event.key) - 1
        : /^[a-h]$/i.test(event.key)
          ? event.key.toUpperCase().charCodeAt(0) - 65
          : -1
      const option = current.options[optionIndex]
      if (option) void choose(option.key)
    }
  }

  useEffect(() => {
    const listener = (event: KeyboardEvent): void => onKeyDownRef.current(event)
    window.addEventListener('keydown', listener)
    return () => window.removeEventListener('keydown', listener)
  }, [])

  async function choose(key: string): Promise<void> {
    if (!exam || !current) return
    dispatch({ type: 'CLEAR_ELIMINATED_KEY', questionId: current.id, key })
    const answer = computeNextExamAnswer(current.type, currentAnswer, key)
    const durationSeconds = flushActiveQuestionDuration(current.id)
    // 乐观更新：用户意图立即生效（保存失败不再回滚——回滚会用旧快照覆盖更新的作答）
    setExam({
      ...exam,
      answers: {
        ...exam.answers,
        [current.id]: { questionId: current.id, answer, durationSeconds }
      }
    })
    answerSaveRef.current?.save({
      examId: exam.id,
      questionId: current.id,
      answer
    })
  }

  async function finish(): Promise<void> {
    if (!exam || finishingRef.current) return
    finishingRef.current = true
    dispatch({ type: 'SET_FINISHING', finishing: true })
    try {
      // 交卷前结算当前题耗时并同步写入（含未答题耗时）
      if (current) {
        const finalDuration = flushActiveQuestionDuration(current.id)
        const existingAns = exam.answers[current.id]
        if (finalDuration > 0 && finalDuration !== (existingAns?.durationSeconds ?? 0)) {
          if (current.type === 'essay') {
            saveControllerRef.current?.enqueueIfIdle(exam.id, current.id, existingAns?.answer ?? [])
          } else {
            answerSaveRef.current?.save({
              examId: exam.id,
              questionId: current.id,
              answer: existingAns?.answer ?? []
            })
          }
        }
      }
      if (essayTimerRef.current) {
        clearTimeout(essayTimerRef.current)
        essayTimerRef.current = undefined
      }
      const answerController = answerSaveRef.current
      if (answerController) {
        const failedIds = await answerController.drain()
        if (failedIds.length > 0) {
          answerController.retryAll()
          dispatch({
            type: 'BLOCK_FINISH_ON_SAVE_FAILURE',
            error: `有 ${failedIds.length} 题答案尚未保存成功，已自动重试；请稍后再次交卷。`
          })
          return
        }
      }
      const controller = saveControllerRef.current
      if (controller) {
        await controller.flushPending()
        const result = await controller.drain()
        if (result.hasFailure) {
          dispatch({
            type: 'BLOCK_FINISH_ON_SAVE_FAILURE',
            error: '答案保存失败，暂不能交卷。请点击「重试保存」后再次交卷。'
          })
          return
        }
      }
      dispatch({ type: 'SET_SAVE_BLOCKED', blocked: false })
      dispatch({ type: 'SET_CONFIRM_OPEN', open: false })
      dispatch({ type: 'SET_ERROR', error: '' })
      void triggerHaptic('submit', useAppStore.getState().data?.settings.hapticsEnabled ?? true)
      await invoke({
        method: 'exam.finish',
        params: { examId: exam.id, uncertainIds: ui.uncertainIds }
      })
      removeLocalStorage(`${EXAM_UNCERTAIN_PREFIX}${exam.id}`)
      await refresh()
      navigate(examResultRoute(exam.id))
    } catch (cause) {
      dispatch({
        type: 'SET_ERROR',
        error: cause instanceof Error ? cause.message : '交卷失败'
      })
    } finally {
      finishingRef.current = false
      dispatch({ type: 'SET_FINISHING', finishing: false })
    }
  }

  /** 重试失败的保存（同时覆盖客观题与主观题两个保存队列） */
  async function retrySave(): Promise<void> {
    dispatch({ type: 'SET_ERROR', error: '' })
    let answerFailed = 0
    const answerController = answerSaveRef.current
    if (answerController && answerController.failedQuestionIds().length > 0) {
      answerController.retryAll()
      const remaining = await answerController.drain()
      answerFailed = remaining.length
    }
    let essayFailed = 0
    const controller = saveControllerRef.current
    if (controller && controller.hasFailedSave) {
      const result = await controller.retryAll()
      essayFailed = result.failedQuestionIds.length
    }
    const totalFailed = answerFailed + essayFailed
    if (totalFailed === 0) {
      dispatch({ type: 'SET_SAVE_BLOCKED', blocked: false })
      if (controller) dispatch({ type: 'SET_SAVE_STATUS', saveStatus: 'saved' })
    } else {
      dispatch({
        type: 'SET_ERROR',
        error: `仍有 ${totalFailed} 题保存失败，请再次重试。`
      })
    }
  }

  /** 主观题 debounce：输入时捕获当前 questionId，600ms 后保存 */
  function scheduleEssaySave(text: string): void {
    dispatch({ type: 'SET_ESSAY_TEXT', essayText: text })
    if (essayTimerRef.current) clearTimeout(essayTimerRef.current)
    const controller = saveControllerRef.current
    if (controller && exam && current) {
      controller.markDirty(exam.id, current.id, text)
    }
    essayTimerRef.current = setTimeout(() => {
      void saveControllerRef.current?.flushPending()
    }, 600)
  }

  const firstUnansweredIdx = useMemo(() => {
    if (!exam) return -1
    return (
      orderedIndices.find((idx) => {
        const q = questions[idx]
        if (!q) return false
        return !(exam.answers[q.id]?.answer ?? []).some((v) => v.trim().length > 0)
      }) ?? -1
    )
  }, [exam, orderedIndices, questions])

  const firstUncertainIdx = useMemo(() => {
    if (!ui.uncertainIds.length) return -1
    return (
      orderedIndices.find((idx) => {
        const q = questions[idx]
        return Boolean(q && ui.uncertainIds.includes(q.id))
      }) ?? -1
    )
  }, [orderedIndices, questions, ui.uncertainIds])

  if (loading)
    return (
      <div className="page">
        <PageHeader title="模拟考试" />
        <LoadingState label="正在读取试卷" />
      </div>
    )
  if (ui.error && !exam)
    return (
      <div className="page">
        <PageHeader title="模拟考试" />
        <ErrorState message={ui.error} onRetry={() => window.location.reload()} />
      </div>
    )
  if (!exam)
    return (
      <div className="page">
        <PageHeader title="模拟考试" />
        <EmptyState
          title="没有进行中的模考"
          description="返回模考首页创建一场考试。"
          actionLabel="返回模考首页"
          onAction={() => navigate(APP_ROUTES.exam)}
        />
      </div>
    )
  if (!current)
    return (
      <div className="page">
        <LoadingState label="正在读取试卷" />
      </div>
    )

  const siblingIndices = findExamSiblingIndices(questions, current)
  const examMaterialKey = buildExamMaterialKey(exam.id, questions, current, siblingIndices)
  const activeModuleName = normalizeXingceModule(current.category)
  const activeModuleGroup = moduleGroups.find((g) => g.moduleName === activeModuleName)
  const activeModuleSavedSeconds = (activeModuleGroup?.indices ?? [ui.index]).reduce(
    (sum, qIdx) => sum + (questionDurationsRef.current[questions[qIdx]!.id] ?? 0),
    0
  )
  const activeQuestionLiveDelta =
    timingAnchorRef.current?.questionId === current.id
      ? Math.max(0, Math.round((Date.now() - timingAnchorRef.current.enteredAt) / 1000))
      : 0
  const activeModuleSuggestedSeconds = suggestedModuleSeconds(
    activeModuleName,
    activeModuleGroup?.indices.length ?? 1
  )

  const handleShenlunExtract = (excerpts: string[]): void => {
    if (current.type !== 'essay') return
    const { nextText, changed } = appendShenlunExcerpts(ui.essayText, excerpts)
    if (changed) scheduleEssaySave(nextText)
  }

  async function abandonExamSession(): Promise<void> {
    if (!exam || ui.abandoning || finishingRef.current) return
    clearTimeout(essayTimerRef.current)
    essayTimerRef.current = undefined
    dispatch({ type: 'SET_ABANDONING', abandoning: true })
    dispatch({ type: 'SET_ERROR', error: '' })
    try {
      await invoke<ExamSession>({ method: 'exam.abandon', params: { examId: exam.id } })
      pruneStaleExamUncertainKeys(undefined)
      void refresh()
      dispatch({ type: 'SET_ABANDON_OPEN', open: false })
      showToast('已放弃本次模考')
      navigate(APP_ROUTES.exam, { replace: true })
    } catch (cause) {
      dispatch({
        type: 'SET_ERROR',
        error: cause instanceof Error ? cause.message : '放弃模考失败'
      })
    } finally {
      dispatch({ type: 'SET_ABANDONING', abandoning: false })
    }
  }

  return (
    <div className="page">
      <div className="exam-zen-hide">
        <PageHeader
          eyebrow="训练 · 模考进行中"
          title={title}
          description={
            mobile ? undefined : `开始于 ${formatDate(exam.startedAt)}，答案会自动保存。`
          }
          actions={
            !mobile && (
              <Button
                size="small"
                appearance="subtle"
                disabled={ui.finishing || ui.abandoning}
                onClick={() => dispatch({ type: 'SET_ABANDON_OPEN', open: true })}
              >
                放弃本次模考
              </Button>
            )
          }
        />
      </div>
      {mobile ? (
        <ExamMobileTopBar
          title={title}
          exam={exam}
          current={current}
          index={ui.index}
          total={questions.length}
          answered={answered}
          showAnswerPosition={showAnswerPosition}
          answerPositionLabel={answerPositionLabel}
          showScratchpad={ui.showScratchpad}
          zenMode={zenMode}
          cardAlertEnabled={cardAlertEnabled}
          snippetOpen={ui.snippetOpen}
          shenlunUseSheet={ui.shenlunUseSheet}
          brushOn={ui.brushOn}
          highlightColor={ui.highlightColor}
          activeModuleName={activeModuleName}
          activeModuleSavedSeconds={activeModuleSavedSeconds}
          activeModuleSuggestedSeconds={activeModuleSuggestedSeconds}
          timingAnchorRef={timingAnchorRef}
          reading={reading}
          onBack={() => navigate(APP_ROUTES.exam)}
          onExpire={() => {
            if (!finishingRef.current) void finish()
          }}
          onToggleScratchpad={() => dispatch({ type: 'TOGGLE_SCRATCHPAD' })}
          onOpenConfirm={() => dispatch({ type: 'SET_CONFIRM_OPEN', open: true })}
          onOpenAbandon={() => dispatch({ type: 'SET_ABANDON_OPEN', open: true })}
          onToggleZenMode={toggleZenMode}
          onCardAlertChange={setCardAlertEnabled}
          onSnippetOpenChange={(open) => dispatch({ type: 'SET_SNIPPET_OPEN', open })}
          onShenlunUseSheetChange={(useSheet) =>
            dispatch({ type: 'SET_SHENLUN_USE_SHEET', useSheet })
          }
          onBrushOnChange={(brushOn) => dispatch({ type: 'SET_BRUSH_ON', brushOn })}
          onHighlightColorChange={(color) => dispatch({ type: 'SET_HIGHLIGHT_COLOR', color })}
        />
      ) : (
        <ExamDesktopStickyBar
          exam={exam}
          current={current}
          index={ui.index}
          total={questions.length}
          answered={answered}
          showAnswerPosition={showAnswerPosition}
          answerPositionLabel={answerPositionLabel}
          activeModuleName={activeModuleName}
          activeModuleSavedSeconds={activeModuleSavedSeconds}
          activeModuleSuggestedSeconds={activeModuleSuggestedSeconds}
          timingAnchorRef={timingAnchorRef}
          snippetOpen={ui.snippetOpen}
          zenMode={zenMode}
          cardAlertEnabled={cardAlertEnabled}
          showScratchpad={ui.showScratchpad}
          onExpire={() => {
            if (!finishingRef.current) void finish()
          }}
          onToggleSnippet={() => dispatch({ type: 'TOGGLE_SNIPPET' })}
          onToggleZenMode={toggleZenMode}
          onToggleCardAlert={() => setCardAlertEnabled((value) => !value)}
          onToggleScratchpad={() => dispatch({ type: 'TOGGLE_SCRATCHPAD' })}
          onOpenConfirm={() => dispatch({ type: 'SET_CONFIRM_OPEN', open: true })}
        />
      )}
      {exam.subject === 'xingce' &&
        exam.durationMinutes >= 15 &&
        cardAlertEnabled &&
        !ui.cardAlertDismissed && (
          <ExamLastFiveMinutesAlert
            exam={exam}
            unansweredCount={exam.questionIds.length - answered}
            uncertainCount={ui.uncertainIds.length}
            firstUnansweredIdx={firstUnansweredIdx}
            firstUncertainIdx={firstUncertainIdx}
            onJump={selectQuestion}
            onDismiss={() => dispatch({ type: 'DISMISS_CARD_ALERT' })}
          />
        )}
      {ui.error && <ErrorState message={ui.error} />}
      {ui.saveBlocked && current.type !== 'essay' && (
        <div className="button-row" style={{ marginBottom: 12 }}>
          <Button size="small" appearance="secondary" onClick={() => void retrySave()}>
            重试保存失败答案
          </Button>
        </div>
      )}
      <div className="question-shell">
        <ExamQuestionWorkspace
          exam={exam}
          questions={questions}
          current={current}
          index={ui.index}
          answered={answered}
          mobile={mobile}
          showAnswerPosition={showAnswerPosition}
          answerPositionLabel={answerPositionLabel}
          currentAnswer={currentAnswer}
          currentUncertain={currentUncertain}
          currentEliminated={currentEliminated}
          siblingIndices={siblingIndices}
          examMaterialKey={examMaterialKey}
          materialSplit={materialSplit}
          materialOpen={ui.materialOpen}
          shenlunUseSheet={ui.shenlunUseSheet}
          shenlunMaterialTab={ui.shenlunMaterialTab}
          essayText={ui.essayText}
          saveStatus={ui.saveStatus}
          saveBlocked={ui.saveBlocked}
          brushOn={ui.brushOn}
          highlightColor={ui.highlightColor}
          prevQuestionIdx={prevQuestionIdx}
          nextQuestionIdx={nextQuestionIdx}
          reading={reading}
          onToggleUncertain={toggleUncertain}
          onToggleMaterialSplit={() => setMaterialSplit((value) => !value)}
          onToggleShenlunUseSheet={() => dispatch({ type: 'TOGGLE_SHENLUN_USE_SHEET' })}
          onMaterialOpenChange={(open) => dispatch({ type: 'SET_MATERIAL_OPEN', open })}
          onShenlunMaterialTabChange={(tab) => dispatch({ type: 'SET_SHENLUN_MATERIAL_TAB', tab })}
          onSelectIndex={selectQuestion}
          onShenlunExtract={handleShenlunExtract}
          onEssayChange={scheduleEssaySave}
          onRetrySave={() => void retrySave()}
          onChooseOption={(key) => void choose(key)}
          onToggleEliminate={toggleEliminate}
        />
        {!mobile && (
          <Section
            className="exam-sheet-sticky"
            title="答题卡"
            description={`${answered}/${exam.questionIds.length} 已作答${ui.uncertainIds.length ? ` · ${ui.uncertainIds.length} 题待查` : ''}`}
          >
            <QuestionNavigatorGrid
              questions={questions}
              currentIndex={ui.index}
              mode={hasMultipleModules ? 'grouped' : 'flat'}
              moduleOrder={moduleOrder}
              onModuleOrderChange={handleModuleOrderChange}
              onResetModuleOrder={() => handleModuleOrderChange([...XINGCE_MODULE_ORDER])}
              getStatus={(q) => ({
                answered: (exam.answers[q.id]?.answer ?? []).some((v) => v.trim().length > 0),
                uncertain: ui.uncertainIds.includes(q.id),
                durationSeconds:
                  (questionDurationsRef.current[q.id] ?? 0) +
                  (timingAnchorRef.current?.questionId === q.id ? activeQuestionLiveDelta : 0)
              })}
              onSelect={selectQuestion}
            />
          </Section>
        )}
      </div>
      {mobile && (
        <ExamMobileOverlays
          exam={exam}
          questions={questions}
          index={ui.index}
          answered={answered}
          uncertainIds={ui.uncertainIds}
          prevQuestionIdx={prevQuestionIdx}
          nextQuestionIdx={nextQuestionIdx}
          hasMultipleModules={hasMultipleModules}
          moduleOrder={moduleOrder}
          sheetOpen={ui.sheetOpen}
          questionDurationsRef={questionDurationsRef}
          timingAnchorRef={timingAnchorRef}
          activeQuestionLiveDelta={activeQuestionLiveDelta}
          onSheetOpenChange={(open) => dispatch({ type: 'SET_SHEET_OPEN', open })}
          onSelectIndex={selectQuestion}
          onModuleOrderChange={handleModuleOrderChange}
          onOpenConfirm={() => dispatch({ type: 'SET_CONFIRM_OPEN', open: true })}
        />
      )}
      <ConfirmDialog
        open={ui.confirmOpen}
        title="确认交卷"
        description={
          <>
            还有 {exam.questionIds.length - answered} 道题未作答
            {ui.uncertainIds.length > 0 ? `，另有 ${ui.uncertainIds.length} 道题标记不确定` : ''}
            。交卷后不能继续修改，所有题目会一次性计入训练记录。
          </>
        }
        cancelLabel="继续检查"
        confirmLabel="确认交卷"
        busy={ui.finishing}
        onConfirm={finish}
        onCancel={() => dispatch({ type: 'SET_CONFIRM_OPEN', open: false })}
      />
      <ConfirmDialog
        open={ui.abandonOpen}
        title="确认放弃本次模考"
        description={
          <>
            确认放弃「{title}」？放弃后本次模考将标记为已放弃，
            <strong>不会计入错题本、作答记录或正确率统计</strong>，之后可随时开始新模考。
          </>
        }
        cancelLabel="继续作答"
        confirmLabel="确认放弃"
        busy={ui.abandoning}
        onConfirm={abandonExamSession}
        onCancel={() => dispatch({ type: 'SET_ABANDON_OPEN', open: false })}
      />
      <ScratchpadDrawer
        open={ui.showScratchpad}
        allowCalculator={exam.subject === 'xingce'}
        contextKey={examMaterialKey}
        onClose={() => dispatch({ type: 'SET_SHOW_SCRATCHPAD', open: false })}
      />
      {exam.subject === 'shenlun' && (
        <ShenlunSnippetDrawer
          open={ui.snippetOpen}
          onClose={() => dispatch({ type: 'SET_SNIPPET_OPEN', open: false })}
          onInsert={(text) => {
            if (current.type === 'essay') {
              scheduleEssaySave(`${ui.essayText}${ui.essayText.trim() ? '\n' : ''}${text}`)
            }
          }}
        />
      )}
    </div>
  )
}
