import { useEffect, useMemo, useRef, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { Button, Spinner } from '@fluentui/react-components'
import { FloppyDiskIcon, SparkleIcon, StopIcon } from '@phosphor-icons/react'
import type {
  ConstructedAttemptRecord,
  ConstructedDraft,
  ConstructedEvaluation,
  Question,
  QuestionFacets,
  QuestionSummary
} from '@shared/contracts'
import {
  SHENLUN_QUESTION_TYPES,
  classifyShenlunType,
  inspectShenlunMaterialQuality,
  splitShenlunMaterialBlocks,
  type ShenlunQuestionType
} from '@shared/shenlun'
import { invoke } from '../../api'
import { QuestionEditDialog } from '../../components/QuestionEditDialog'
import { useReadingTypography } from '../../components/ReadingTypographyControl'
import { EmptyState, ErrorState, LoadingState, PageHeader, Section } from '../../components/ui'
import {
  BOOLEAN_FLAG_CODEC,
  BOOLEAN_OPT_IN_CODEC,
  useLocalStorageState
} from '../../hooks/useLocalStorageState'
import {
  cancelAiStream,
  extractShenlunStreamPreview,
  subscribeAiStream
} from '../../services/ai-stream'
import { useImeSearchInput } from '../../services/search-input'
import { hasOpenModal, isEditableTarget } from '../../services/shortcuts'
import { STORAGE_KEYS } from '../../services/storage-keys'
import {
  extractWordLimit,
  readStoredRegion,
  reconcileRegion,
  writeStoredRegion
} from '../../services/study-helpers'
import { useAppStore } from '../../store'
import { getCapabilities } from '../../transport'
import {
  SHENLUN_QUALITY_FILTER_KEY,
  SHEET_MODE_CODEC,
  createQualityFilterCodec,
  defaultShenlunQualityFilter,
  resolveInitialShenlunQualityFilter,
  type ShenlunQualityFilter
} from './constants'
import { ShenlunEvaluationPanel } from './ShenlunEvaluationPanel'
import { ShenlunFilterBar } from './ShenlunFilterBar'
import { ShenlunNavBar } from './ShenlunNavBar'
import { ShenlunSnippetDrawer } from './ShenlunSnippetDrawer'
import { ShenlunWorkspaceColumns } from './ShenlunWorkspaceColumns'
import {
  appendExtractedExcerpts,
  buildStatusByPrompt,
  computeQualityCounts,
  computeTypeCounts,
  filterPromptsByQuality,
  filterVisiblePrompts,
  mergeSavedPromptIntoList,
  resolveInitialMaterialTab,
  resolveNextPromptIdAfterLoad
} from './shenlun-solution-state'

export function ShenlunSolutionPage(): React.JSX.Element {
  const [searchParams, setSearchParams] = useSearchParams()
  const requestedPromptId = searchParams.get('promptId') ?? ''
  const requestedTypeRaw = searchParams.get('type') ?? ''
  const requestedType: '' | ShenlunQuestionType = (
    SHENLUN_QUESTION_TYPES as readonly string[]
  ).includes(requestedTypeRaw)
    ? (requestedTypeRaw as ShenlunQuestionType)
    : ''
  const defaultRegion = useAppStore((state) => state.data?.settings.defaultRegion ?? '')
  const zenMode = useAppStore((state) => state.zenMode)
  const toggleZenMode = useAppStore((state) => state.toggleZenMode)
  const vault = useAppStore((state) => state.data?.vault)
  const refreshVault = useAppStore((state) => state.refreshVault)
  const showToast = useAppStore((state) => state.showToast)
  const [prompts, setPrompts] = useState<QuestionSummary[]>()
  const [promptId, setPromptId] = useState(requestedPromptId)
  const [loadedPromptId, setLoadedPromptId] = useState('')
  const [currentDetail, setCurrentDetail] = useState<Question | undefined>()
  const [region, setRegion] = useState(() =>
    requestedPromptId ? '' : readStoredRegion(STORAGE_KEYS.shenlunRegion, defaultRegion)
  )
  const [regions, setRegions] = useState<string[]>([])
  const [regionCounts, setRegionCounts] = useState<Array<{ region: string; count: number }>>([])
  const [shenlunType, setShenlunType] = useState<'' | ShenlunQuestionType>(requestedType)
  const search = useImeSearchInput({ delayMs: 250 })
  const clearSearch = search.clear
  const activeQuery = search.debouncedValue.trim()
  const [loadingPrompts, setLoadingPrompts] = useState(true)
  const [appliedFilter, setAppliedFilter] = useState<{ region: string; query: string }>({
    region: '',
    query: ''
  })
  const [hasAnyPrompts, setHasAnyPrompts] = useState<boolean | null>(null)
  const [onlyUnattempted, setOnlyUnattempted] = useState(false)
  const defaultQualityFilter = defaultShenlunQualityFilter(vault?.isBuiltin)
  const qualityFilterCodec = useMemo(
    () => createQualityFilterCodec(defaultQualityFilter),
    [defaultQualityFilter]
  )
  const initialQualityFilter = useMemo(
    () =>
      resolveInitialShenlunQualityFilter(
        typeof window !== 'undefined' ? window.localStorage : undefined,
        vault?.isBuiltin
      ),
    [vault?.isBuiltin]
  )
  const [qualityFilter, setQualityFilter] = useLocalStorageState<ShenlunQualityFilter>(
    SHENLUN_QUALITY_FILTER_KEY,
    initialQualityFilter,
    qualityFilterCodec
  )
  const [officialTypography, setOfficialTypography] = useLocalStorageState<boolean>(
    STORAGE_KEYS.shenlunOfficialTypography,
    false,
    BOOLEAN_OPT_IN_CODEC
  )
  const reading = useReadingTypography()
  const [content, setContent] = useState('')
  const [evaluation, setEvaluation] = useState<ConstructedEvaluation>()
  const [selectedHistoryId, setSelectedHistoryId] = useState<string>('')
  const [promptHistory, setPromptHistory] = useState<ConstructedAttemptRecord[]>([])
  const [allHistory, setAllHistory] = useState<ConstructedAttemptRecord[]>([])
  const [view, setView] = useState<'write' | 'reference' | 'history'>('write')
  const [saving, setSaving] = useState(false)
  const [evaluating, setEvaluating] = useState(false)
  const [streamEvalRaw, setStreamEvalRaw] = useState('')
  const [editOpen, setEditOpen] = useState(false)
  const [snippetOpen, setSnippetOpen] = useState(false)
  const [error, setError] = useState('')
  const [expandedHistoryIds, setExpandedHistoryIds] = useState<Record<string, boolean>>({})
  const [materialTab, setMaterialTab] = useState<'all' | number>('all')
  const [sheetMode, setSheetMode] = useLocalStorageState<'sheet' | 'plain'>(
    STORAGE_KEYS.shenlunSheetMode,
    'sheet',
    SHEET_MODE_CODEC
  )
  const [showTimer, setShowTimer] = useLocalStorageState<boolean>(
    STORAGE_KEYS.shenlunShowTimer,
    true,
    BOOLEAN_FLAG_CODEC
  )
  const saveTimer = useRef<number | undefined>(undefined)
  const activePromptIdRef = useRef(promptId)
  activePromptIdRef.current = promptId
  const pendingDraftRef = useRef<{ promptId: string; title: string; content: string } | null>(null)
  const questionCacheRef = useRef(new Map<string, Question>())
  const evalStreamCancelRef = useRef<(() => void) | null>(null)
  const consumedPromptIdRef = useRef('')
  const consumedTypeRef = useRef<'' | ShenlunQuestionType>(requestedType)
  const promptsReqSeqRef = useRef(0)
  const detailReqSeqRef = useRef(0)

  const statusByPrompt = useMemo(() => buildStatusByPrompt(allHistory), [allHistory])
  const qualityCounts = useMemo(() => computeQualityCounts(prompts), [prompts])
  const qualityFilteredPrompts = useMemo(
    () => filterPromptsByQuality(prompts, qualityFilter),
    [prompts, qualityFilter]
  )
  const typeCounts = useMemo(
    () => computeTypeCounts(qualityFilteredPrompts),
    [qualityFilteredPrompts]
  )
  const visiblePrompts = useMemo(
    () =>
      filterVisiblePrompts(qualityFilteredPrompts, shenlunType, onlyUnattempted, statusByPrompt),
    [qualityFilteredPrompts, shenlunType, onlyUnattempted, statusByPrompt]
  )

  const currentIndex = useMemo(
    () => (visiblePrompts ? visiblePrompts.findIndex((prompt) => prompt.id === promptId) : -1),
    [visiblePrompts, promptId]
  )
  const totalVisible = visiblePrompts?.length ?? 0
  const currentSummary = useMemo(
    () => (visiblePrompts && currentIndex >= 0 ? visiblePrompts[currentIndex] : undefined),
    [visiblePrompts, currentIndex]
  )
  const current = totalVisible > 0 && currentDetail?.id === promptId ? currentDetail : undefined

  async function refreshAllHistory(): Promise<void> {
    try {
      const items = await invoke<ConstructedAttemptRecord[]>({
        method: 'constructed.history',
        params: { limit: 500 }
      })
      setAllHistory(items)
    } catch {
      /* 历史记录加载失败不阻塞作答主流程 */
    }
  }

  const initialRegionRef = useRef(region)
  const flushPendingDraftRef = useRef<(showState?: boolean) => Promise<boolean>>(async () => true)
  flushPendingDraftRef.current = flushPendingDraft

  useEffect(() => {
    void refreshAllHistory()
    void invoke<QuestionFacets>({
      method: 'vault.facets',
      params: { subject: 'shenlun' }
    })
      .then((facets) => {
        setRegions(facets.regions)
        setRegionCounts(facets.regionCounts ?? [])
        const currentRegion = initialRegionRef.current
        const nextRegion = reconcileRegion(currentRegion, facets.regions)
        if (nextRegion !== currentRegion) {
          setRegion(nextRegion)
          writeStoredRegion(STORAGE_KEYS.shenlunRegion, nextRegion)
        }
      })
      .catch(() => {
        setRegions([])
        setRegionCounts([])
      })
  }, [])

  const activeQuestionType = current
    ? classifyShenlunType(current.category, current.stem)
    : '单一题'
  const currentLimit = current ? extractWordLimit(current.stem) : null
  const hasActivePrompt = Boolean(promptId) && totalVisible > 0

  function handleExtractToDraft(excerpts: string[]): void {
    const { nextContent, changed } = appendExtractedExcerpts(content, excerpts)
    if (changed) updateDraftContent(nextContent)
    if (view !== 'write') setView('write')
  }

  useEffect(() => {
    if (!requestedType) {
      consumedTypeRef.current = ''
      return
    }
    if (evaluating || consumedTypeRef.current === requestedType) return
    consumedTypeRef.current = requestedType
    setShenlunType(requestedType)
  }, [requestedType, evaluating])

  useEffect(() => {
    if (!requestedPromptId) {
      consumedPromptIdRef.current = ''
      return
    }
    if (evaluating || consumedPromptIdRef.current === requestedPromptId) return
    consumedPromptIdRef.current = requestedPromptId
    void flushPendingDraftRef.current(false).then(() => {
      setRegion('')
      clearSearch()
      setShenlunType('')
      setQualityFilter('all')
      setOnlyUnattempted(false)
      setPromptId(requestedPromptId)
    })
  }, [requestedPromptId, evaluating, clearSearch, setQualityFilter])

  useEffect(() => {
    let cancelled = false
    const reqSeq = ++promptsReqSeqRef.current
    setLoadingPrompts(true)
    setError('')
    void invoke<QuestionSummary[]>({
      method: 'vault.listSummary',
      params: {
        subject: 'shenlun',
        type: 'essay',
        limit: 5000,
        region: region || undefined,
        query: activeQuery || undefined
      }
    })
      .then(async (items) => {
        if (cancelled || promptsReqSeqRef.current !== reqSeq) return
        const previous = activePromptIdRef.current
        const nextId = resolveNextPromptIdAfterLoad(items, requestedPromptId, previous)
        if (nextId !== previous) {
          await flushPendingDraftRef.current(false)
          if (cancelled || promptsReqSeqRef.current !== reqSeq) return
        }
        setPrompts(items)
        setAppliedFilter({ region, query: activeQuery })
        if (items.length > 0) {
          setHasAnyPrompts(true)
        } else if (!region && !activeQuery) {
          setHasAnyPrompts(false)
        }
        setPromptId(nextId)
        setLoadingPrompts(false)
      })
      .catch((cause) => {
        if (!cancelled && promptsReqSeqRef.current === reqSeq) {
          setError(cause instanceof Error ? cause.message : '申论题目读取失败')
          setLoadingPrompts(false)
        }
      })
    return () => {
      cancelled = true
    }
  }, [activeQuery, region, requestedPromptId])

  useEffect(() => {
    if (evaluating) return
    if (!visiblePrompts || !visiblePrompts.length) return
    if (!visiblePrompts.some((item) => item.id === promptId)) {
      const nextId = visiblePrompts[0]!.id
      const previousId = promptId
      void flushPendingDraftRef.current(false).then(() => {
        setPromptId((currentId) => (currentId === previousId ? nextId : currentId))
      })
    }
  }, [visiblePrompts, promptId, evaluating])

  useEffect(() => {
    if (!promptId) {
      setCurrentDetail(undefined)
      setContent('')
      setEvaluation(undefined)
      setSelectedHistoryId('')
      setPromptHistory([])
      setExpandedHistoryIds({})
      setLoadedPromptId('')
      return
    }
    let cancelled = false
    const reqSeq = ++detailReqSeqRef.current
    const cachedQuestion = questionCacheRef.current.get(promptId)
    if (cachedQuestion) setCurrentDetail(cachedQuestion)
    setContent('')
    setEvaluation(undefined)
    setSelectedHistoryId('')
    setPromptHistory([])
    setExpandedHistoryIds({})
    void Promise.all([
      cachedQuestion
        ? Promise.resolve(cachedQuestion)
        : invoke<Question | undefined>({
            method: 'vault.question',
            params: { id: promptId }
          }),
      invoke<ConstructedDraft | undefined>({
        method: 'draft.get',
        params: { id: `draft-${promptId}` }
      }),
      invoke<ConstructedAttemptRecord[]>({
        method: 'constructed.history',
        params: { promptId, limit: 50 }
      }).catch(() => [] as ConstructedAttemptRecord[])
    ])
      .then(([questionDetail, draft, history]) => {
        if (cancelled || detailReqSeqRef.current !== reqSeq) return
        if (questionDetail) {
          questionCacheRef.current.set(promptId, questionDetail)
          setCurrentDetail(questionDetail)
        }
        setContent(draft?.content ?? '')
        setPromptHistory(history)
        if (history.length > 0) {
          setEvaluation(history[0]!.evaluation)
          setSelectedHistoryId(history[0]!.id)
        }
        setMaterialTab(resolveInitialMaterialTab(questionDetail))
        setLoadedPromptId(promptId)
      })
      .catch(() => {
        if (!cancelled && detailReqSeqRef.current === reqSeq) setLoadedPromptId(promptId)
      })
    return () => {
      cancelled = true
    }
  }, [promptId])

  useEffect(() => {
    const flushNow = (): void => {
      window.clearTimeout(saveTimer.current)
      if (pendingDraftRef.current) {
        void persistDraftSnapshot(pendingDraftRef.current, false)
      }
    }
    const onBeforeUnload = (event: BeforeUnloadEvent): void => {
      const hasPending = Boolean(pendingDraftRef.current)
      flushNow()
      if (hasPending || evalStreamCancelRef.current) {
        event.preventDefault()
        event.returnValue = ''
      }
    }
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload)
      flushNow()
      evalStreamCancelRef.current?.()
    }
  }, [])

  const onKeyDownRef = useRef<(event: KeyboardEvent) => void>(() => {})
  onKeyDownRef.current = (event: KeyboardEvent): void => {
    if (hasOpenModal()) return
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
      if (!current) return
      event.preventDefault()
      void saveDraft(true)
      return
    }
    if (
      event.altKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !evaluating &&
      !isEditableTarget(event.target)
    ) {
      if (event.key === 'ArrowLeft') {
        event.preventDefault()
        void goAdjacent(-1)
      } else if (event.key === 'ArrowRight') {
        event.preventDefault()
        void goAdjacent(1)
      }
    }
  }

  useEffect(() => {
    const listener = (event: KeyboardEvent): void => onKeyDownRef.current(event)
    window.addEventListener('keydown', listener)
    return () => window.removeEventListener('keydown', listener)
  }, [])

  async function persistDraftSnapshot(
    snapshot: { promptId: string; title: string; content: string },
    showState = false
  ): Promise<boolean> {
    if (showState) setSaving(true)
    try {
      await invoke({
        method: 'draft.save',
        params: {
          id: `draft-${snapshot.promptId}`,
          promptId: snapshot.promptId,
          title: snapshot.title,
          content: snapshot.content
        }
      })
      if (pendingDraftRef.current === snapshot) {
        pendingDraftRef.current = null
      }
      return true
    } catch (cause) {
      if (activePromptIdRef.current === snapshot.promptId) {
        setError(cause instanceof Error ? cause.message : '草稿保存失败')
      }
      return false
    } finally {
      if (showState) setSaving(false)
    }
  }

  async function flushPendingDraft(showState = false): Promise<boolean> {
    window.clearTimeout(saveTimer.current)
    const pending = pendingDraftRef.current
    if (pending) {
      return persistDraftSnapshot(pending, showState)
    }
    if (showState && promptId && current) {
      return persistDraftSnapshot({ promptId, title: current.stem.slice(0, 40), content }, true)
    }
    return false
  }

  function updateDraftContent(nextContent: string): void {
    setContent(nextContent)
    if (!promptId || !current) return
    const snapshot = { promptId, title: current.stem.slice(0, 40), content: nextContent }
    pendingDraftRef.current = snapshot
    window.clearTimeout(saveTimer.current)
    saveTimer.current = window.setTimeout(() => {
      void persistDraftSnapshot(snapshot, false)
    }, 1200)
  }

  async function saveDraft(showState = true): Promise<void> {
    const ok = await flushPendingDraft(showState)
    if (ok && showState) {
      showToast('草稿已保存')
    }
  }

  async function switchPrompt(nextId: string): Promise<void> {
    if (!nextId || nextId === promptId || evaluating) return
    await flushPendingDraft(false)
    setPromptId(nextId)
    if (requestedPromptId) {
      setSearchParams({}, { replace: true })
    }
  }

  async function toggleOnlyUnattempted(): Promise<void> {
    if (evaluating) return
    await flushPendingDraft(false)
    setOnlyUnattempted((value) => !value)
  }

  async function selectQualityFilter(nextFilter: ShenlunQualityFilter): Promise<void> {
    if (evaluating || nextFilter === qualityFilter) return
    await flushPendingDraft(false)
    setQualityFilter(nextFilter)
  }

  async function goAdjacent(delta: -1 | 1): Promise<void> {
    if (!visiblePrompts || currentIndex < 0 || evaluating) return
    const target = visiblePrompts[currentIndex + delta]
    if (target) await switchPrompt(target.id)
  }

  async function evaluate(): Promise<void> {
    if (!current || evaluating) return
    const targetPromptId = current.id
    const targetTitle = current.stem.slice(0, 40)
    const targetContent = content
    const requestId =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `eval-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    setEvaluating(true)
    setStreamEvalRaw('')
    setError('')
    const unsubscribe = subscribeAiStream(requestId, (accumulated) => {
      if (activePromptIdRef.current === targetPromptId) {
        setStreamEvalRaw(accumulated)
      }
    })
    evalStreamCancelRef.current = () => {
      void cancelAiStream(requestId)
    }
    try {
      await flushPendingDraft(false)
      await persistDraftSnapshot(
        { promptId: targetPromptId, title: targetTitle, content: targetContent },
        false
      )
      const result = await invoke<ConstructedEvaluation>({
        method: 'constructed.evaluate',
        params: {
          promptId: targetPromptId,
          title: targetTitle,
          content: targetContent,
          requestId
        }
      })
      const [history] = await Promise.all([
        activePromptIdRef.current === targetPromptId
          ? invoke<ConstructedAttemptRecord[]>({
              method: 'constructed.history',
              params: { promptId: targetPromptId, limit: 50 }
            }).catch(() => [] as ConstructedAttemptRecord[])
          : Promise.resolve(null),
        refreshAllHistory()
      ])
      if (activePromptIdRef.current === targetPromptId) {
        setEvaluation(result)
        setSelectedHistoryId(result.id)
        if (history) setPromptHistory(history)
      }
    } catch (cause) {
      if (activePromptIdRef.current === targetPromptId) {
        const msg = cause instanceof Error ? cause.message : '评估失败'
        if (msg.includes('已停止')) {
          showToast('已停止本次 AI 批改')
        } else {
          setError(msg)
        }
      }
    } finally {
      unsubscribe()
      evalStreamCancelRef.current = null
      setStreamEvalRaw('')
      setEvaluating(false)
    }
  }

  function loadHistoryDraft(record: ConstructedAttemptRecord): void {
    if (evaluating || record.promptId !== promptId) return
    updateDraftContent(record.content)
    setEvaluation(record.evaluation)
    setSelectedHistoryId(record.id)
    setView('write')
  }

  function resetAllFilters(): void {
    setRegion('')
    writeStoredRegion(STORAGE_KEYS.shenlunRegion, '')
    search.clear()
    setShenlunType('')
    setQualityFilter('all')
    setOnlyUnattempted(false)
  }

  const currentQuality = useMemo(() => {
    if (current) {
      return inspectShenlunMaterialQuality(current.material, { explanation: current.explanation })
    }
    if (currentSummary?.materialQuality) {
      return {
        level: currentSummary.materialQuality,
        issues: currentSummary.materialIssues ?? [],
        hasReferenceAnswer: Boolean(currentSummary.hasReferenceAnswer)
      }
    }
    return null
  }, [current, currentSummary])

  if (prompts === undefined)
    return (
      <div className="page">
        <PageHeader title="申论作答" />
        <LoadingState />
      </div>
    )
  if (
    hasAnyPrompts === false &&
    !loadingPrompts &&
    !region &&
    !activeQuery &&
    !appliedFilter.region &&
    !appliedFilter.query
  )
    return (
      <div className="page">
        <PageHeader title="申论作答" />
        <EmptyState
          title="知识库中没有申论主观题"
          description="导入 type: essay 且 subject: shenlun 的 Markdown 题目后即可开始。"
        />
      </div>
    )

  const hasPrev = currentIndex > 0
  const hasNext = currentIndex >= 0 && currentIndex < totalVisible - 1
  const currentStatus = current ? statusByPrompt.get(current.id) : undefined
  const appliedConditionParts = [
    appliedFilter.region ? `地区：${appliedFilter.region}` : '',
    appliedFilter.query ? `关键词：${appliedFilter.query}` : ''
  ].filter(Boolean)

  return (
    <div className="page page-solution">
      <PageHeader
        eyebrow="提升 · 申论作答"
        title="申论作答"
        description="草稿在本机自动保存。未配置 AI 时使用透明的本地规则评分，配置后自动尝试语义评估。"
        actions={
          <>
            <Button
              icon={<FloppyDiskIcon />}
              disabled={saving || !current}
              onClick={() => void saveDraft()}
            >
              {saving ? '保存中' : '保存草稿'}
            </Button>
            {evaluating ? (
              <Button
                appearance="secondary"
                icon={<StopIcon weight="fill" />}
                onClick={() => evalStreamCancelRef.current?.()}
              >
                停止批改
              </Button>
            ) : (
              <Button
                appearance="primary"
                icon={<SparkleIcon />}
                disabled={!current}
                onClick={() => void evaluate()}
              >
                提交评估
              </Button>
            )}
          </>
        }
      />
      {error && <ErrorState message={error} />}
      {evaluating &&
        (() => {
          const streamPreview = extractShenlunStreamPreview(streamEvalRaw)
          return (
            <Section className="shenlun-stream-card">
              <div className="shenlun-stream-head">
                <div className="button-row">
                  <Spinner size="tiny" label="正在评估答案（AI 实时批改）" />
                  {streamPreview.chars > 0 && (
                    <span className="pill">已接收 {streamPreview.chars} 字</span>
                  )}
                  {streamPreview.score !== undefined && (
                    <span className="pill">暂估得分 {streamPreview.score}</span>
                  )}
                </div>
                <Button
                  size="small"
                  appearance="secondary"
                  icon={<StopIcon weight="fill" />}
                  onClick={() => evalStreamCancelRef.current?.()}
                >
                  停止生成
                </Button>
              </div>
              {streamPreview.snippet && (
                <div className="shenlun-stream-preview">
                  <span>{streamPreview.snippet}</span>
                  <span className="ai-stream-cursor" aria-hidden="true" />
                </div>
              )}
            </Section>
          )
        })()}
      <Section>
        <ShenlunFilterBar
          regions={regions}
          regionCounts={regionCounts}
          region={region}
          promptId={promptId}
          promptsCount={prompts.length}
          qualityFilteredCount={qualityFilteredPrompts?.length}
          visiblePrompts={visiblePrompts ?? []}
          statusByPrompt={statusByPrompt}
          search={search}
          shenlunType={shenlunType}
          typeCounts={typeCounts}
          qualityFilter={qualityFilter}
          qualityCounts={qualityCounts}
          evaluating={evaluating}
          onRegionOrPromptChange={(nextRegion, nextPromptId) => {
            if (nextRegion !== region) {
              setRegion(nextRegion)
              writeStoredRegion(STORAGE_KEYS.shenlunRegion, nextRegion)
            }
            if (nextPromptId) void switchPrompt(nextPromptId)
          }}
          onSelectPrompt={(id) => void switchPrompt(id)}
          onSelectType={setShenlunType}
          onSelectQualityFilter={(filter) => void selectQualityFilter(filter)}
        />
        {prompts.length === 0 ? (
          loadingPrompts ? (
            <LoadingState label="正在检索申论题目" />
          ) : (
            <EmptyState
              title="当前筛选下没有匹配的申论题目"
              description={
                appliedConditionParts.length > 0
                  ? `当前条件（${appliedConditionParts.join('，')}）暂无题目，可直接修改上方关键词或清除筛选查看全部申论真题。`
                  : '当前筛选下暂无题目，可清除筛选查看全部申论真题。'
              }
              actionLabel="查看全部题目"
              onAction={resetAllFilters}
            />
          )
        ) : totalVisible === 0 ? (
          (qualityFilteredPrompts?.length ?? 0) === 0 ? (
            <EmptyState
              title={
                qualityFilter === 'verified'
                  ? '当前条件下暂无「精校带解析」题目'
                  : '当前条件下暂无非残缺题目'
              }
              description="可切换回「全部材料」查看该考区或关键词下的全部申论真题。"
              actionLabel="显示全部材料"
              onAction={() => void selectQualityFilter('all')}
            />
          ) : shenlunType && typeCounts[shenlunType] === 0 ? (
            <EmptyState
              title={`当前筛选下暂无「${shenlunType}」`}
              description="可切换其他题型标签，或查看全部题型。"
              actionLabel="查看全部题型"
              onAction={() => setShenlunType('')}
            />
          ) : (
            <EmptyState
              title="当前筛选下已全部做完"
              description="所有匹配题目均已有评估记录，可切换「显示全部题目」继续二刷精进。"
              actionLabel="显示全部题目"
              onAction={() => void toggleOnlyUnattempted()}
            />
          )
        ) : loadedPromptId !== promptId ? (
          <LoadingState label="正在读取题目与草稿" />
        ) : (
          <>
            <ShenlunNavBar
              current={current}
              currentSummary={currentSummary}
              currentQuality={currentQuality}
              currentStatus={currentStatus}
              activeQuestionType={activeQuestionType}
              timerResetKey={promptId}
              timerActive={hasActivePrompt}
              showTimer={showTimer}
              reading={reading}
              officialTypography={officialTypography}
              onlyUnattempted={onlyUnattempted}
              evaluating={evaluating}
              hasPrev={hasPrev}
              hasNext={hasNext}
              currentIndex={currentIndex}
              totalVisible={totalVisible}
              zenMode={zenMode}
              canEdit={Boolean(
                getCapabilities().localVault &&
                !vault?.isBuiltin &&
                !vault?.readOnly &&
                current?.filePath
              )}
              snippetOpen={snippetOpen}
              onToggleTimer={() => setShowTimer((prev) => !prev)}
              onToggleOfficialTypography={() => setOfficialTypography((value) => !value)}
              onToggleOnlyUnattempted={() => void toggleOnlyUnattempted()}
              onToggleZenMode={toggleZenMode}
              onToggleSnippets={() => setSnippetOpen((prev) => !prev)}
              onOpenEdit={() => setEditOpen(true)}
              onGoAdjacent={(delta) => void goAdjacent(delta)}
            />
            <ShenlunWorkspaceColumns
              promptId={promptId}
              current={current}
              currentIndex={currentIndex}
              currentQuality={currentQuality}
              activeQuestionType={activeQuestionType}
              currentLimit={currentLimit}
              officialTypography={officialTypography}
              reading={reading}
              materialTab={materialTab}
              view={view}
              sheetMode={sheetMode}
              content={content}
              promptHistory={promptHistory}
              selectedHistoryId={selectedHistoryId}
              expandedHistoryIds={expandedHistoryIds}
              evaluating={evaluating}
              onMaterialTabChange={setMaterialTab}
              onExtractToDraft={handleExtractToDraft}
              onViewChange={setView}
              onSheetModeChange={setSheetMode}
              onDraftChange={updateDraftContent}
              onSelfCheckSaved={(saved) => {
                setPromptHistory((prev) => [saved, ...prev.filter((item) => item.id !== saved.id)])
                setEvaluation(saved.evaluation)
                setSelectedHistoryId(saved.id)
                void refreshAllHistory()
              }}
              onSelectEvaluation={(record, nextEval) => {
                setEvaluation(nextEval)
                setSelectedHistoryId(record.id)
              }}
              onLoadHistoryDraft={loadHistoryDraft}
              onToggleExpandHistory={(recordId) =>
                setExpandedHistoryIds((prev) => ({
                  ...prev,
                  [recordId]: !prev[recordId]
                }))
              }
            />
          </>
        )}
      </Section>
      {current && evaluation && (
        <ShenlunEvaluationPanel
          evaluation={evaluation}
          evaluating={evaluating}
          onRetryEvaluate={() => void evaluate()}
        />
      )}
      <QuestionEditDialog
        question={current ?? null}
        open={editOpen}
        onClose={() => setEditOpen(false)}
        onSaved={(updated) => {
          questionCacheRef.current.set(updated.id, updated)
          setCurrentDetail(updated)
          setPrompts((prev) => mergeSavedPromptIntoList(prev, updated))
          if (
            typeof materialTab === 'number' &&
            splitShenlunMaterialBlocks(updated.material ?? '').length <= materialTab
          ) {
            setMaterialTab('all')
          }
          void refreshVault()
          showToast('勘误已保存并重新索引')
        }}
      />
      <ShenlunSnippetDrawer
        open={snippetOpen}
        onClose={() => setSnippetOpen(false)}
        onInsert={(text) => {
          if (!current) return
          updateDraftContent(`${content}${content.trim() ? '\n' : ''}${text}`)
          setView('write')
        }}
      />
    </div>
  )
}
