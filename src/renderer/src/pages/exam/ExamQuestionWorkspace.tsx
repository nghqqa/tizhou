import { Button, ProgressBar } from '@fluentui/react-components'
import { ArrowLeftIcon, ColumnsIcon, FlagIcon } from '@phosphor-icons/react'
import type { ExamSession, Question } from '@shared/contracts'
import { formatShenlunMaterialParagraphs, splitShenlunMaterialBlocks } from '@shared/shenlun'
import { HighlightableMaterial, type HighlightColor } from '../../components/HighlightableMaterial'
import { MarkdownContent } from '../../components/MarkdownContent'
import { MobileMaterialSheet } from '../../components/MobileMaterialSheet'
import { QuestionOptionList } from '../../components/QuestionOptionList'
import {
  ReadingTypographyBar,
  type useReadingTypography
} from '../../components/ReadingTypographyControl'
import { ShenlunAnswerSheet } from '../../components/ShenlunAnswerSheet'
import { Section } from '../../components/ui'
import type { EssaySaveStatus } from '../../services/exam-essay-save'
import { STORAGE_KEYS } from '../../services/storage-keys'
import { extractWordLimit } from '../../services/study-helpers'

type ReadingTypographyState = ReturnType<typeof useReadingTypography>

export interface ExamQuestionWorkspaceProps {
  exam: ExamSession
  questions: Question[]
  current: Question
  index: number
  answered: number
  mobile: boolean
  showAnswerPosition: boolean
  answerPositionLabel: string
  currentAnswer: string[]
  currentUncertain: boolean
  currentEliminated: string[]
  siblingIndices: number[]
  examMaterialKey: string
  materialSplit: boolean
  materialOpen: boolean
  shenlunUseSheet: boolean
  shenlunMaterialTab: 'all' | number
  essayText: string
  saveStatus: EssaySaveStatus
  saveBlocked: boolean
  brushOn: boolean
  highlightColor: HighlightColor
  prevQuestionIdx: number
  nextQuestionIdx: number
  reading: ReadingTypographyState
  onToggleUncertain: () => void
  onToggleMaterialSplit: () => void
  onToggleShenlunUseSheet: () => void
  onMaterialOpenChange: (open: boolean) => void
  onShenlunMaterialTabChange: (tab: 'all' | number) => void
  onSelectIndex: (targetIdx: number) => void
  onShenlunExtract: (excerpts: string[]) => void
  onEssayChange: (text: string) => void
  onRetrySave: () => void
  onChooseOption: (key: string) => void
  onToggleEliminate: (key: string, event: React.MouseEvent) => void
}

export function ExamQuestionWorkspace({
  exam,
  questions,
  current,
  index,
  answered,
  mobile,
  showAnswerPosition,
  answerPositionLabel,
  currentAnswer,
  currentUncertain,
  currentEliminated,
  siblingIndices,
  examMaterialKey,
  materialSplit,
  materialOpen,
  shenlunUseSheet,
  shenlunMaterialTab,
  essayText,
  saveStatus,
  saveBlocked,
  brushOn,
  highlightColor,
  prevQuestionIdx,
  nextQuestionIdx,
  reading,
  onToggleUncertain,
  onToggleMaterialSplit,
  onToggleShenlunUseSheet,
  onMaterialOpenChange,
  onShenlunMaterialTabChange,
  onSelectIndex,
  onShenlunExtract,
  onEssayChange,
  onRetrySave,
  onChooseOption,
  onToggleEliminate
}: ExamQuestionWorkspaceProps): React.JSX.Element {
  // mobile 没有左右分栏：长材料统一收进吸顶材料抽屉
  const useSplit = Boolean(!mobile && current.material && materialSplit)

  // 申论给定资料分块与同材料「第 N 问」切换条：桌面嵌在材料头部，mobile 挪进吸顶材料抽屉的栏右侧
  const shenlunBlocks =
    exam.subject === 'shenlun' && current.material
      ? splitShenlunMaterialBlocks(current.material)
      : []
  const shenlunActiveBlock =
    typeof shenlunMaterialTab === 'number' && shenlunBlocks[shenlunMaterialTab]
      ? shenlunBlocks[shenlunMaterialTab]!
      : null
  const shenlunDisplayedMaterial = formatShenlunMaterialParagraphs(
    shenlunActiveBlock ? shenlunActiveBlock.raw : (current.material ?? '')
  )

  const xingceSiblingTabs =
    siblingIndices.length > 1 ? (
      <div className="material-sibling-tabs">
        {siblingIndices.map((qIdx, order) => {
          const sib = questions[qIdx]!
          const hasAns = (exam.answers[sib.id]?.answer ?? []).some((v) => v.trim())
          return (
            <button
              key={sib.id}
              type="button"
              className={`material-sibling-tab${qIdx === index ? ' is-active' : ''}${hasAns ? ' is-correct' : ''}`}
              onClick={() => onSelectIndex(qIdx)}
            >
              第 {order + 1} 问
            </button>
          )
        })}
      </div>
    ) : null

  const shenlunBlockTabs =
    shenlunBlocks.length >= 2 ? (
      <div className="material-sibling-tabs">
        <button
          type="button"
          className={`material-sibling-tab${shenlunMaterialTab === 'all' ? ' is-active' : ''}`}
          onClick={() => onShenlunMaterialTabChange('all')}
        >
          全部({shenlunBlocks.length})
        </button>
        {shenlunBlocks.map((blk, bIdx) => (
          <button
            key={`${blk.title}-${bIdx}`}
            type="button"
            className={`material-sibling-tab${shenlunMaterialTab === bIdx ? ' is-active' : ''}`}
            onClick={() => onShenlunMaterialTabChange(bIdx)}
          >
            {blk.title}
          </button>
        ))}
      </div>
    ) : null

  const wordLimit = current.type === 'essay' ? extractWordLimit(current.stem) : null

  return (
    <Section className="question-card">
      {/* 手机做题态：进度行与工具条已并入吸顶栏，这里只留一行元数据与「标记不确定」 */}
      {mobile && (
        <div className="q-meta">
          <span className="q-meta-text">
            {[
              current.type === 'essay'
                ? '主观题'
                : current.type === 'multiple'
                  ? '多选题'
                  : current.type === 'judge'
                    ? '判断题'
                    : '单选题',
              current.category,
              [current.year, current.region].filter(Boolean).join(' ')
            ]
              .filter(Boolean)
              .join(' · ')}
          </span>
          {currentUncertain && <span className="pill warning">待查</span>}
          <button
            type="button"
            className={`q-meta-flag tz-compact${currentUncertain ? ' is-active' : ''}`}
            aria-pressed={currentUncertain}
            aria-label={currentUncertain ? '取消待查' : '标记不确定'}
            data-testid="exam-flag"
            onClick={onToggleUncertain}
          >
            <FlagIcon size={15} weight={currentUncertain ? 'fill' : 'regular'} aria-hidden />
            <span>{currentUncertain ? '已标记' : '不确定'}</span>
          </button>
        </div>
      )}
      {!mobile && (
        <>
          <div className="progress-text">
            <span>
              {showAnswerPosition
                ? answerPositionLabel
                : `第 ${index + 1} 题 / 共 ${questions.length} 题`}
            </span>
            <span>已答 {answered} 题</span>
          </div>
          <ProgressBar value={answered / exam.questionIds.length} />
          <div className="question-top-bar">
            <div className="question-meta">
              <span className="pill">{current.category}</span>
              <span className="pill">难度 {current.difficulty}</span>
              {current.year && <span className="pill">{current.year}</span>}
              {current.region && <span className="pill">{current.region}</span>}
            </div>
            <div className="question-top-tools">
              {current.material && (
                <Button
                  size="small"
                  appearance={materialSplit ? 'secondary' : 'subtle'}
                  icon={<ColumnsIcon />}
                  title="切换材料左右分栏 / 上下排布"
                  onClick={onToggleMaterialSplit}
                >
                  {materialSplit ? '分栏对照' : '上下排布'}
                </Button>
              )}
              {current.type === 'essay' && (
                <Button
                  size="small"
                  appearance={shenlunUseSheet ? 'secondary' : 'subtle'}
                  onClick={onToggleShenlunUseSheet}
                >
                  {shenlunUseSheet ? '自由文本框' : '方格纸'}
                </Button>
              )}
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
      <div
        ref={reading.surfaceRef}
        className={`question-reading-surface${useSplit ? ' material-split-layout' : ''}`}
        data-reading-font={reading.typography.font}
        style={reading.surfaceStyle}
      >
        {current.material ? (
          mobile ? (
            <MobileMaterialSheet
              open={materialOpen}
              onOpenChange={onMaterialOpenChange}
              tabs={exam.subject === 'shenlun' ? shenlunBlockTabs : xingceSiblingTabs}
            >
              {exam.subject === 'shenlun' ? (
                <HighlightableMaterial
                  promptId={
                    shenlunMaterialTab === 'all'
                      ? examMaterialKey
                      : `${examMaterialKey}#blk-${shenlunMaterialTab}`
                  }
                  content={shenlunDisplayedMaterial}
                  sourceFilePath={current.filePath}
                  storagePrefix={STORAGE_KEYS.shenlunHighlightsPrefix}
                  onExtract={onShenlunExtract}
                  variant="embedded"
                />
              ) : (
                <HighlightableMaterial
                  promptId={examMaterialKey}
                  content={current.material}
                  sourceFilePath={current.filePath}
                  storagePrefix={STORAGE_KEYS.xingceHighlightsPrefix}
                  preset="xingce"
                  variant="embedded"
                  toolbar="external"
                  brushOn={brushOn}
                  activeColor={highlightColor}
                />
              )}
            </MobileMaterialSheet>
          ) : (
            <div className={useSplit ? 'material-split-left' : 'answer-panel'}>
              {exam.subject === 'shenlun' ? (
                <HighlightableMaterial
                  promptId={
                    shenlunMaterialTab === 'all'
                      ? examMaterialKey
                      : `${examMaterialKey}#blk-${shenlunMaterialTab}`
                  }
                  content={shenlunDisplayedMaterial}
                  sourceFilePath={current.filePath}
                  storagePrefix={STORAGE_KEYS.shenlunHighlightsPrefix}
                  onExtract={onShenlunExtract}
                  headerLeft={
                    <div className="material-split-inline-head">
                      <strong>给定资料</strong>
                      {shenlunBlockTabs}
                    </div>
                  }
                />
              ) : (
                <HighlightableMaterial
                  promptId={examMaterialKey}
                  content={current.material}
                  sourceFilePath={current.filePath}
                  storagePrefix={STORAGE_KEYS.xingceHighlightsPrefix}
                  preset="xingce"
                  variant="embedded"
                  headerLeft={
                    <div className="material-split-inline-head">
                      <strong>给定材料</strong>
                      {xingceSiblingTabs}
                    </div>
                  }
                />
              )}
            </div>
          )
        ) : null}
        <div className="material-split-right">
          {!current.material && current.subject === 'xingce' ? (
            <HighlightableMaterial
              promptId={`exam-${exam.id}-stem-${current.id}`}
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
          {current.type === 'essay' ? (
            <div>
              {shenlunUseSheet ? (
                <ShenlunAnswerSheet
                  key={current.id}
                  value={essayText}
                  onChange={onEssayChange}
                  limit={wordLimit}
                  headerTitle={`第 ${index + 1} 题`}
                />
              ) : (
                <textarea
                  className="essay-editor"
                  data-testid="exam-essay-input"
                  aria-label="主观题作答输入"
                  value={essayText}
                  onChange={(event) => onEssayChange(event.target.value)}
                />
              )}
              <div className="exam-essay-status">
                <span className="muted">
                  已写 {essayText.replace(/\s/g, '').length} 字
                  {wordLimit ? `（要求 ${wordLimit.label}）` : ''}
                </span>
                {saveStatus === 'saving' && <span className="muted">正在保存…</span>}
                {saveStatus === 'saved' && <span className="positive">✓ 已保存</span>}
                {saveStatus === 'error' && !saveBlocked && (
                  <span className="negative">保存失败</span>
                )}
                {saveBlocked && (
                  <span className="negative">
                    保存失败{' '}
                    <Button size="small" appearance="secondary" onClick={onRetrySave}>
                      重试保存
                    </Button>
                  </span>
                )}
              </div>
            </div>
          ) : (
            <QuestionOptionList
              options={current.options}
              selected={currentAnswer}
              sourceFilePath={current.filePath}
              eliminatedKeys={currentEliminated}
              testIdPrefix="exam-option"
              onSelect={onChooseOption}
              onToggleEliminate={onToggleEliminate}
            />
          )}
        </div>
      </div>
      {/* mobile 下翻题与标记不确定都收进贴底操作栏和题卡行，整块页脚不渲染 */}
      {!mobile && (
        <div className="question-footer">
          <div className="button-row">
            <Button
              icon={<ArrowLeftIcon />}
              disabled={prevQuestionIdx < 0}
              onClick={() => prevQuestionIdx >= 0 && onSelectIndex(prevQuestionIdx)}
            >
              上一题
            </Button>
            <Button
              appearance={currentUncertain ? 'secondary' : 'subtle'}
              icon={<FlagIcon />}
              onClick={onToggleUncertain}
            >
              {currentUncertain ? '取消待查' : '标记不确定'}
            </Button>
          </div>
          <Button
            appearance="primary"
            disabled={nextQuestionIdx < 0}
            onClick={() => nextQuestionIdx >= 0 && onSelectIndex(nextQuestionIdx)}
          >
            下一题
          </Button>
        </div>
      )}
    </Section>
  )
}
