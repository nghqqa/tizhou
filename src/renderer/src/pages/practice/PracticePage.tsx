import { useSearchParams } from 'react-router-dom'
import type { PracticeSelection } from '@shared/contracts'
import { isShenlunCategoryName } from '@shared/study-constants'
import { PageHeader } from '../../components/ui'
import { useMobileShell } from '../../hooks/useShellMode'
import type { TrainerInitial } from './constants'
import { Trainer } from './Trainer'

export function PracticePage(): React.JSX.Element {
  const [searchParams] = useSearchParams()
  const mobile = useMobileShell()
  const recommended = searchParams.get('recommended')
  const mode = searchParams.get('mode') as PracticeSelection['mode'] | null
  const rawCount = Number(searchParams.get('count'))
  const count =
    Number.isFinite(rawCount) && rawCount > 0 ? Math.min(100, Math.round(rawCount)) : undefined
  const category = searchParams.get('category') ?? undefined
  const onlyWrong = searchParams.get('onlyWrong') === '1'
  const onlyFavorite = searchParams.get('onlyFavorite') === '1'
  const onlyUnattempted = searchParams.get('onlyUnattempted') === '1'
  const wrongCause = searchParams.get('wrongCause')?.trim() || undefined
  const rawMinWrongCount = Number(searchParams.get('minWrongCount'))
  const minWrongCount =
    Number.isFinite(rawMinWrongCount) && rawMinWrongCount > 0
      ? Math.round(rawMinWrongCount)
      : undefined
  const query = searchParams.get('query')?.trim() || undefined
  const questionId = searchParams.get('questionId') ?? undefined
  const resumeActive = searchParams.get('resumeActive') === '1'
  const subjectParam = searchParams.get('subject')
  const subject =
    subjectParam === 'xingce' || subjectParam === 'shenlun' || subjectParam === 'common'
      ? subjectParam === 'common'
        ? ''
        : subjectParam
      : undefined
  const inferredSubject =
    subject ??
    (onlyWrong || onlyFavorite || wrongCause || minWrongCount
      ? ''
      : category && isShenlunCategoryName(category)
        ? 'shenlun'
        : 'xingce')
  const initial: TrainerInitial | undefined =
    mode ||
    count ||
    category ||
    onlyWrong ||
    onlyFavorite ||
    onlyUnattempted ||
    wrongCause ||
    minWrongCount ||
    query ||
    questionId ||
    resumeActive ||
    subject !== undefined
      ? {
          mode: mode ?? undefined,
          count,
          category,
          onlyWrong: onlyWrong || Boolean(wrongCause || minWrongCount),
          onlyFavorite,
          onlyUnattempted,
          wrongCause,
          minWrongCount,
          query,
          questionId,
          resumeActive,
          feedbackMode: 'immediate',
          subject: inferredSubject
        }
      : undefined
  const trainerKey = searchParams.toString() || 'default'
  return (
    <div className="page">
      <PageHeader
        eyebrow="训练 · 专项练习"
        title="专项练习"
        // 手机上没有分栏对照与键盘选项：描述不说用不上的功能
        description={
          mobile
            ? '支持会话恢复与自适应选题，进度自动保存。'
            : '支持会话恢复、内容快照、分栏材料对照、速查卡、键盘选项和自适应选题。'
        }
      />
      {recommended && (
        <div className="answer-panel" style={{ marginBottom: 14 }}>
          <p className="positive" style={{ margin: 0 }}>
            ✓ 已根据你的薄弱模块生成训练建议：{recommended}
            {count ? ` · ${count} 题` : ''}。你可以直接开始，也可以调整下方配置。
          </p>
        </div>
      )}
      <Trainer key={trainerKey} initial={initial} />
    </div>
  )
}
