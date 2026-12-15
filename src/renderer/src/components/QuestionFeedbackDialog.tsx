import { useEffect, useState } from 'react'
import {
  Button,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  Field,
  Textarea
} from '@fluentui/react-components'
import type { QuestionFeedbackReason } from '@shared/server-protocol'
import { getTransport } from '../transport'

const FEEDBACK_REASONS: ReadonlyArray<{ value: QuestionFeedbackReason; label: string }> = [
  { value: 'wrong_answer', label: '答案或解析有误' },
  { value: 'typo_or_blank', label: '题干缺字 / 划线异常' },
  { value: 'image_issue', label: '图片模糊 / 加载异常' },
  { value: 'other', label: '其他问题' }
]

export function QuestionFeedbackDialog(props: {
  questionId: string | undefined
  open: boolean
  onClose: () => void
  onSubmitted: () => void
}): React.JSX.Element {
  const [reason, setReason] = useState<QuestionFeedbackReason>('wrong_answer')
  const [detail, setDetail] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    if (props.open) {
      setReason('wrong_answer')
      setDetail('')
      setError('')
    }
  }, [props.open, props.questionId])

  async function handleSubmit(): Promise<void> {
    if (!props.questionId) return
    const client = getTransport().feedback
    if (!client) {
      setError('当前环境不支持在线反馈')
      return
    }
    setSubmitting(true)
    setError('')
    try {
      await client.submitQuestionFeedback({
        questionId: props.questionId,
        reason,
        detail: detail.trim() || undefined
      })
      props.onClose()
      props.onSubmitted()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '提交失败，请稍后重试')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Dialog
      open={props.open}
      onOpenChange={(_, data) => {
        if (!data.open && !submitting) props.onClose()
      }}
    >
      <DialogSurface>
        <DialogBody>
          <DialogTitle>反馈本题问题</DialogTitle>
          <DialogContent>
            <div className="feedback-reason-grid" role="radiogroup" aria-label="问题类型">
              {FEEDBACK_REASONS.map((item) => (
                <button
                  key={item.value}
                  type="button"
                  role="radio"
                  aria-checked={reason === item.value}
                  className={`feedback-reason-chip${reason === item.value ? ' is-selected' : ''}`}
                  onClick={() => setReason(item.value)}
                >
                  {item.label}
                </button>
              ))}
            </div>
            <Field label="补充说明（可选）" style={{ marginTop: 12 }}>
              <Textarea
                rows={3}
                maxLength={500}
                placeholder="例如：正确答案应为 C / 第 2 空缺少下划线…"
                value={detail}
                onChange={(_, data) => setDetail(data.value)}
              />
            </Field>
            {error && (
              <p className="field-error" style={{ display: 'block', marginTop: 8 }}>
                {error}
              </p>
            )}
          </DialogContent>
          <DialogActions>
            <Button appearance="secondary" disabled={submitting} onClick={props.onClose}>
              取消
            </Button>
            <Button
              appearance="primary"
              disabled={submitting || !props.questionId}
              onClick={() => void handleSubmit()}
            >
              {submitting ? '提交中…' : '提交反馈'}
            </Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  )
}
