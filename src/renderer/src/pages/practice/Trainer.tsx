import { useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { Button, ProgressBar, Switch, Textarea } from '@fluentui/react-components'
import {
  ArrowLeftIcon,
  ArrowsInSimpleIcon,
  ArrowsOutSimpleIcon,
  BookmarkSimpleIcon,
  CalculatorIcon,
  CheckIcon,
  ClockIcon,
  ColumnsIcon,
  FlagIcon,
  LightningIcon,
  PaintBrushIcon,
  PencilSimpleIcon,
  SkipForwardIcon,
  SquaresFourIcon,
  WarningCircleIcon
} from '@phosphor-icons/react'
import type {
  AttemptResult,
  PracticeSelection,
  PracticeSession,
  Question,
  QuestionFacets,
  Subject
} from '@shared/contracts'
import { composeWrongQuestionPrompt, taskDataEnvelope } from '@shared/prompts'
import { isAnswerCorrect } from '@shared/study-constants'
import { invoke } from '../../api'
import { BottomSheet } from '../../components/BottomSheet'
import {
  HighlightableMaterial,
  HighlightColorPicker,
  type HighlightColor
} from '../../components/HighlightableMaterial'
import { MarkdownContent } from '../../components/MarkdownContent'
import { MobileMaterialSheet } from '../../components/MobileMaterialSheet'
import { QuestionEditDialog } from '../../components/QuestionEditDialog'
import { QuestionFeedbackDialog } from '../../components/QuestionFeedbackDialog'
import { QuestionNavigatorGrid } from '../../components/QuestionNavigatorGrid'
import { QuestionOptionList } from '../../components/QuestionOptionList'
import { QuestionTopBar } from '../../components/QuestionTopBar'
import {
  ReadingTypographyBar,
  useReadingTypography
} from '../../components/ReadingTypographyControl'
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
import { getCapabilities, getTransport } from '../../transport'
import {
  formatMaterialSource,
  isDataAnalysisCategory,
  readStoredRegion,
  reconcileCategory,
  resolvePracticeEntryCount,
  resolvePracticeEntryRegion,
  runFilterCascade,
  snapDataAnalysisCount,
  withCurrentCategoryOption,
  writeStoredRegion
} from '../../services/study-helpers'
import { useAppStore } from '../../store'
import type { Category, SessionResult, TrainerInitial } from './constants'
import { FormulaCheatCard } from './FormulaCheatCard'
import { PracticeFilterPanel } from './PracticeFilterPanel'
import { SessionSummaryView } from './SessionSummaryView'
import { TrainerSidebar } from './TrainerSidebar'

function normalizeMaterialText(material?: string): string {
  return (material ?? '').replace(/\r\n?/g, '\n').trim()
}

function isSameMaterialGroup(a: Question, b: Question): boolean {
  const matA = normalizeMaterialText(a.material)
  if (!matA || a.category !== b.category) return false
  if (normalizeMaterialText(b.material) !== matA) return false
  return !a.groupId || !b.groupId || a.groupId === b.groupId
}

export function Trainer({
  review = false,
  initial,
  onExit
}: {
  review?: boolean
  initial?: TrainerInitial
  onExit?: () => void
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
  const [subject, setSubject] = useState<'' | Subject>(initial?.subject ?? 'xingce')
  const [category, setCategory] = useState(initial?.category ?? '')
  const [year, setYear] = useState('')
  const [region, setRegion] = useState(() =>
    resolvePracticeEntryRegion({
      review,
      deepLink: Boolean(initial),
      defaultRegion,
      storedRegion: readStoredRegion('tizhou:practice-region')
    })
  )
  const [paper, setPaper] = useState('')
  const [difficulty, setDifficulty] = useState('')
  const [keyword, setKeyword] = useState('')
  const [debouncedKeyword, setDebouncedKeyword] = useState('')
  const [onlyWrong, setOnlyWrong] = useState(Boolean(initial?.onlyWrong))
  const [onlyFavorite, setOnlyFavorite] = useState(Boolean(initial?.onlyFavorite))
  const [onlyUnattempted, setOnlyUnattempted] = useState(Boolean(initial?.onlyUnattempted))
  const [favorite, setFavorite] = useState(false)
  const [mode, setMode] = useState<PracticeSelection['mode']>(
    initial?.mode ?? (review ? 'review' : 'adaptive')
  )
  const [feedbackMode, setFeedbackMode] = useState<'immediate' | 'summary'>(
    initial?.feedbackMode ?? 'immediate'
  )
  const [count, setCount] = useState(() => resolvePracticeEntryCount(initial))
  // 每次「退出训练回到配置面板」自增，驱动下方级联刷新重新拉取候选列表
  const [configPanelRefreshKey, setConfigPanelRefreshKey] = useState(0)
  const [session, setSession] = useState<PracticeSession>()
  const [pendingSession, setPendingSession] = useState<PracticeSession>()
  const [questions, setQuestions] = useState<Question[]>([])
  const [index, setIndex] = useState(0)
  const [selected, setSelected] = useState<string[]>([])
  const [essayAnswer, setEssayAnswer] = useState('')
  const [result, setResult] = useState<AttemptResult>()
  const [sessionResults, setSessionResults] = useState<SessionResult[]>([])
  const [summaryComplete, setSummaryComplete] = useState(false)
  const [similar, setSimilar] = useState<Question[]>([])
  const [aiExplanation, setAiExplanation] = useState('')
  const [aiBusy, setAiBusy] = useState(false)
  const [summaryOnlyWrong, setSummaryOnlyWrong] = useState(false)
  const reading = useReadingTypography()
  const [wrongCause, setWrongCause] = useState('')
  const [reviewFeedback, setReviewFeedback] = useState<'forgot' | 'hard' | 'normal' | 'easy'>(
    'normal'
  )
  const [note, setNote] = useState('')
  const [loading, setLoading] = useState(review)
  const [error, setError] = useState('')
  const [eliminatedByQuestion, setEliminatedByQuestion] = useState<Record<string, string[]>>({})
  const [timerResetKey, setTimerResetKey] = useState(0)
  const [showTimer, setShowTimer] = useLocalStorageState<boolean>(
    'tizhou:practice-show-timer',
    true,
    BOOLEAN_FLAG_CODEC
  )
  const [materialSplit, setMaterialSplit] = useLocalStorageState<boolean>(
    'tizhou:practice-material-split',
    true,
    BOOLEAN_FLAG_CODEC
  )
  const [rapidMode, setRapidMode] = useLocalStorageState<boolean>(
    'tizhou:practice-rapid-mode',
    false,
    BOOLEAN_OPT_IN_CODEC
  )
  const [enqueuedIds, setEnqueuedIds] = useState<string[]>([])
  const [rapidAdvancePending, setRapidAdvancePending] = useState(false)
  const [editOpen, setEditOpen] = useState(false)
  const [feedbackOpen, setFeedbackOpen] = useState(false)
  // 移动端专用：长材料阅读面板开合、题卡抽屉开合（桌面端不渲染对应结构）
  const [materialOpen, setMaterialOpen] = useState(false)
  const [sheetOpen, setSheetOpen] = useState(false)
  const [showFormulaCard, setShowFormulaCard] = useState(false)
  // 手机做题态：连画开关与荧光笔颜色收在「Aa」面板里，由这里统一保管后传给材料与题干两个划词实例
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
    const trimmed = keyword.trim()
    if (!trimmed) {
      setDebouncedKeyword('')
      return
    }
    const timer = window.setTimeout(() => setDebouncedKeyword(trimmed), 180)
    return () => window.clearTimeout(timer)
  }, [keyword])

  useEffect(() => {
    // 科目、地区及其余筛选变动时级联刷新：先取 facets 校正失效的地区 / 年份 / 试卷，再用有效值请求模块列表，
    // 避免切换地区时模块请求带着过期的年份 / 试卷返回空列表而误清当前模块
    let cancelled = false
    const subjectFilter = subject === 'xingce' || subject === 'shenlun' ? subject : undefined
    void runFilterCascade({
      region,
      year,
      paper,
      loadFacets: () =>
        invoke<QuestionFacets>({
          method: 'vault.facets',
          params: { subject: review ? undefined : subjectFilter, region: region || undefined }
        }),
      loadCategories: (valid) =>
        invoke<Category[]>({
          method: 'vault.categories',
          params: review
            ? {}
            : {
                subject: subjectFilter,
                year: valid.year ? Number(valid.year) : undefined,
                region: region || undefined,
                paper: valid.paper || undefined,
                difficulty: difficulty ? (Number(difficulty) as 1 | 2 | 3 | 4 | 5) : undefined,
                query: debouncedKeyword || undefined,
                onlyWrong: onlyWrong || undefined,
                onlyFavorite: onlyFavorite || undefined,
                onlyUnattempted: onlyUnattempted || undefined
              }
        })
    }).then((step) => {
      if (cancelled) return
      setFacets(step.facets ?? { years: [], regions: [], papers: [] })
      if (step.region !== region) {
        setRegion(step.region)
        if (!review && !initial) writeStoredRegion('tizhou:practice-region', step.region)
      }
      if (step.year !== year) setYear(step.year)
      if (step.paper !== paper) setPaper(step.paper)
      if (step.kind === 'categories-failed') {
        setCategories([])
        setCategoriesLoaded(true)
        return
      }
      if (step.kind === 'ready') {
        setCategories(step.categories)
        setCategoriesLoaded(true)
        setCategory((currentCat) =>
          reconcileCategory(
            currentCat,
            step.categories.map((item) => item.name)
          )
        )
      }
    })
    return () => {
      cancelled = true
    }
  }, [
    review,
    subject,
    region,
    year,
    paper,
    difficulty,
    debouncedKeyword,
    onlyWrong,
    onlyFavorite,
    onlyUnattempted,
    // 题库重索引 / 切换后候选列表会变，回到配置面板时也重新拉取
    vault?.lastIndexedAt,
    configPanelRefreshKey
  ])

  // 会话恢复只在挂载时查一次；若带 questionId 或 resumeActive 则按需直达训练
  useEffect(() => {
    if (!review && initial?.questionId) {
      void startSession({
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
            restoreSession(active)
            void reloadSessionResults(active)
          } else setPendingSession(active)
        } else if (review) {
          void startSession({ mode: 'review', count: 50, feedbackMode: 'immediate' })
        } else {
          setLoading(false)
        }
      })
      .catch(() => {
        if (review) void startSession({ mode: 'review', count: 50, feedbackMode: 'immediate' })
        else setLoading(false)
      })
  }, [review, initial?.questionId, initial?.resumeActive])

  const jumpSeqRef = useRef(0)
  const current = questions[index]
  currentQuestionIdRef.current = current?.id ?? ''
  activeSessionIdRef.current = session?.id ?? ''
  const currentRecord = current
    ? sessionResults.find((item) => item.questionId === current.id)
    : undefined
  const [showScratchpad, setShowScratchpad] = useState(false)
  const currentEliminated = current ? (eliminatedByQuestion[current.id] ?? []) : []

  // 单题计时已下沉至 PracticeElapsedTimer 独立子组件，避免每秒触发整个 Trainer 树重渲染

  // 与下方 sharedMaterialKey 同口径的材料组键：移动端换材料组时自动收起材料面板，
  // 同一材料的第 N 问之间切换键不变、保持展开
  let materialGroupKey = ''
  if (mobile && current?.material) {
    for (let qIdx = 0; qIdx < questions.length; qIdx += 1) {
      const candidate = questions[qIdx]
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
    setRapidAdvancePending(false)
  }

  function toggleTimerVisibility(): void {
    setShowTimer((value) => !value)
  }

  function toggleEliminate(key: string, event: React.MouseEvent): void {
    event.preventDefault()
    if (!current || result || currentRecord) return
    const alreadyEliminated = (eliminatedByQuestion[current.id] ?? []).includes(key)
    setEliminatedByQuestion((prev) => {
      const list = prev[current.id] ?? []
      const nextList = list.includes(key) ? list.filter((item) => item !== key) : [...list, key]
      return { ...prev, [current.id]: nextList }
    })
    // 右键划除当前已选中的选项时同步取消选中，确保划除态即时可见
    if (!alreadyEliminated && selected.includes(key)) {
      setSelected((prev) => prev.filter((item) => item !== key))
    }
  }

  useEffect(() => {
    if (!current) return
    let cancelled = false
    void invoke<string>({ method: 'note.get', params: { questionId: current.id } })
      .then((value) => {
        if (!cancelled) setNote(value)
      })
      .catch(() => {
        if (!cancelled) setNote('')
      })
    void invoke<boolean>({ method: 'favorite.get', params: { questionId: current.id } })
      .then((value) => {
        if (!cancelled) setFavorite(value)
      })
      .catch(() => {
        if (!cancelled) setFavorite(false)
      })
    return () => {
      cancelled = true
    }
  }, [current?.id])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      const targetEl = event.target as HTMLElement | null
      const isOptionButton = Boolean(targetEl?.closest('.option-button'))
      // 弹窗打开或输入控件聚焦时不拦截键盘
      // 焦点在非选项按钮上时只让出 Enter / Space（交给按钮自身的原生激活），
      // 其余按键（A-D、1-4、N、S、方向键等）照常生效，与 ExamRunPage 的守卫一致
      if (
        !current ||
        loading ||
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
      if (event.key === 'ArrowLeft' && index > 0) {
        event.preventDefault()
        void jumpTo(index - 1)
        return
      }
      if (event.key === 'ArrowRight' && index + 1 < questions.length) {
        event.preventDefault()
        void jumpTo(index + 1)
        return
      }
      const optionIndex = /^[1-8]$/.test(event.key)
        ? Number(event.key) - 1
        : /^[a-h]$/i.test(event.key)
          ? event.key.toUpperCase().charCodeAt(0) - 65
          : -1
      const option = current.options[optionIndex]
      if (option && !result && !currentRecord) choose(option.key)
      if (review && result?.correct && /^[1-4]$/.test(event.key)) {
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
        !result &&
        !currentRecord &&
        (selected.length || essayAnswer.trim())
      ) {
        event.preventDefault()
        void submit()
      }
      if (keyLower === 'n' && (result || currentRecord)) void next()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [
    current,
    loading,
    result,
    currentRecord,
    selected,
    essayAnswer,
    index,
    questions.length,
    sessionResults,
    session,
    rapidMode,
    review
  ])

  function restoreSession(active: PracticeSession): void {
    const restored = active.questionIds
      .map((id) => active.questionSnapshots[id])
      .filter((question): question is Question => Boolean(question))
    activeSessionIdRef.current = active.id
    setSession(active)
    setFeedbackMode(active.feedbackMode)
    setQuestions(restored)
    setIndex(Math.min(active.currentIndex, Math.max(0, restored.length - 1)))
    setPendingSession(undefined)
    setEliminatedByQuestion({})
    setLoading(false)
    startedAt.current = Date.now()
    setTimerResetKey((v) => v + 1)
  }

  /** 会话恢复：从 attempts 重建本组已答记录，既支撑「整组汇总解析」恢复，
   *  也让右侧「本组答题卡」在重启恢复后保留对错状态并支持回看 */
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
      setSessionResults((prev) => {
        const merged = new Map<string, SessionResult>()
        for (const item of rebuilt) merged.set(item.questionId, item)
        // 保留恢复期间用户已经提交的新记录，避免被旧查询结果覆盖
        for (const item of prev) merged.set(item.questionId, item)
        return [...merged.values()]
      })
      const currentId = active.questionIds[active.currentIndex]
      if (currentId && currentQuestionIdRef.current === currentId) {
        const currentHit = rebuilt.find((item) => item.questionId === currentId)
        if (currentHit) {
          const snapshot = active.questionSnapshots[currentId]
          if (snapshot?.type === 'essay') setEssayAnswer(currentHit.answer[0] ?? '')
          else setSelected(currentHit.answer)
          if (active.feedbackMode === 'immediate') setResult(currentHit.result)
        }
      }
    } catch {
      // 拉取失败退化为内存态：不阻塞恢复本身
    }
  }

  async function startSession(override?: PracticeSelection): Promise<void> {
    setLoading(true)
    setError('')
    try {
      const effectiveCount =
        !override &&
        isDataAnalysisCategory(category) &&
        !onlyWrong &&
        !onlyFavorite &&
        !onlyUnattempted &&
        !difficulty &&
        !keyword.trim()
          ? snapDataAnalysisCount(count)
          : count
      if (effectiveCount !== count) setCount(effectiveCount)
      const selection: PracticeSelection = override ?? {
        mode,
        count: effectiveCount,
        feedbackMode,
        filter: {
          subject: subject === 'xingce' || subject === 'shenlun' ? subject : undefined,
          category: category || undefined,
          year: year ? Number(year) : undefined,
          region: region || undefined,
          paper: paper || undefined,
          difficulty: difficulty ? (Number(difficulty) as 1 | 2 | 3 | 4 | 5) : undefined,
          query: keyword.trim() || undefined,
          onlyWrong: onlyWrong || undefined,
          onlyFavorite: onlyFavorite || undefined,
          onlyUnattempted: onlyUnattempted || undefined
        }
      }
      const created = await invoke<PracticeSession>({
        method: 'practice.session.start',
        params: selection
      })
      restoreSession(created)
      setSelected([])
      setEssayAnswer('')
      setResult(undefined)
      setSessionResults([])
      setSummaryComplete(false)
      setSimilar([])
      setAiExplanation('')
      setWrongCause('')
      // 速查卡展开状态属于「本组」，新开一组时收起
      setShowFormulaCard(false)
    } catch (cause) {
      const msg = cause instanceof Error ? cause.message : '选题失败'
      // 错题复习页 0 到期时展示干净空态，不再叠加多余的红条报错
      if (!(review && msg.includes('没有可用题目'))) {
        setError(msg)
      }
      setQuestions([])
    } finally {
      setLoading(false)
    }
  }

  async function abandonPending(): Promise<void> {
    if (!pendingSession) return
    await invoke({
      method: 'practice.session.complete',
      params: { id: pendingSession.id, abandoned: true }
    })
    setPendingSession(undefined)
  }

  function choose(key: string): void {
    if (!current || result || currentRecord || loading) return
    // 左键选中被划除的选项时自动取消划除态
    if (currentEliminated.includes(key)) {
      setEliminatedByQuestion((prev) => ({
        ...prev,
        [current.id]: (prev[current.id] ?? []).filter((item) => item !== key)
      }))
    }
    if (current.type === 'multiple') {
      setSelected((values) =>
        values.includes(key) ? values.filter((value) => value !== key) : [...values, key]
      )
    } else {
      setSelected([key])
      if (rapidMode) {
        void submit([key])
      }
    }
  }

  async function toggleUncertain(): Promise<void> {
    if (!session || !current) return
    cancelRapidAdvance()
    const uncertainIds = session.uncertainIds.includes(current.id)
      ? session.uncertainIds.filter((id) => id !== current.id)
      : [...session.uncertainIds, current.id]
    const updated = await invoke<PracticeSession>({
      method: 'practice.session.update',
      params: { id: session.id, uncertainIds }
    })
    setSession(updated)
  }

  async function toggleFavorite(): Promise<void> {
    if (!current) return
    cancelRapidAdvance()
    const targetId = current.id
    const next = !favorite
    try {
      await invoke({ method: 'favorite.set', params: { questionId: targetId, favorite: next } })
      if (currentQuestionIdRef.current === targetId) setFavorite(next)
    } catch (cause) {
      if (currentQuestionIdRef.current === targetId) {
        setError(cause instanceof Error ? cause.message : '收藏操作失败')
      }
    }
  }

  async function submit(overrideAnswer?: string[]): Promise<void> {
    if (!current || loading) return
    const answer = current.type === 'essay' ? [essayAnswer.trim()] : (overrideAnswer ?? selected)
    if (!answer[0]) {
      setError('请先填写或选择答案')
      return
    }
    const submittedQuestionId = current.id
    const submittedSessionId = session?.id ?? ''
    void triggerHaptic('submit', useAppStore.getState().data?.settings.hapticsEnabled ?? true)
    setLoading(true)
    setError('')
    window.clearTimeout(rapidAdvanceTimerRef.current)
    setRapidAdvancePending(false)
    try {
      const response = await invoke<AttemptResult>({
        method: 'attempt.submit',
        params: {
          questionId: submittedQuestionId,
          answer,
          durationSeconds: Math.round((Date.now() - startedAt.current) / 1000),
          mode: review ? 'review' : 'practice',
          sessionId: session?.id,
          wrongCause
        }
      })
      void refreshDashboard()
      if (activeSessionIdRef.current !== submittedSessionId) return
      const updatedResults = [
        ...sessionResults.filter((item) => item.questionId !== submittedQuestionId),
        { questionId: submittedQuestionId, result: response, answer }
      ]
      setSessionResults((prev) => [
        ...prev.filter((item) => item.questionId !== submittedQuestionId),
        { questionId: submittedQuestionId, result: response, answer }
      ])
      if (feedbackMode === 'summary') {
        const answeredIds = new Set(updatedResults.map((item) => item.questionId))
        let nextUnanswered = -1
        for (let offset = 1; offset <= questions.length; offset += 1) {
          const candidate = (index + offset) % questions.length
          const candidateQuestion = questions[candidate]
          if (candidateQuestion && !answeredIds.has(candidateQuestion.id)) {
            nextUnanswered = candidate
            break
          }
        }
        if (nextUnanswered === -1) {
          if (session)
            await invoke({ method: 'practice.session.complete', params: { id: session.id } })
          setSummaryComplete(true)
        } else if (currentQuestionIdRef.current === submittedQuestionId) {
          await jumpTo(nextUnanswered, updatedResults)
        }
      } else if (currentQuestionIdRef.current === submittedQuestionId) {
        setResult(response)
        if (rapidMode && response.correct && index + 1 < questions.length) {
          setRapidAdvancePending(true)
          const currentIdxSnapshot = index
          rapidAdvanceTimerRef.current = window.setTimeout(() => {
            setRapidAdvancePending(false)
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
              setSimilar(similarList)
            }
          })
          .catch(() => {
            // 相似题推荐失败不阻塞交题主流程
          })
      }
    } catch (cause) {
      const msg = cause instanceof Error ? cause.message : '提交失败'
      if (currentQuestionIdRef.current === submittedQuestionId) {
        setError(msg)
      } else {
        showToast(`上一题提交失败：${msg}`)
      }
    } finally {
      setLoading(false)
    }
  }

  function resetQuestionState(): void {
    aiStreamCancelRef.current?.()
    aiStreamCancelRef.current = null
    window.clearTimeout(rapidAdvanceTimerRef.current)
    setRapidAdvancePending(false)
    setAiBusy(false)
    setSelected([])
    setEssayAnswer('')
    setResult(undefined)
    setWrongCause('')
    setReviewFeedback('normal')
    setSimilar([])
    setAiExplanation('')
    setNote('')
    setFavorite(false)
    setError('')
    startedAt.current = Date.now()
    setTimerResetKey((v) => v + 1)
  }

  async function jumpTo(
    targetIndex: number,
    resultsPool: SessionResult[] = sessionResults
  ): Promise<void> {
    if (targetIndex < 0 || targetIndex >= questions.length) return
    const target = questions[targetIndex]
    const existing = target ? resultsPool.find((item) => item.questionId === target.id) : undefined
    // 乐观先行切题，避免等待后端持久化期间卡住交互
    setIndex(targetIndex)
    resetQuestionState()
    if (existing && target) {
      if (target.type === 'essay') setEssayAnswer(existing.answer[0] ?? '')
      else setSelected(existing.answer)
      if (feedbackMode === 'immediate') {
        setResult(existing.result)
        void invoke<Question[]>({
          method: 'questions.similar',
          params: { id: target.id, limit: 3 }
        })
          .then((list) => {
            if (currentQuestionIdRef.current === target.id) setSimilar(list)
          })
          .catch(() => {
            if (currentQuestionIdRef.current === target.id) setSimilar([])
          })
      }
    }
    if (session) {
      const seq = (jumpSeqRef.current += 1)
      const sessionId = session.id
      void invoke<PracticeSession>({
        method: 'practice.session.update',
        params: { id: sessionId, currentIndex: targetIndex }
      })
        .then((updated) => {
          if (jumpSeqRef.current === seq && activeSessionIdRef.current === sessionId) {
            setSession(updated)
          }
        })
        .catch(() => {
          // 后台同步失败不打断当前做题，下次切题或作答会继续更新进度
        })
    }
  }

  async function next(): Promise<void> {
    if (index + 1 >= questions.length) {
      if (session) await invoke({ method: 'practice.session.complete', params: { id: session.id } })
      setQuestions([])
      setSession(undefined)
      setSessionResults([])
      setEliminatedByQuestion({})
      setIndex(0)
      setShowFormulaCard(false)
      setConfigPanelRefreshKey((value) => value + 1)
      return
    }
    await jumpTo(index + 1)
  }

  /** 手机做题态左上角的「返回」。专项练习回到训练配置：当前这组原样留在服务端，下次进来可以接着练；
   *  错题复习没有配置面板，回到上一屏（页面被直接打开时没有上一屏，回首页） */
  function exitTraining(): void {
    if (review) {
      if (onExit) {
        onExit()
        return
      }
      if (hasPreviousScreen()) navigate(-1)
      else navigate('/')
      return
    }
    aiStreamCancelRef.current?.()
    cancelRapidAdvance()
    setQuestions([])
    setSession(undefined)
    setSessionResults([])
    setEliminatedByQuestion({})
    setIndex(0)
    setShowFormulaCard(false)
    setSheetOpen(false)
    setConfigPanelRefreshKey((value) => value + 1)
    // 配置面板靠「发现未完成训练」卡片让用户接着练：主动查一次活动会话，不必等下次进入
    void invoke<PracticeSession | undefined>({
      method: 'practice.session.active',
      params: { mode: 'practice' }
    })
      .then(setPendingSession)
      .catch(() => {})
  }

  async function saveNote(): Promise<void> {
    if (!current) return
    try {
      await invoke({ method: 'note.save', params: { questionId: current.id, content: note } })
      showToast('笔记已保存')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '笔记保存失败')
    }
  }

  async function rateReview(feedback: 'forgot' | 'hard' | 'normal' | 'easy'): Promise<void> {
    if (!current || !result) return
    const targetQuestionId = current.id
    const baseResult = result
    window.clearTimeout(rapidAdvanceTimerRef.current)
    setRapidAdvancePending(false)
    setReviewFeedback(feedback)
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
      if (currentQuestionIdRef.current === targetQuestionId) {
        setResult(updatedResult)
      }
      setSessionResults((prev) =>
        prev.map((item) =>
          item.questionId === targetQuestionId ? { ...item, result: updatedResult } : item
        )
      )
      void refreshDashboard()
      const labelMap = {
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
        setError(cause instanceof Error ? cause.message : '记忆评级更新失败')
      }
    }
  }

  async function enqueueSingleUncertain(questionId: string): Promise<void> {
    if (enqueuedIds.includes(questionId)) return
    try {
      const res = await invoke<{ added: number; skipped: number }>({
        method: 'review.enqueue',
        params: { questionIds: [questionId], reason: '蒙对/不确定' }
      })
      setEnqueuedIds((prev) => (prev.includes(questionId) ? prev : [...prev, questionId]))
      void refreshDashboard()
      showToast(res.added > 0 ? '已加入明日间隔复习队列' : '该题已在待复习队列中')
    } catch (cause) {
      showToast(cause instanceof Error ? cause.message : '加入复习队列失败')
    }
  }

  async function appendSimilarQuestions(items: Question[]): Promise<void> {
    const existingIds = new Set(questions.map((item) => item.id))
    const toAppend = items.filter((item) => !existingIds.has(item.id))
    if (!toAppend.length) return
    try {
      if (session) {
        const updated = await invoke<PracticeSession>({
          method: 'practice.session.update',
          params: { id: session.id, appendQuestionIds: toAppend.map((item) => item.id) }
        })
        setSession(updated)
      }
      setQuestions((prev) => [...prev, ...toAppend])
      showToast(`已将 ${toAppend.length} 道相似题追加到本组末尾`)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '追加相似题失败')
    }
  }

  async function askAiAboutCurrent(): Promise<void> {
    if (!current || !result || aiBusy) return
    const targetQuestionId = current.id
    aiStreamCancelRef.current?.()
    setAiBusy(true)
    setAiExplanation('')
    setError('')
    try {
      const handle = streamAiAsk(
        {
          purpose: 'explain',
          messages: [
            {
              role: 'system',
              content: composeWrongQuestionPrompt({
                subject: current.subject,
                category: current.category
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
                studentAnswer: selected.length ? selected : essayAnswer,
                referenceAnswer: result.expected,
                referenceExplanation: result.explanation
              })
            }
          ]
        },
        (accumulated) => {
          if (currentQuestionIdRef.current === targetQuestionId) {
            setAiExplanation(accumulated)
          }
        }
      )
      aiStreamCancelRef.current = handle.cancel
      const response = await handle.promise
      if (currentQuestionIdRef.current === targetQuestionId) {
        setAiExplanation(
          response.aborted && response.content.trim()
            ? `${response.content}\n\n*(已停止生成)*`
            : response.content
        )
      }
    } catch (cause) {
      if (currentQuestionIdRef.current === targetQuestionId) {
        setError(cause instanceof Error ? cause.message : 'AI 讲解失败')
      }
    } finally {
      aiStreamCancelRef.current = null
      setAiBusy(false)
    }
  }

  if (loading && !current) return <LoadingState label="正在准备题目" />

  if (summaryComplete) {
    return (
      <SessionSummaryView
        questions={questions}
        sessionResults={sessionResults}
        uncertainIds={session?.uncertainIds ?? []}
        summaryOnlyWrong={summaryOnlyWrong}
        onToggleOnlyWrong={() => setSummaryOnlyWrong((v) => !v)}
        onRetryWrong={(wrongQuestions) => {
          setSummaryComplete(false)
          setSummaryOnlyWrong(false)
          void startSession({
            mode: 'sequence',
            count: wrongQuestions.length,
            feedbackMode,
            questionIds: wrongQuestions.map((q) => q.id)
          })
        }}
        onBackToConfig={() => {
          setSummaryComplete(false)
          setSummaryOnlyWrong(false)
          setQuestions([])
          setSession(undefined)
          setSessionResults([])
          setShowFormulaCard(false)
          setConfigPanelRefreshKey((value) => value + 1)
        }}
      />
    )
  }

  if (!questions.length) {
    if (pendingSession) {
      return (
        <Section
          title="发现未完成训练"
          description={`上次停在第 ${pendingSession.currentIndex + 1}/${pendingSession.questionIds.length} 题，题目快照已保留。`}
        >
          <div className="button-row">
            <Button
              appearance="primary"
              onClick={() => {
                restoreSession(pendingSession)
                void reloadSessionResults(pendingSession)
              }}
            >
              继续上次训练
            </Button>
            <Button onClick={() => void abandonPending()}>放弃并新建</Button>
          </div>
        </Section>
      )
    }
    if (review)
      return (
        <>
          {error && <ErrorState message={error} />}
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
    const clearFilterError = (): void => {
      if (error) setError('')
    }
    return (
      <PracticeFilterPanel
        error={error}
        mode={mode}
        onModeChange={setMode}
        subject={subject}
        onSubjectChange={(nextSubject) => {
          // 切科目时联动清空旧科目维度的残余筛选，避免「申论科目 + 行测模块」这类矛盾组合
          clearFilterError()
          setSubject(nextSubject)
          setCategory('')
          setYear('')
          setRegion('')
          setPaper('')
        }}
        category={category}
        onCategoryChange={(nextCategory) => {
          clearFilterError()
          setCategory(nextCategory)
          if (
            isDataAnalysisCategory(nextCategory) &&
            !onlyWrong &&
            !onlyFavorite &&
            !onlyUnattempted &&
            !difficulty &&
            !keyword.trim()
          ) {
            setCount((prev) => snapDataAnalysisCount(prev))
          }
        }}
        categories={withCurrentCategoryOption(categories, category)}
        categoriesLoaded={categoriesLoaded}
        difficulty={difficulty}
        onDifficultyChange={(nextDifficulty) => {
          clearFilterError()
          setDifficulty(nextDifficulty)
        }}
        feedbackMode={feedbackMode}
        onFeedbackModeChange={setFeedbackMode}
        keyword={keyword}
        onKeywordChange={(nextKeyword) => {
          clearFilterError()
          setKeyword(nextKeyword)
        }}
        year={year}
        onYearChange={(nextYear) => {
          clearFilterError()
          setYear(nextYear)
        }}
        facets={facets}
        region={region}
        paper={paper}
        onRegionOrPaperChange={(nextRegion, nextPaper) => {
          clearFilterError()
          setRegion(nextRegion)
          if (!review) writeStoredRegion('tizhou:practice-region', nextRegion)
          if (nextPaper !== undefined) setPaper(nextPaper)
        }}
        onPaperChange={(nextPaper) => {
          clearFilterError()
          setPaper(nextPaper)
        }}
        count={count}
        onCountChange={setCount}
        onlyUnattempted={onlyUnattempted}
        onOnlyUnattemptedChange={(checked) => {
          clearFilterError()
          setOnlyUnattempted(checked)
          if (checked) setOnlyWrong(false)
        }}
        onlyWrong={onlyWrong}
        onOnlyWrongChange={(checked) => {
          clearFilterError()
          setOnlyWrong(checked)
          if (checked) setOnlyUnattempted(false)
        }}
        onlyFavorite={onlyFavorite}
        onOnlyFavoriteChange={(checked) => {
          clearFilterError()
          setOnlyFavorite(checked)
        }}
        onStart={() => void startSession()}
      />
    )
  }

  if (!current)
    return (
      <EmptyState
        title="题目快照不可用"
        description="该会话可能损坏，请放弃后重新生成。"
        actionLabel="返回配置"
        onAction={() => {
          setQuestions([])
          setConfigPanelRefreshKey((value) => value + 1)
        }}
      />
    )

  const uncertain = session?.uncertainIds.includes(current.id) ?? false
  const answeredMap = new Map(sessionResults.map((item) => [item.questionId, item]))
  const locked = Boolean(result || currentRecord)
  const typeLabel =
    current.type === 'single'
      ? '单选题'
      : current.type === 'multiple'
        ? '多选题'
        : current.type === 'judge'
          ? '判断题'
          : '主观题'

  // 识别同材料连题组（同模块且归一化材料一致，避免历史 groupId 碰撞跨模块/跨材料混组），在左栏提供小题快切条
  const siblingIndices: number[] = []
  if (current.material) {
    questions.forEach((q, qIdx) => {
      if (isSameMaterialGroup(current, q)) siblingIndices.push(qIdx)
    })
  }
  // 移动端长材料改走 MobileMaterialSheet 抽屉，不做左右分栏
  const useSplit = Boolean(current.material && materialSplit) && !mobile
  const sharedMaterialKey =
    siblingIndices.length > 1 ? `mat-group:${questions[siblingIndices[0]!]!.id}` : `q:${current.id}`
  // questions.update 只在可编辑的本地 Markdown 库可用：网页端与只读公共题库隐藏就地勘误入口
  const canEditQuestion = Boolean(
    getCapabilities().localVault && !vault?.isBuiltin && !vault?.readOnly && current.filePath
  )
  // 速查卡是行测模块公式卡，对申论主观题无意义：申论题不展示入口与面板
  const formulaCardAvailable = current.subject !== 'shenlun'
  // 「第 N 问」切换按钮：桌面端嵌在材料头部，移动端传给 MobileMaterialSheet 的 tabs
  const siblingTabButtons = siblingIndices.map((qIdx, order) => {
    const sib = questions[qIdx]!
    const sibRec = answeredMap.get(sib.id)
    return (
      <button
        key={sib.id}
        type="button"
        disabled={loading}
        className={`material-sibling-tab${qIdx === index ? ' is-active' : ''}${sibRec ? (sibRec.result.correct ? ' is-correct' : ' is-wrong') : ''}`}
        onClick={() => void jumpTo(qIdx)}
      >
        第 {order + 1} 问
      </button>
    )
  })

  return (
    <div className="question-shell">
      {/* 手机做题态：页头、进度行、元数据标签与工具条换成一行吸顶栏，其余开关收进「Aa」面板。
          它放在题壳的最外层而不是卡片里：滚动到下方的笔记、错因时也一直吸在顶部 */}
      {mobile && (
        <QuestionTopBar
          title={review ? '错题复习' : '专项练习'}
          backLabel={review ? '退出复习' : '退出训练'}
          onBack={exitTraining}
          position={`${index + 1} / ${questions.length}`}
          progress={(index + 1) / questions.length}
          timer={
            <PracticeElapsedTimer
              startedAtRef={startedAt}
              resetKey={`${current.id}:${timerResetKey}`}
              active={!locked}
              showTimer={showTimer}
              locked={locked}
              compact
              onToggle={toggleTimerVisibility}
            />
          }
          scratchpadOpen={showScratchpad}
          onScratchpad={() => {
            cancelRapidAdvance()
            setShowScratchpad((value) => !value)
          }}
          moreTestId="trainer-more"
        >
          {(closeMore) => (
            <div className="q-more">
              <section className="q-more-section">
                <h3 className="q-more-heading">阅读排版</h3>
                <ReadingTypographyBar
                  typography={reading.typography}
                  onUpdate={reading.update}
                  onStepScale={reading.stepScale}
                  onResetScale={reading.resetScale}
                />
              </section>
              <ul className="q-more-list">
                <li className="q-more-row">
                  <span className="q-more-text">
                    <strong>极速模式</strong>
                    <small>单选、判断点选即提交，答对自动下一题</small>
                  </span>
                  <Switch
                    aria-label="极速模式"
                    checked={rapidMode}
                    onChange={(_, data) => {
                      cancelRapidAdvance()
                      setRapidMode(data.checked)
                    }}
                  />
                </li>
                {formulaCardAvailable && (
                  <li className="q-more-row">
                    <span className="q-more-text">
                      <strong>速查卡</strong>
                      <small>行测各模块的公式与规律</small>
                    </span>
                    <Switch
                      aria-label="速查卡"
                      checked={showFormulaCard}
                      onChange={(_, data) => {
                        setShowFormulaCard(data.checked)
                        // 打开后收起面板，让速查卡出现在题目上方
                        if (data.checked) closeMore()
                      }}
                    />
                  </li>
                )}
                <li className="q-more-row">
                  <span className="q-more-text">
                    <strong>专注模式</strong>
                    <small>收起导航，只留题目</small>
                  </span>
                  <Switch
                    aria-label="专注模式"
                    checked={zenMode}
                    onChange={(_, data) => {
                      if (data.checked !== zenMode) toggleZenMode()
                    }}
                  />
                </li>
                <li className="q-more-row">
                  <span className="q-more-text">
                    <strong>划词高亮</strong>
                    <small>开启后划选题干文字，松手即按当前颜色勾画</small>
                  </span>
                  <Switch
                    aria-label="划词高亮"
                    checked={brushOn}
                    onChange={(_, data) => setBrushOn(data.checked)}
                  />
                </li>
              </ul>
              <div className="q-more-row">
                <span className="q-more-text">
                  <strong>荧光笔颜色</strong>
                </span>
                <HighlightColorPicker
                  preset="xingce"
                  value={highlightColor}
                  onChange={setHighlightColor}
                />
              </div>
            </div>
          )}
        </QuestionTopBar>
      )}
      <Section className="question-card">
        {error && <ErrorState message={error} />}
        {/* 手机做题态的元数据压成一行小字；教材来源与试卷名挪到解析区底部 */}
        {mobile && (
          <div className="q-meta">
            <span className="q-meta-text">
              {[
                typeLabel,
                current.category,
                [current.year, current.region].filter(Boolean).join(' ')
              ]
                .filter(Boolean)
                .join(' · ')}
            </span>
            {uncertain && <span className="pill warning">待复查</span>}
            {rapidAdvancePending && <span className="pill is-rapid-next">即将下一题</span>}
          </div>
        )}
        {!mobile && (
          <>
            <div className="progress-text">
              <span>
                第 {index + 1} 题 / 共 {questions.length} 题
                {rapidAdvancePending && (
                  <span className="pill is-rapid-next">答对 · 即将下一题</span>
                )}
              </span>
              <span className="progress-right">
                <span>
                  {current.category} · 难度 {current.difficulty}
                </span>
                <PracticeElapsedTimer
                  startedAtRef={startedAt}
                  resetKey={`${current.id}:${timerResetKey}`}
                  active={!locked}
                  showTimer={showTimer}
                  locked={locked}
                  compact={false}
                  onToggle={toggleTimerVisibility}
                />
                <button
                  type="button"
                  className="practice-timer"
                  title={review ? '返回错题列表' : '退出当前训练回到选题面板（进度已自动保存）'}
                  onClick={exitTraining}
                >
                  {review ? '退出复习' : '退出训练'}
                </button>
              </span>
            </div>
            <ProgressBar value={(index + 1) / questions.length} />
            <div className="question-top-bar">
              <div className="question-meta">
                <span className="pill">{typeLabel}</span>
                <span className="pill" title={current.source}>
                  教材来源：{formatMaterialSource(current.source)}
                </span>
                {current.year && <span className="pill">{current.year}</span>}
                {current.region && <span className="pill">{current.region}</span>}
                {current.paper && <span className="pill">{current.paper}</span>}
                {uncertain && <span className="pill warning">待复查</span>}
              </div>
              <div className="question-top-tools">
                {!mobile && current.material && (
                  <Button
                    size="small"
                    appearance={materialSplit ? 'secondary' : 'subtle'}
                    icon={<ColumnsIcon />}
                    title="切换材料左右分栏 / 上下排布"
                    onClick={() => setMaterialSplit((value) => !value)}
                  >
                    {materialSplit ? '分栏对照' : '上下排布'}
                  </Button>
                )}
                <Button
                  size="small"
                  appearance={rapidMode ? 'primary' : 'subtle'}
                  icon={<LightningIcon weight={rapidMode ? 'fill' : 'regular'} />}
                  title="极速连刷：单选/判断点击选项即刻提交，答对后自动跳下一题，答错停留在解析"
                  onClick={() => {
                    cancelRapidAdvance()
                    setRapidMode((value) => !value)
                  }}
                >
                  {rapidMode ? '极速中' : '极速'}
                </Button>
                {formulaCardAvailable && (
                  <Button
                    size="small"
                    appearance={showFormulaCard ? 'secondary' : 'subtle'}
                    icon={<CalculatorIcon />}
                    title="展开/收起行测全模块公式与规律速查卡"
                    onClick={() => setShowFormulaCard((value) => !value)}
                  >
                    速查卡
                  </Button>
                )}
                <Button
                  size="small"
                  appearance={showScratchpad ? 'secondary' : 'subtle'}
                  icon={<PaintBrushIcon />}
                  title="打开/收起随手草稿纸 (S / Alt+D)"
                  onClick={() => setShowScratchpad((value) => !value)}
                >
                  草稿纸
                </Button>
                <span className="toolbar-sep" aria-hidden="true" />
                {/* 就地勘误要写回本地 Markdown：桌面端展示勘误，网页端/App 端提供轻量「反馈本题」 */}
                {getCapabilities().localVault ? (
                  <Button
                    size="small"
                    appearance="subtle"
                    icon={<PencilSimpleIcon />}
                    disabled={!canEditQuestion}
                    title={
                      canEditQuestion
                        ? '就地修改题干/选项/答案/解析并写回源 Markdown'
                        : vault?.readOnly && !vault?.isBuiltin
                          ? '线上公共真题库为只读，连接本地 Markdown 知识库后可就地勘误'
                          : '内置示例题库为只读，连接本地 Markdown 知识库后可就地勘误'
                    }
                    onClick={() => {
                      cancelRapidAdvance()
                      setEditOpen(true)
                    }}
                  >
                    勘误
                  </Button>
                ) : (
                  Boolean(getTransport().feedback) && (
                    <Button
                      size="small"
                      appearance="subtle"
                      icon={<WarningCircleIcon />}
                      title="反馈本题答案、题干或图片问题"
                      onClick={() => {
                        cancelRapidAdvance()
                        setFeedbackOpen(true)
                      }}
                    >
                      反馈
                    </Button>
                  )
                )}
                <Button
                  size="small"
                  appearance={zenMode ? 'secondary' : 'subtle'}
                  icon={zenMode ? <ArrowsInSimpleIcon /> : <ArrowsOutSimpleIcon />}
                  title="切换沉浸专注视野（折叠/展开左侧导航 · Alt+Z）"
                  onClick={toggleZenMode}
                >
                  {zenMode ? '退出专注' : '专注'}
                </Button>
                <ReadingTypographyBar
                  typography={reading.typography}
                  onUpdate={reading.update}
                  onStepScale={reading.stepScale}
                  onResetScale={reading.resetScale}
                />
              </div>
            </div>
          </>
        )}
        {formulaCardAvailable && showFormulaCard && (
          <FormulaCheatCard category={current.category} />
        )}
        <div
          ref={reading.surfaceRef}
          className={`question-reading-surface${useSplit ? ' material-split-layout' : ''}`}
          data-reading-font={reading.typography.font}
          style={reading.surfaceStyle}
        >
          {current.material && mobile ? (
            // 移动端：长材料收进吸顶面板，展开后在题目上方滚动阅读，不把题干和选项推远
            <MobileMaterialSheet
              open={materialOpen}
              onOpenChange={setMaterialOpen}
              tabs={
                siblingIndices.length > 1 ? (
                  <div className="material-sibling-tabs">{siblingTabButtons}</div>
                ) : undefined
              }
            >
              <HighlightableMaterial
                promptId={sharedMaterialKey}
                content={current.material}
                sourceFilePath={current.filePath}
                storagePrefix="tizhou:xingce-highlights:"
                preset="xingce"
                variant="embedded"
                toolbar="external"
                brushOn={brushOn}
                activeColor={highlightColor}
              />
            </MobileMaterialSheet>
          ) : (
            current.material && (
              <div className={useSplit ? 'material-split-left' : 'answer-panel'}>
                <HighlightableMaterial
                  promptId={sharedMaterialKey}
                  content={current.material}
                  sourceFilePath={current.filePath}
                  storagePrefix="tizhou:xingce-highlights:"
                  preset="xingce"
                  variant="embedded"
                  headerLeft={
                    <div className="material-split-inline-head">
                      <strong>给定材料</strong>
                      {siblingIndices.length > 1 && (
                        <div className="material-sibling-tabs">{siblingTabButtons}</div>
                      )}
                    </div>
                  }
                />
              </div>
            )
          )}
          <div className="material-split-right">
            {!current.material && current.subject === 'xingce' ? (
              <HighlightableMaterial
                promptId={`stem:${current.id}`}
                content={current.stem}
                sourceFilePath={current.filePath}
                storagePrefix="tizhou:xingce-highlights:"
                preset="xingce"
                variant="inline"
                toolbar={mobile ? 'external' : 'inline'}
                brushOn={mobile ? brushOn : undefined}
                activeColor={mobile ? highlightColor : undefined}
              />
            ) : (
              <MarkdownContent
                className="question-stem"
                content={current.stem}
                sourceFilePath={current.filePath}
              />
            )}
            {current.type === 'essay' ? (
              <Textarea
                resize="vertical"
                rows={8}
                value={essayAnswer}
                onChange={(_, data) => setEssayAnswer(data.value)}
                placeholder="写下你的作答要点"
                disabled={locked}
              />
            ) : (
              <QuestionOptionList
                options={current.options}
                selected={selected}
                sourceFilePath={current.filePath}
                correctKeys={result ? current.answer : undefined}
                eliminatedKeys={currentEliminated}
                disabled={locked}
                onSelect={choose}
                onToggleEliminate={toggleEliminate}
              />
            )}
            {result && (
              <div className="answer-panel">
                <h3 className={result.correct ? 'positive' : 'negative'}>
                  {result.correct ? '回答正确' : '回答错误'}
                </h3>
                <p>参考答案：{result.expected.join('、')}</p>
                <MarkdownContent content={result.explanation} sourceFilePath={current.filePath} />
                {result.nextReviewAt && (
                  <p className="muted">
                    已按艾宾浩斯阶梯安排复习：
                    {result.intervalDays ? `${result.intervalDays} 天后再次巩固` : '已入待复习队列'}
                    。
                  </p>
                )}
                {result.mastered && <p className="positive">稳定答对，已标记为掌握。</p>}
                {review && result.correct && !mobile && (
                  <div className="review-rate-bar">
                    <span className="muted">对照解析评估记忆掌握度（快捷键 1–4）：</span>
                    <div className="button-row">
                      {(
                        [
                          { key: 'forgot', label: '1 重来 · 1天' },
                          { key: 'hard', label: '2 困难 · 短期' },
                          { key: 'normal', label: '3 掌握 · 推进' },
                          { key: 'easy', label: '4 秒杀 · 跃阶' }
                        ] as const
                      ).map((btn) => (
                        <Button
                          key={btn.key}
                          size="small"
                          appearance={reviewFeedback === btn.key ? 'primary' : 'secondary'}
                          onClick={() => void rateReview(btn.key)}
                        >
                          {btn.label}
                        </Button>
                      ))}
                    </div>
                  </div>
                )}
                {!review && uncertain && result.correct && (
                  <div className="button-row" style={{ marginTop: 8 }}>
                    <Button
                      size="small"
                      appearance="secondary"
                      disabled={enqueuedIds.includes(current.id)}
                      onClick={() => void enqueueSingleUncertain(current.id)}
                    >
                      {enqueuedIds.includes(current.id)
                        ? '已加入明日复习队列'
                        : '标有不确定且已答对 · 加入明日间隔复习'}
                    </Button>
                  </div>
                )}
                {mobile && (
                  <p className="muted q-source">
                    来源：{formatMaterialSource(current.source)}
                    {current.paper ? ` · ${current.paper}` : ''}
                  </p>
                )}
              </div>
            )}
          </div>
        </div>
        <div className="question-footer">
          <div className="button-row">
            {index > 0 && (
              <Button
                appearance="subtle"
                icon={<ArrowLeftIcon />}
                disabled={loading}
                onClick={() => void jumpTo(index - 1)}
              >
                上一题
              </Button>
            )}
            <Button
              appearance={favorite ? 'secondary' : 'subtle'}
              icon={<BookmarkSimpleIcon weight={favorite ? 'fill' : undefined} />}
              onClick={() => void toggleFavorite()}
            >
              {favorite ? '已收藏，点击取消' : '收藏'}
            </Button>
            <Button
              appearance={uncertain ? 'secondary' : 'subtle'}
              icon={<FlagIcon />}
              onClick={() => void toggleUncertain()}
            >
              {uncertain ? '取消待查' : '不确定'}
            </Button>
            {mobile && !getCapabilities().localVault && Boolean(getTransport().feedback) && (
              <Button
                appearance="subtle"
                icon={<WarningCircleIcon />}
                onClick={() => {
                  cancelRapidAdvance()
                  setFeedbackOpen(true)
                }}
              >
                反馈
              </Button>
            )}
          </div>
          {/* 移动端提交 / 下一题挪进贴底操作栏（trainer-primary），避免页脚双份主按钮 */}
          {!mobile &&
            (locked ? (
              <Button appearance="primary" icon={<SkipForwardIcon />} onClick={() => void next()}>
                {index + 1 >= questions.length ? '完成本组' : '下一题'}
              </Button>
            ) : (
              <Button
                appearance="primary"
                icon={<CheckIcon />}
                onClick={() => void submit()}
                disabled={loading}
              >
                提交答案
              </Button>
            ))}
        </div>
        <div className="shortcut-hint">
          快捷键：A–D / 1–4 选答案 · Enter 提交 · N 下一题 · U 标待查 · S 草稿纸 · Alt+Z 专注 · ?
          全部快捷键
        </div>
      </Section>
      <TrainerSidebar
        questions={questions}
        index={index}
        current={current}
        session={session}
        sessionResults={sessionResults}
        answeredMap={answeredMap}
        feedbackMode={feedbackMode}
        loading={loading}
        result={result}
        currentRecord={currentRecord}
        review={review}
        wrongCause={wrongCause}
        onWrongCauseChange={(nextCause, isWrongSubmitted) => {
          cancelRapidAdvance()
          setWrongCause(nextCause)
          if (current && isWrongSubmitted) {
            void invoke({
              method: 'wrongQuestion.setCause',
              params: { questionId: current.id, wrongCause: nextCause }
            })
              .then(() => showToast('错因标注已更新'))
              .catch((cause) => setError(cause instanceof Error ? cause.message : '错因更新失败'))
          }
        }}
        note={note}
        onNoteChange={(nextNote) => {
          cancelRapidAdvance()
          setNote(nextNote)
        }}
        onSaveNote={() => {
          cancelRapidAdvance()
          void saveNote()
        }}
        similar={similar}
        onAppendSimilar={(items) => void appendSimilarQuestions(items)}
        aiCanAsk={ai.hasApiKey || ai.provider === 'ollama' || ai.provider === 'lmstudio'}
        aiExplanation={aiExplanation}
        aiBusy={aiBusy}
        onAskAi={() => {
          cancelRapidAdvance()
          void askAiAboutCurrent()
        }}
        onCancelAi={() => aiStreamCancelRef.current?.()}
        onNavigateToAi={(questionId) =>
          navigate(`/ai?questionId=${encodeURIComponent(questionId)}`)
        }
        onJumpTo={(questionIndex) => void jumpTo(questionIndex)}
        hideNavigator={mobile}
      />
      {/* 移动端贴底操作栏：上一题 / 题卡抽屉 / 主操作（提交或下一题），错题复习答对时上方多一行 SM-2 评分 */}
      {mobile && (
        <div className="actionbar" data-testid="trainer-actionbar">
          <div className="actionbar-inner">
            {review && result?.correct && (
              <div className="actionbar-rates">
                {(
                  [
                    { key: 'forgot', label: '1 重来 · 1天', testId: 'trainer-rate-forgot' },
                    { key: 'hard', label: '2 困难 · 短期', testId: 'trainer-rate-hard' },
                    { key: 'normal', label: '3 掌握 · 推进', testId: 'trainer-rate-normal' },
                    { key: 'easy', label: '4 秒杀 · 跃阶', testId: 'trainer-rate-easy' }
                  ] as const
                ).map((btn) => (
                  <Button
                    key={btn.key}
                    data-testid={btn.testId}
                    appearance={reviewFeedback === btn.key ? 'primary' : 'secondary'}
                    onClick={() => void rateReview(btn.key)}
                  >
                    {btn.label}
                  </Button>
                ))}
              </div>
            )}
            <Button
              data-testid="trainer-prev"
              appearance="subtle"
              icon={<ArrowLeftIcon />}
              disabled={index === 0 || loading}
              onClick={() => void jumpTo(index - 1)}
            >
              上一题
            </Button>
            <Button
              data-testid="trainer-sheet"
              appearance="secondary"
              icon={<SquaresFourIcon />}
              onClick={() => setSheetOpen(true)}
            >
              题卡
            </Button>
            {locked ? (
              <Button
                data-testid="trainer-primary"
                className="actionbar-grow"
                appearance="primary"
                icon={<SkipForwardIcon />}
                onClick={() => void next()}
              >
                {index + 1 >= questions.length ? '完成本组' : '下一题'}
              </Button>
            ) : (
              <Button
                data-testid="trainer-primary"
                className="actionbar-grow"
                appearance="primary"
                icon={<CheckIcon />}
                onClick={() => void submit()}
                disabled={loading}
              >
                提交答案
              </Button>
            )}
          </div>
        </div>
      )}
      {mobile && (
        <BottomSheet
          open={sheetOpen}
          onClose={() => setSheetOpen(false)}
          title="题卡"
          description={`已答 ${sessionResults.length} / ${questions.length} 题${session?.uncertainIds.length ? ` · ${session.uncertainIds.length} 题待查` : ''}`}
          testId="question-sheet"
        >
          <QuestionNavigatorGrid
            questions={questions}
            currentIndex={index}
            mode="flat"
            feedbackMode={feedbackMode}
            disabled={loading}
            getStatus={(question) => {
              const rec = answeredMap.get(question.id)
              return {
                answered: Boolean(rec),
                correct: rec?.result.correct,
                uncertain: session?.uncertainIds.includes(question.id) ?? false
              }
            }}
            onSelect={(questionIndex) => {
              setSheetOpen(false)
              void jumpTo(questionIndex)
            }}
          />
        </BottomSheet>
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
          setQuestions((prev) => prev.map((q) => (q.id === updated.id ? updated : q)))
          setSession((prev) =>
            prev
              ? {
                  ...prev,
                  questionSnapshots: { ...prev.questionSnapshots, [updated.id]: updated }
                }
              : prev
          )
          setSessionResults((prev) =>
            prev.map((item) =>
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
            )
          )
          if (result) {
            setResult((prev) =>
              prev
                ? {
                    ...prev,
                    expected: updated.answer,
                    explanation: updated.explanation,
                    correct:
                      updated.type === 'essay'
                        ? prev.correct
                        : isAnswerCorrect(updated.answer, selected, { requireNonEmpty: true })
                  }
                : prev
            )
          }
          void refreshVault()
          showToast('勘误已保存并重新索引')
        }}
      />
    </div>
  )
}

function PracticeElapsedTimer(props: {
  startedAtRef: React.MutableRefObject<number>
  resetKey: string
  active: boolean
  showTimer: boolean
  locked: boolean
  compact: boolean
  onToggle: () => void
}): React.JSX.Element {
  const { startedAtRef, resetKey, active, showTimer, locked, compact, onToggle } = props
  const [elapsedSeconds, setElapsedSeconds] = useState(0)
  useEffect(() => {
    setElapsedSeconds(Math.max(0, Math.floor((Date.now() - startedAtRef.current) / 1000)))
    if (!active) return
    const timer = window.setInterval(() => {
      setElapsedSeconds(Math.max(0, Math.floor((Date.now() - startedAtRef.current) / 1000)))
    }, 1000)
    return () => window.clearInterval(timer)
  }, [resetKey, active, startedAtRef])
  const timerText = `${String(Math.floor(elapsedSeconds / 60)).padStart(2, '0')}:${String(elapsedSeconds % 60).padStart(2, '0')}`
  if (compact) {
    return (
      <button
        type="button"
        className={`q-topbar-timer tz-compact${showTimer && elapsedSeconds >= 60 && !locked ? ' is-overtime' : ''}${showTimer ? '' : ' is-paused'}`}
        aria-label={showTimer ? '隐藏单题计时' : '显示单题计时'}
        onClick={onToggle}
      >
        <ClockIcon size={13} aria-hidden />
        {showTimer && <span>{timerText}</span>}
      </button>
    )
  }
  return (
    <button
      type="button"
      className={`practice-timer${showTimer && elapsedSeconds >= 60 && !locked ? ' is-overtime' : ''}`}
      title={showTimer ? '点击隐藏单题计时' : '点击显示单题计时'}
      onClick={onToggle}
    >
      <ClockIcon size={12} />
      {showTimer ? timerText : '计时已隐藏'}
    </button>
  )
}
