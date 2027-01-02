// 离线练习：用本地缓存的题包作答，本地判题；每条作答带幂等键记入待同步队列，联网后回传
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Button } from '@fluentui/react-components'
import { ArrowLeftIcon } from '@phosphor-icons/react'
import type { OfflinePack } from '@shared/server-protocol'
import type { Question } from '@shared/contracts'
import { isAnswerCorrect } from '@shared/study-constants'
import { invoke } from '../../api'
import { LoadingState } from '../../components/ui'
import { MarkdownContent } from '../../components/MarkdownContent'
import { QuestionOptionList } from '../../components/QuestionOptionList'
import { QuestionTopBar } from '../../components/QuestionTopBar'
import {
  readLocalStorageJson,
  removeLocalStorage,
  writeLocalStorageJson
} from '../../hooks/useLocalStorageState'
import { useMobileShell } from '../../hooks/useShellMode'
import {
  getSharedNetworkBridge,
  registerBackCloseHandler,
  triggerHaptic
} from '../../platform/capacitor-bridge'
import { useOnlineStatus } from '../../services/online-status'
import { useAppStore } from '../../store'
import { getCapabilities } from '../../transport'
import { getOfflineStore } from '../../services/offline-store-client'
import {
  commitOfflinePracticeAttempt,
  type OfflinePracticeOutcome as Outcome,
  type OfflineProgressSnapshot
} from '../../services/offline-practice'
import { STORAGE_KEYS } from '../../services/storage-keys'

const OFFLINE_PROGRESS_PREFIX = STORAGE_KEYS.offlineProgressPrefix

function offlineProgressKey(packId: string): string {
  return `${OFFLINE_PROGRESS_PREFIX}${packId}`
}

function readOfflineProgress(
  packId: string,
  questionCount: number
): OfflineProgressSnapshot | null {
  if (questionCount <= 0) return null
  const saved = readLocalStorageJson<Partial<OfflineProgressSnapshot> | null>(
    offlineProgressKey(packId),
    null
  )
  if (!saved || typeof saved !== 'object') return null
  const rawIndex =
    typeof saved.index === 'number' && Number.isFinite(saved.index) ? Math.floor(saved.index) : 0
  const rawOutcomes = Array.isArray(saved.outcomes)
    ? saved.outcomes.filter(
        (item): item is Outcome =>
          Boolean(item) && typeof item.questionId === 'string' && typeof item.correct === 'boolean'
      )
    : []
  if (rawIndex < 0 || rawIndex >= questionCount) return null
  if (rawIndex === 0 && rawOutcomes.length === 0) return null
  return {
    index: rawIndex,
    outcomes: rawOutcomes,
    updatedAt: typeof saved.updatedAt === 'number' ? saved.updatedAt : Date.now()
  }
}

function makeMutationId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function')
    return crypto.randomUUID()
  return `offline-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}

export function OfflinePractice(props: {
  pack: OfflinePack
  onExit: () => void
}): React.JSX.Element {
  const { pack, onExit } = props
  const showToast = useAppStore((state) => state.showToast)
  // 申论这类没有选项的题无法在本地判分：离线练习只做客观题
  const questions = useMemo(
    () => pack.questions.filter((question) => question.options.length > 0),
    [pack]
  )
  const storageKey = offlineProgressKey(pack.packId)
  const initialProgress = useMemo(
    () => readOfflineProgress(pack.packId, questions.length),
    [pack.packId, questions.length]
  )
  const [index, setIndex] = useState(() => initialProgress?.index ?? 0)
  const [selected, setSelected] = useState<string[]>([])
  const [revealed, setRevealed] = useState(false)
  const [outcomes, setOutcomes] = useState<Outcome[]>(() => initialProgress?.outcomes ?? [])
  const [resumedNotice, setResumedNotice] = useState(() => Boolean(initialProgress))
  const [finished, setFinished] = useState(false)
  const [recording, setRecording] = useState(false)
  const [submitError, setSubmitError] = useState('')
  // 题包里的图要先从 IndexedDB 读回内存，题目里的图片地址才解析得到本地缓存；读回前不渲染题目
  const [assetsReady, setAssetsReady] = useState(() => getOfflineStore() === undefined)
  const mobile = useMobileShell()
  const online = useOnlineStatus()
  const shownAt = useRef(Date.now())
  const pendingMutationIdRef = useRef<string | null>(null)
  const sessionGenerationRef = useRef(0)

  useEffect(() => {
    sessionGenerationRef.current += 1
    pendingMutationIdRef.current = null
    const saved = readOfflineProgress(pack.packId, questions.length)
    setIndex(saved?.index ?? 0)
    setOutcomes(saved?.outcomes ?? [])
    setResumedNotice(Boolean(saved))
    setSelected([])
    setRevealed(false)
    setFinished(false)
    setSubmitError('')
    shownAt.current = Date.now()
  }, [pack.packId, questions.length])

  useEffect(() => {
    return () => {
      sessionGenerationRef.current += 1
    }
  }, [])

  const restartPack = useCallback((): void => {
    sessionGenerationRef.current += 1
    pendingMutationIdRef.current = null
    removeLocalStorage(storageKey)
    setIndex(0)
    setOutcomes([])
    setSelected([])
    setRevealed(false)
    setFinished(false)
    setResumedNotice(false)
    setSubmitError('')
    shownAt.current = Date.now()
    showToast('已重置本包练习进度，从第 1 题重新开始')
  }, [storageKey, showToast])

  useEffect(() => {
    return registerBackCloseHandler(() => {
      onExit()
      return true
    })
  }, [onExit])

  useEffect(() => {
    const store = getOfflineStore()
    if (!store) {
      setAssetsReady(true)
      return
    }
    let cancelled = false
    void store.assetsRestored.then(() => {
      if (!cancelled) setAssetsReady(true)
    })
    return () => {
      cancelled = true
    }
  }, [])

  const question: Question | undefined = questions[index]

  const showQuestion = useCallback(
    (nextIndex: number): void => {
      if (nextIndex >= questions.length) {
        removeLocalStorage(storageKey)
        setResumedNotice(false)
        setFinished(true)
        return
      }
      shownAt.current = Date.now()
      pendingMutationIdRef.current = null
      setIndex(nextIndex)
      setSelected([])
      setRevealed(false)
      setSubmitError('')
      writeLocalStorageJson(storageKey, {
        index: nextIndex,
        outcomes,
        updatedAt: Date.now()
      })
    },
    [outcomes, questions.length, storageKey]
  )

  async function submit(): Promise<void> {
    if (!question || revealed || recording) return
    const generation = sessionGenerationRef.current
    const hapticsEnabled = useAppStore.getState().data?.settings.hapticsEnabled ?? true
    void triggerHaptic('submit', hapticsEnabled)
    const correct = isAnswerCorrect(question.answer, selected, { requireNonEmpty: true })
    const durationSeconds = Math.max(1, Math.round((Date.now() - shownAt.current) / 1000))
    const clientMutationId = pendingMutationIdRef.current ?? makeMutationId()
    pendingMutationIdRef.current = clientMutationId
    setRecording(true)
    setSubmitError('')
    try {
      const attempt = {
        questionId: question.id,
        answer: selected,
        durationSeconds,
        mode: 'practice' as const,
        clientMutationId
      }
      const nextOutcomes = await commitOfflinePracticeAttempt({
        attempt,
        index,
        questionCount: questions.length,
        outcomes,
        correct,
        persistAttempt: async (payload) => {
          const store = getOfflineStore()
          // 有离线存储就入队（由它决定立刻回传还是等联网）；没有存储且在线时直接提交
          if (store) await store.enqueueAttempt(payload)
          else if (getSharedNetworkBridge().isOnline())
            await invoke({ method: 'attempt.submit', params: payload })
          else throw new Error('当前浏览器不支持离线存储，断网时无法记录作答')
        },
        saveProgress: (snapshot) => {
          if (sessionGenerationRef.current === generation) {
            writeLocalStorageJson(storageKey, snapshot)
          }
        },
        clearProgress: () => {
          if (sessionGenerationRef.current === generation) {
            removeLocalStorage(storageKey)
          }
        }
      })
      if (sessionGenerationRef.current !== generation) return
      pendingMutationIdRef.current = null
      setOutcomes(nextOutcomes)
      setRevealed(true)
    } catch (cause) {
      if (sessionGenerationRef.current !== generation) return
      const message = cause instanceof Error ? cause.message : '这条作答没能记录，请重试'
      setSubmitError(message)
      showToast(message)
    } finally {
      if (sessionGenerationRef.current === generation) setRecording(false)
    }
  }

  if (questions.length === 0)
    return (
      <div className="answer-panel">
        <p>这个题包里没有可以判分的客观题。</p>
        <Button type="button" icon={<ArrowLeftIcon />} onClick={onExit}>
          返回题包列表
        </Button>
      </div>
    )

  if (finished) {
    const correct = outcomes.filter((outcome) => outcome.correct).length
    const pending = getOfflineStore()?.snapshot.pendingCount ?? 0
    return (
      <div className="answer-panel" role="status">
        <h3>本轮完成</h3>
        <p>
          共 {outcomes.length} 题，答对 {correct} 题
          {outcomes.length > 0 ? `，正确率 ${Math.round((correct / outcomes.length) * 100)}%` : ''}
          。
        </p>
        <p className="account-hint">
          {pending > 0
            ? `还有 ${pending} 条作答等待同步，联网后会自动回传，不会重复记录。`
            : '作答记录已同步到你的学习数据。'}
        </p>
        <Button type="button" appearance="primary" icon={<ArrowLeftIcon />} onClick={onExit}>
          返回题包列表
        </Button>
      </div>
    )
  }

  if (!assetsReady) return <LoadingState label="正在载入题包里的图片" />

  const typeLabel =
    question?.type === 'multiple'
      ? '多选题'
      : question?.type === 'judge'
        ? '判断题'
        : question?.type === 'essay'
          ? '主观题'
          : '单选题'

  return (
    <div className="offline-practice" data-testid="offline-practice">
      {mobile ? (
        // 手机做题态：与在线刷题同款的单行吸顶栏，作答按钮在贴底操作栏
        <QuestionTopBar
          title="离线练习"
          backLabel="退出练习"
          onBack={onExit}
          position={`${index + 1} / ${questions.length}`}
          progress={index / questions.length}
          testId="offline-topbar"
        />
      ) : (
        <div className="offline-practice-progress">
          <Button
            type="button"
            appearance="subtle"
            size="small"
            icon={<ArrowLeftIcon />}
            onClick={onExit}
          >
            退出练习
          </Button>
          <progress value={index} max={questions.length} aria-label="练习进度" />
          <span>
            第 {index + 1} / {questions.length} 题
          </span>
          {(index > 0 || outcomes.length > 0) && (
            <Button type="button" appearance="subtle" size="small" onClick={restartPack}>
              从头重刷
            </Button>
          )}
        </div>
      )}
      {resumedNotice && (
        <div
          className="answer-panel"
          role="status"
          style={{
            marginBottom: 12,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
            flexWrap: 'wrap'
          }}
        >
          <span>
            已恢复上次离线进度（已答 {outcomes.length} 题，继续第 {index + 1} / {questions.length}{' '}
            题）。
          </span>
          <div className="button-row">
            <Button type="button" size="small" appearance="secondary" onClick={restartPack}>
              从头重刷
            </Button>
            <Button
              type="button"
              size="small"
              appearance="subtle"
              onClick={() => setResumedNotice(false)}
            >
              知道了
            </Button>
          </div>
        </div>
      )}
      {question && (
        <>
          {mobile && (
            <div className="q-meta">
              <span className="q-meta-text">
                {[typeLabel, question.category].filter(Boolean).join(' · ')}
              </span>
            </div>
          )}
          {question.material && (
            <MarkdownContent
              className="question-material"
              content={question.material}
              sourceFilePath={question.filePath}
            />
          )}
          <MarkdownContent
            className="question-stem"
            content={question.stem}
            sourceFilePath={question.filePath}
          />
          <QuestionOptionList
            options={question.options}
            selected={selected}
            sourceFilePath={question.filePath}
            correctKeys={revealed ? question.answer : undefined}
            disabled={revealed || recording}
            testIdPrefix="offline-option"
            onSelect={(key) => {
              pendingMutationIdRef.current = null
              setSubmitError('')
              setSelected((current) =>
                question.type === 'multiple'
                  ? current.includes(key)
                    ? current.filter((item) => item !== key)
                    : [...current, key]
                  : [key]
              )
            }}
          />
          {submitError && !revealed && (
            <p className="warning" role="alert" style={{ marginTop: 10 }}>
              {submitError}（可点击下方按钮重试）
            </p>
          )}
          {!mobile && (
            <div className="button-row" style={{ marginTop: 16 }}>
              {!revealed ? (
                <Button
                  type="button"
                  appearance="primary"
                  disabled={selected.length === 0 || recording}
                  onClick={() => void submit()}
                >
                  提交答案
                </Button>
              ) : (
                <Button
                  type="button"
                  appearance="primary"
                  disabled={recording}
                  onClick={() => showQuestion(index + 1)}
                >
                  {index + 1 >= questions.length ? '完成练习' : '下一题'}
                </Button>
              )}
            </div>
          )}
          {revealed && (
            <div className="answer-panel" role="status">
              <p className={isAnswerCorrect(question.answer, selected) ? 'positive' : 'warning'}>
                {isAnswerCorrect(question.answer, selected) ? '回答正确。' : '回答有误。'}
                {' 正确答案：'}
                {question.answer.join('、')}
              </p>
              {question.explanation && (
                <MarkdownContent
                  content={question.explanation}
                  sourceFilePath={question.filePath}
                />
              )}
            </div>
          )}
        </>
      )}
      {getCapabilities().offlinePacks && !online && (
        <p className="account-hint">当前处于离线状态：作答已记在本机，联网后自动同步。</p>
      )}
      {mobile && (
        <div className="actionbar" data-testid="offline-actionbar">
          <div className="actionbar-inner">
            {!revealed ? (
              <Button
                type="button"
                appearance="primary"
                className="actionbar-grow"
                disabled={selected.length === 0 || recording}
                onClick={() => void submit()}
              >
                提交答案
              </Button>
            ) : (
              <Button
                type="button"
                appearance="primary"
                className="actionbar-grow"
                disabled={recording}
                onClick={() => showQuestion(index + 1)}
              >
                {index + 1 >= questions.length ? '完成练习' : '下一题'}
              </Button>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
