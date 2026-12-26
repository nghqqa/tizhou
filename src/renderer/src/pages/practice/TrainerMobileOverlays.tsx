import { Button } from '@fluentui/react-components'
import { ArrowLeftIcon, CheckIcon, SkipForwardIcon, SquaresFourIcon } from '@phosphor-icons/react'
import type { AttemptResult, PracticeSession, Question } from '@shared/contracts'
import { BottomSheet } from '../../components/BottomSheet'
import { QuestionNavigatorGrid } from '../../components/QuestionNavigatorGrid'
import type { SessionResult } from './constants'
import { REVIEW_RATING_OPTIONS, type ReviewRatingKey } from './TrainerAnswerPanel'

export function TrainerMobileOverlays(props: {
  questions: Question[]
  index: number
  session?: PracticeSession
  sessionResults: SessionResult[]
  answeredMap: Map<string, SessionResult>
  feedbackMode: 'immediate' | 'summary'
  loading: boolean
  locked: boolean
  review: boolean
  result?: AttemptResult
  reviewFeedback: ReviewRatingKey
  sheetOpen: boolean
  onSheetOpenChange: (open: boolean) => void
  onRateReview: (feedback: ReviewRatingKey) => void
  onJumpTo: (questionIndex: number) => void
  onSubmit: () => void
  onNext: () => void
}): React.JSX.Element {
  const {
    questions,
    index,
    session,
    sessionResults,
    answeredMap,
    feedbackMode,
    loading,
    locked,
    review,
    result,
    reviewFeedback,
    sheetOpen,
    onSheetOpenChange,
    onRateReview,
    onJumpTo,
    onSubmit,
    onNext
  } = props

  return (
    <>
      {/* 移动端贴底操作栏：上一题 / 题卡抽屉 / 主操作（提交或下一题），错题复习答对时上方多一行 SM-2 评分 */}
      <div className="actionbar" data-testid="trainer-actionbar">
        <div className="actionbar-inner">
          {review && result?.correct && (
            <div className="actionbar-rates">
              {REVIEW_RATING_OPTIONS.map((btn) => (
                <Button
                  key={btn.key}
                  data-testid={btn.testId}
                  appearance={reviewFeedback === btn.key ? 'primary' : 'secondary'}
                  onClick={() => onRateReview(btn.key)}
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
            onClick={() => onJumpTo(index - 1)}
          >
            上一题
          </Button>
          <Button
            data-testid="trainer-sheet"
            appearance="secondary"
            icon={<SquaresFourIcon />}
            onClick={() => onSheetOpenChange(true)}
          >
            题卡
          </Button>
          {locked ? (
            <Button
              data-testid="trainer-primary"
              className="actionbar-grow"
              appearance="primary"
              icon={<SkipForwardIcon />}
              onClick={onNext}
            >
              {index + 1 >= questions.length ? '完成本组' : '下一题'}
            </Button>
          ) : (
            <Button
              data-testid="trainer-primary"
              className="actionbar-grow"
              appearance="primary"
              icon={<CheckIcon />}
              onClick={onSubmit}
              disabled={loading}
            >
              提交答案
            </Button>
          )}
        </div>
      </div>
      <BottomSheet
        open={sheetOpen}
        onClose={() => onSheetOpenChange(false)}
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
            onSheetOpenChange(false)
            onJumpTo(questionIndex)
          }}
        />
      </BottomSheet>
    </>
  )
}
