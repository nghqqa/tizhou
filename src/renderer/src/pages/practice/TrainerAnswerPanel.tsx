import { Button } from '@fluentui/react-components'
import type { AttemptResult, Question } from '@shared/contracts'
import { MarkdownContent } from '../../components/MarkdownContent'
import { RelatedKnowledgeLinks } from '../../components/RelatedKnowledgeLinks'
import { formatMaterialSource } from '../../services/study-helpers'

export const REVIEW_RATING_OPTIONS = [
  { key: 'forgot', label: '1 重来 · 1天', testId: 'trainer-rate-forgot' },
  { key: 'hard', label: '2 困难 · 短期', testId: 'trainer-rate-hard' },
  { key: 'normal', label: '3 掌握 · 推进', testId: 'trainer-rate-normal' },
  { key: 'easy', label: '4 秒杀 · 跃阶', testId: 'trainer-rate-easy' }
] as const

export type ReviewRatingKey = (typeof REVIEW_RATING_OPTIONS)[number]['key']

export function TrainerAnswerPanel(props: {
  current: Question
  result: AttemptResult
  review: boolean
  mobile: boolean
  uncertain: boolean
  reviewFeedback: ReviewRatingKey
  enqueued: boolean
  onRateReview: (feedback: ReviewRatingKey) => void
  onEnqueueUncertain: (questionId: string) => void
  onOpenShenlun?: (questionId: string) => void
}): React.JSX.Element {
  const {
    current,
    result,
    review,
    mobile,
    uncertain,
    reviewFeedback,
    enqueued,
    onRateReview,
    onEnqueueUncertain,
    onOpenShenlun
  } = props
  const isSubjective = current.type === 'essay' || current.subject === 'shenlun'

  return (
    <div className="answer-panel">
      <h3 className={isSubjective || result.correct ? 'positive' : 'negative'}>
        {isSubjective
          ? '已保存作答草稿（主观题不计入客观错题）'
          : result.correct
            ? '回答正确'
            : '回答错误'}
      </h3>
      {isSubjective && onOpenShenlun && (
        <div className="button-row" style={{ marginBottom: 8 }}>
          <Button size="small" appearance="primary" onClick={() => onOpenShenlun(current.id)}>
            前往申论专页对照要点 / AI 批改
          </Button>
        </div>
      )}
      {!isSubjective && <p>参考答案：{result.expected.join('、')}</p>}
      <MarkdownContent content={result.explanation} sourceFilePath={current.filePath} />
      {result.nextReviewAt && (
        <p className="muted">
          已按艾宾浩斯阶梯安排复习：
          {result.intervalDays ? `${result.intervalDays} 天后再次巩固` : '已入待复习队列'}。
        </p>
      )}
      {result.mastered && <p className="positive">稳定答对，已标记为掌握。</p>}
      {review && result.correct && !mobile && (
        <div className="review-rate-bar">
          <span className="muted">对照解析评估记忆掌握度（快捷键 1–4）：</span>
          <div className="button-row">
            {REVIEW_RATING_OPTIONS.map((btn) => (
              <Button
                key={btn.key}
                size="small"
                appearance={reviewFeedback === btn.key ? 'primary' : 'secondary'}
                onClick={() => onRateReview(btn.key)}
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
            disabled={enqueued}
            onClick={() => onEnqueueUncertain(current.id)}
          >
            {enqueued ? '已加入明日复习队列' : '标有不确定且已答对 · 加入明日间隔复习'}
          </Button>
        </div>
      )}
      <RelatedKnowledgeLinks question={current} />
      {mobile && (
        <p className="muted q-source">
          来源：{formatMaterialSource(current.source)}
          {current.paper ? ` · ${current.paper}` : ''}
        </p>
      )}
    </div>
  )
}
