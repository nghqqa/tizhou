import { useEffect, useRef, useState } from 'react'
import { Button } from '@fluentui/react-components'
import { BellRingingIcon, ClockIcon } from '@phosphor-icons/react'
import type { ExamSession } from '@shared/contracts'
import { remainingSeconds } from './shared'

export function ExamCountdownBadge(props: {
  exam: ExamSession
  compact: boolean
  onExpire: () => void
}): React.JSX.Element {
  const { exam, compact, onExpire } = props
  const { id: examId, startedAt, durationMinutes } = exam
  const onExpireRef = useRef(onExpire)
  onExpireRef.current = onExpire
  const expiredExamIdRef = useRef<string | null>(null)
  const [seconds, setSeconds] = useState(() => remainingSeconds({ startedAt, durationMinutes }))
  useEffect(() => {
    let timer: number | undefined
    const sync = (): void => {
      const rem = remainingSeconds({ startedAt, durationMinutes })
      setSeconds(rem)
      if (rem === 0 && expiredExamIdRef.current !== examId) {
        expiredExamIdRef.current = examId
        if (timer !== undefined) {
          window.clearInterval(timer)
          timer = undefined
        }
        onExpireRef.current()
      }
    }
    sync()
    if (expiredExamIdRef.current !== examId) {
      timer = window.setInterval(sync, 1000)
    }
    return () => {
      if (timer !== undefined) window.clearInterval(timer)
    }
  }, [examId, startedAt, durationMinutes])
  const timeText = `${String(Math.floor(seconds / 3600)).padStart(2, '0')}:${String(Math.floor((seconds % 3600) / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`
  if (compact) {
    return (
      <span
        className={`q-topbar-timer is-static${seconds < 300 ? ' is-danger' : ''}`}
        role="timer"
        aria-label={`剩余时间 ${timeText}`}
      >
        <ClockIcon size={13} aria-hidden />
        {timeText}
      </span>
    )
  }
  return (
    <span className={`pill ${seconds < 300 ? 'negative' : ''}`}>
      <ClockIcon /> {timeText}
    </span>
  )
}

function useLiveModuleSpentSeconds(
  savedSeconds: number,
  anchorRef: React.MutableRefObject<{ questionId: string; enteredAt: number } | null>,
  questionId: string
): number {
  const [spent, setSpent] = useState(() => {
    const delta =
      anchorRef.current?.questionId === questionId
        ? Math.max(0, Math.round((Date.now() - anchorRef.current.enteredAt) / 1000))
        : 0
    return savedSeconds + delta
  })
  useEffect(() => {
    const compute = (): number => {
      const delta =
        anchorRef.current?.questionId === questionId
          ? Math.max(0, Math.round((Date.now() - anchorRef.current.enteredAt) / 1000))
          : 0
      return savedSeconds + delta
    }
    setSpent(compute())
    const timer = window.setInterval(() => setSpent(compute()), 5000)
    return () => window.clearInterval(timer)
  }, [anchorRef, savedSeconds, questionId])
  return spent
}

export function ExamModulePacePill(props: {
  moduleName: string
  savedSeconds: number
  suggestedSeconds: number
  anchorRef: React.MutableRefObject<{ questionId: string; enteredAt: number } | null>
  questionId: string
}): React.JSX.Element {
  const spent = useLiveModuleSpentSeconds(props.savedSeconds, props.anchorRef, props.questionId)
  const overtime = spent > props.suggestedSeconds
  return (
    <span
      className={`pill ${overtime ? 'warning' : ''}`}
      title={`「${props.moduleName}」建议配速约 ${Math.round(props.suggestedSeconds / 60)} 分钟`}
    >
      {props.moduleName} {Math.floor(spent / 60)}/{Math.round(props.suggestedSeconds / 60)}分
    </span>
  )
}

export function ExamModulePaceNote(props: {
  moduleName: string
  savedSeconds: number
  suggestedSeconds: number
  anchorRef: React.MutableRefObject<{ questionId: string; enteredAt: number } | null>
  questionId: string
}): React.JSX.Element {
  const spent = useLiveModuleSpentSeconds(props.savedSeconds, props.anchorRef, props.questionId)
  const overtime = spent > props.suggestedSeconds
  return (
    <p className="q-more-note">
      当前模块「{props.moduleName}」已用 {Math.floor(spent / 60)} /{' '}
      {Math.round(props.suggestedSeconds / 60)} 分钟
      {overtime ? '，已超出建议配速' : ''}
    </p>
  )
}

export function ExamLastFiveMinutesAlert(props: {
  exam: ExamSession
  unansweredCount: number
  uncertainCount: number
  firstUnansweredIdx: number
  firstUncertainIdx: number
  onJump: (targetIdx: number) => void
  onDismiss: () => void
}): React.JSX.Element | null {
  const { exam } = props
  const { id: examId, startedAt, durationMinutes } = exam
  const [remMinutes, setRemMinutes] = useState(() => {
    const rem = remainingSeconds({ startedAt, durationMinutes })
    return rem > 0 && rem <= 300 ? Math.ceil(rem / 60) : 0
  })
  useEffect(() => {
    const sync = (): void => {
      const rem = remainingSeconds({ startedAt, durationMinutes })
      setRemMinutes(rem > 0 && rem <= 300 ? Math.ceil(rem / 60) : 0)
    }
    sync()
    const timer = window.setInterval(sync, 5000)
    return () => window.clearInterval(timer)
  }, [examId, startedAt, durationMinutes])
  if (remMinutes <= 0) return null
  return (
    <div className="exam-card-alert" role="status" aria-live="polite">
      <div className="exam-card-alert-copy">
        <BellRingingIcon size={16} />
        <span>
          <strong>考前最后 5 分钟虚拟涂卡检查：</strong>
          还剩 {remMinutes} 分钟，当前仍有 <strong>{props.unansweredCount}</strong> 道未答题
          {props.uncertainCount > 0 ? `、${props.uncertainCount} 道待查题` : ''}
          ，建议立即收手填补空白选项。
        </span>
      </div>
      <div className="exam-card-alert-actions">
        {props.firstUnansweredIdx >= 0 && (
          <Button
            size="small"
            appearance="primary"
            onClick={() => props.onJump(props.firstUnansweredIdx)}
          >
            跳到首个未答
          </Button>
        )}
        {props.firstUncertainIdx >= 0 && (
          <Button
            size="small"
            appearance="secondary"
            onClick={() => props.onJump(props.firstUncertainIdx)}
          >
            检查待查题
          </Button>
        )}
        <Button size="small" appearance="subtle" onClick={props.onDismiss}>
          知道了
        </Button>
      </div>
    </div>
  )
}
