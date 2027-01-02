import { Button, Textarea } from '@fluentui/react-components'
import {
  ArrowLeftIcon,
  BookmarkSimpleIcon,
  CheckIcon,
  FlagIcon,
  SkipForwardIcon,
  WarningCircleIcon
} from '@phosphor-icons/react'
import type { AttemptResult, Question, VaultInfo } from '@shared/contracts'
import { HighlightableMaterial, type HighlightColor } from '../../components/HighlightableMaterial'
import { MarkdownContent } from '../../components/MarkdownContent'
import { MobileMaterialSheet } from '../../components/MobileMaterialSheet'
import { QuestionOptionList } from '../../components/QuestionOptionList'
import type { useReadingTypography } from '../../components/ReadingTypographyControl'
import { ErrorState, Section } from '../../components/ui'
import { STORAGE_KEYS } from '../../services/storage-keys'
import { getCapabilities, getTransport } from '../../transport'
import type { SessionResult } from './constants'
import { FormulaCheatCard } from './FormulaCheatCard'
import { TrainerAnswerPanel } from './TrainerAnswerPanel'
import { TrainerDesktopHeader } from './TrainerHeader'
import type { ReviewFeedback } from './trainer-session-state'

type ReadingTypographyState = ReturnType<typeof useReadingTypography>

export interface TrainerQuestionWorkspaceProps {
  review: boolean
  mobile: boolean
  index: number
  questions: Question[]
  current: Question
  typeLabel: string
  error: string
  loading: boolean
  locked: boolean
  uncertain: boolean
  favorite: boolean
  rapidAdvancePending: boolean
  startedAtRef: React.MutableRefObject<number>
  timerResetKey: number
  showTimer: boolean
  materialSplit: boolean
  materialOpen: boolean
  rapidMode: boolean
  formulaCardAvailable: boolean
  showFormulaCard: boolean
  showScratchpad: boolean
  canEditQuestion: boolean
  vault?: VaultInfo
  zenMode: boolean
  brushOn: boolean
  highlightColor: HighlightColor
  reading: ReadingTypographyState
  siblingIndices: number[]
  sharedMaterialKey: string
  answeredMap: Map<string, SessionResult>
  selected: string[]
  essayAnswer: string
  currentEliminated: string[]
  result?: AttemptResult
  reviewFeedback: ReviewFeedback
  enqueued: boolean
  onToggleTimer: () => void
  onExit: () => void
  onToggleMaterialSplit: () => void
  onMaterialOpenChange: (open: boolean) => void
  onToggleRapidMode: () => void
  onToggleFormulaCard: () => void
  onToggleScratchpad: () => void
  onOpenEdit: () => void
  onOpenFeedback: () => void
  onToggleZenMode: () => void
  onJumpTo: (questionIndex: number) => void
  onOpenShenlun: (questionId: string) => void
  onEssayAnswerChange: (value: string) => void
  onChooseOption: (key: string) => void
  onToggleEliminate: (key: string, event: React.MouseEvent) => void
  onRateReview: (feedback: ReviewFeedback) => void
  onEnqueueUncertain: (questionId: string) => void
  onToggleFavorite: () => void
  onToggleUncertain: () => void
  onSubmit: () => void
  onNext: () => void
}

export function TrainerQuestionWorkspace({
  review,
  mobile,
  index,
  questions,
  current,
  typeLabel,
  error,
  loading,
  locked,
  uncertain,
  favorite,
  rapidAdvancePending,
  startedAtRef,
  timerResetKey,
  showTimer,
  materialSplit,
  materialOpen,
  rapidMode,
  formulaCardAvailable,
  showFormulaCard,
  showScratchpad,
  canEditQuestion,
  vault,
  zenMode,
  brushOn,
  highlightColor,
  reading,
  siblingIndices,
  sharedMaterialKey,
  answeredMap,
  selected,
  essayAnswer,
  currentEliminated,
  result,
  reviewFeedback,
  enqueued,
  onToggleTimer,
  onExit,
  onToggleMaterialSplit,
  onMaterialOpenChange,
  onToggleRapidMode,
  onToggleFormulaCard,
  onToggleScratchpad,
  onOpenEdit,
  onOpenFeedback,
  onToggleZenMode,
  onJumpTo,
  onOpenShenlun,
  onEssayAnswerChange,
  onChooseOption,
  onToggleEliminate,
  onRateReview,
  onEnqueueUncertain,
  onToggleFavorite,
  onToggleUncertain,
  onSubmit,
  onNext
}: TrainerQuestionWorkspaceProps): React.JSX.Element {
  // 移动端长材料改走 MobileMaterialSheet 抽屉，不做左右分栏
  const useSplit = Boolean(current.material && materialSplit) && !mobile

  const siblingTabButtons = siblingIndices.map((qIdx, order) => {
    const sib = questions[qIdx]!
    const sibRec = answeredMap.get(sib.id)
    return (
      <button
        key={sib.id}
        type="button"
        disabled={loading}
        className={`material-sibling-tab${qIdx === index ? ' is-active' : ''}${sibRec ? (sibRec.result.correct ? ' is-correct' : ' is-wrong') : ''}`}
        onClick={() => onJumpTo(qIdx)}
      >
        第 {order + 1} 问
      </button>
    )
  })

  return (
    <Section className="question-card">
      {error && <ErrorState message={error} />}
      {/* 手机做题态的元数据压成一行小字；教材来源与试卷名挪到解析区底部 */}
      {mobile && (
        <div className="q-meta">
          <span className="q-meta-text">
            {[typeLabel, current.category, [current.year, current.region].filter(Boolean).join(' ')]
              .filter(Boolean)
              .join(' · ')}
          </span>
          {uncertain && <span className="pill warning">待复查</span>}
          {rapidAdvancePending && <span className="pill is-rapid-next">即将下一题</span>}
        </div>
      )}
      {!mobile && (
        <TrainerDesktopHeader
          review={review}
          index={index}
          total={questions.length}
          current={current}
          typeLabel={typeLabel}
          uncertain={uncertain}
          rapidAdvancePending={rapidAdvancePending}
          locked={locked}
          startedAtRef={startedAtRef}
          timerResetKey={timerResetKey}
          showTimer={showTimer}
          materialSplit={materialSplit}
          rapidMode={rapidMode}
          formulaCardAvailable={formulaCardAvailable}
          showFormulaCard={showFormulaCard}
          showScratchpad={showScratchpad}
          canEditQuestion={canEditQuestion}
          vault={vault}
          zenMode={zenMode}
          reading={reading}
          onToggleTimer={onToggleTimer}
          onExit={onExit}
          onToggleMaterialSplit={onToggleMaterialSplit}
          onToggleRapidMode={onToggleRapidMode}
          onToggleFormulaCard={onToggleFormulaCard}
          onToggleScratchpad={onToggleScratchpad}
          onOpenEdit={onOpenEdit}
          onOpenFeedback={onOpenFeedback}
          onToggleZenMode={onToggleZenMode}
        />
      )}
      {formulaCardAvailable && showFormulaCard && <FormulaCheatCard category={current.category} />}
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
            onOpenChange={onMaterialOpenChange}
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
              storagePrefix={STORAGE_KEYS.xingceHighlightsPrefix}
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
                storagePrefix={STORAGE_KEYS.xingceHighlightsPrefix}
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
              storagePrefix={STORAGE_KEYS.xingceHighlightsPrefix}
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
          {current.type === 'essay' || current.subject === 'shenlun' ? (
            <>
              <div
                className="answer-panel"
                style={{
                  marginBottom: 12,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 12,
                  flexWrap: 'wrap'
                }}
              >
                <span className="muted">
                  申论主观题推荐使用专页作答（含方格纸、材料分块高亮与 AI
                  批改）；在此提交将保存至草稿箱，不会按客观题判错。
                </span>
                <Button size="small" appearance="primary" onClick={() => onOpenShenlun(current.id)}>
                  前往申论专页作答
                </Button>
              </div>
              <Textarea
                resize="vertical"
                rows={8}
                value={essayAnswer}
                onChange={(_, data) => onEssayAnswerChange(data.value)}
                placeholder="写下你的作答要点（提交后自动存入申论草稿箱）"
                disabled={locked}
              />
            </>
          ) : (
            <QuestionOptionList
              options={current.options}
              selected={selected}
              sourceFilePath={current.filePath}
              correctKeys={result ? current.answer : undefined}
              eliminatedKeys={currentEliminated}
              disabled={locked}
              onSelect={onChooseOption}
              onToggleEliminate={onToggleEliminate}
            />
          )}
          {result && (
            <TrainerAnswerPanel
              current={current}
              result={result}
              review={review}
              mobile={mobile}
              uncertain={uncertain}
              reviewFeedback={reviewFeedback}
              enqueued={enqueued}
              onRateReview={onRateReview}
              onEnqueueUncertain={onEnqueueUncertain}
              onOpenShenlun={onOpenShenlun}
            />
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
              onClick={() => onJumpTo(index - 1)}
            >
              上一题
            </Button>
          )}
          <Button
            appearance={favorite ? 'secondary' : 'subtle'}
            icon={<BookmarkSimpleIcon weight={favorite ? 'fill' : undefined} />}
            onClick={onToggleFavorite}
          >
            {favorite ? '已收藏，点击取消' : '收藏'}
          </Button>
          <Button
            appearance={uncertain ? 'secondary' : 'subtle'}
            icon={<FlagIcon />}
            onClick={onToggleUncertain}
          >
            {uncertain ? '取消待查' : '不确定'}
          </Button>
          {mobile && !getCapabilities().localVault && Boolean(getTransport().feedback) && (
            <Button appearance="subtle" icon={<WarningCircleIcon />} onClick={onOpenFeedback}>
              反馈
            </Button>
          )}
        </div>
        {/* 移动端提交 / 下一题挪进贴底操作栏（trainer-primary），避免页脚双份主按钮 */}
        {!mobile &&
          (locked ? (
            <Button appearance="primary" icon={<SkipForwardIcon />} onClick={onNext}>
              {index + 1 >= questions.length ? '完成本组' : '下一题'}
            </Button>
          ) : (
            <Button appearance="primary" icon={<CheckIcon />} onClick={onSubmit} disabled={loading}>
              提交答案
            </Button>
          ))}
      </div>
      <div className="shortcut-hint">
        快捷键：A–D / 1–4 选答案 · Enter 提交 · N 下一题 · U 标待查 · S 草稿纸 · Alt+Z 专注 · ?
        全部快捷键
      </div>
    </Section>
  )
}
