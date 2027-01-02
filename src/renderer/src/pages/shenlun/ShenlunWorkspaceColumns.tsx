import { Tab, TabList } from '@fluentui/react-components'
import type { ConstructedAttemptRecord, ConstructedEvaluation, Question } from '@shared/contracts'
import {
  classifyShenlunType,
  formatShenlunMaterialParagraphs,
  recommendShenlunMaterialIndices,
  splitShenlunMaterialBlocks,
  type ShenlunMaterialQualityLevel,
  type ShenlunQuestionType
} from '@shared/shenlun'
import { HighlightableMaterial } from '../../components/HighlightableMaterial'
import { MarkdownContent } from '../../components/MarkdownContent'
import type { useReadingTypography } from '../../components/ReadingTypographyControl'
import { ShenlunAnswerSheet } from '../../components/ShenlunAnswerSheet'
import type { EssayWordLimit } from '../../services/study-helpers'
import { ShenlunHistoryPanel } from './ShenlunHistoryPanel'
import { ShenlunPointChecklist } from './ShenlunPointChecklist'

type ReadingTypographyState = ReturnType<typeof useReadingTypography>

export interface ShenlunWorkspaceColumnsProps {
  promptId: string
  current?: Question
  currentIndex: number
  currentQuality: {
    level: ShenlunMaterialQualityLevel
    issues: string[]
    hasReferenceAnswer: boolean
  } | null
  activeQuestionType: ShenlunQuestionType
  currentLimit: EssayWordLimit | null
  officialTypography: boolean
  reading: ReadingTypographyState
  materialTab: 'all' | number
  view: 'write' | 'reference' | 'history'
  sheetMode: 'sheet' | 'plain'
  content: string
  promptHistory: ConstructedAttemptRecord[]
  selectedHistoryId: string
  expandedHistoryIds: Record<string, boolean>
  evaluating: boolean
  onMaterialTabChange: (tab: 'all' | number) => void
  onExtractToDraft: (excerpts: string[]) => void
  onViewChange: (view: 'write' | 'reference' | 'history') => void
  onSheetModeChange: (mode: 'sheet' | 'plain') => void
  onDraftChange: (nextContent: string) => void
  onSelfCheckSaved: (saved: ConstructedAttemptRecord) => void
  onSelectEvaluation: (record: ConstructedAttemptRecord, evaluation: ConstructedEvaluation) => void
  onLoadHistoryDraft: (record: ConstructedAttemptRecord) => void
  onToggleExpandHistory: (recordId: string) => void
}

export function ShenlunWorkspaceColumns({
  promptId,
  current,
  currentIndex,
  currentQuality,
  activeQuestionType,
  currentLimit,
  officialTypography,
  reading,
  materialTab,
  view,
  sheetMode,
  content,
  promptHistory,
  selectedHistoryId,
  expandedHistoryIds,
  evaluating,
  onMaterialTabChange,
  onExtractToDraft,
  onViewChange,
  onSheetModeChange,
  onDraftChange,
  onSelfCheckSaved,
  onSelectEvaluation,
  onLoadHistoryDraft,
  onToggleExpandHistory
}: ShenlunWorkspaceColumnsProps): React.JSX.Element {
  const blocks = current?.material ? splitShenlunMaterialBlocks(current.material) : []
  const recSet =
    current && blocks.length >= 2
      ? new Set(
          recommendShenlunMaterialIndices(
            blocks,
            current.stem,
            current.explanation,
            classifyShenlunType(current.category, current.stem)
          )
        )
      : new Set<number>()
  const activeBlock =
    typeof materialTab === 'number' && blocks[materialTab] ? blocks[materialTab]! : null
  const displayedMaterial = current?.material
    ? formatShenlunMaterialParagraphs(activeBlock ? activeBlock.raw : current.material)
    : ''

  const wordCount = content.replace(/\s/g, '').length
  const overLimit = Boolean(currentLimit?.max && wordCount > currentLimit.max)
  const underLimit = Boolean(currentLimit?.min && wordCount > 0 && wordCount < currentLimit.min)

  return (
    <div
      ref={reading.surfaceRef}
      className={`essay-columns question-reading-surface${officialTypography ? ' is-official-doc' : ''}`}
      data-reading-font={reading.typography.font}
      style={reading.surfaceStyle}
    >
      <div className="essay-col">
        {current && currentQuality?.level === 'incomplete' && (
          <div className="shenlun-quality-banner" role="note">
            该题材料来自上游 PDF 抽取，检测到可能存在残缺（
            {currentQuality.issues.join('、')}
            ），作答与 AI 批改时请注意核对原卷。
          </div>
        )}
        {current?.material && (
          <HighlightableMaterial
            promptId={materialTab === 'all' ? current.id : `${current.id}#blk-${materialTab}`}
            content={displayedMaterial}
            sourceFilePath={current.filePath}
            onExtract={onExtractToDraft}
            headerLeft={
              blocks.length >= 2 ? (
                <div className="essay-material-head">
                  <h3>给定资料</h3>
                  <div className="essay-material-tabs" role="tablist" aria-label="材料分段">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={materialTab === 'all'}
                      className={`essay-material-tab${materialTab === 'all' ? ' is-active' : ''}`}
                      onClick={() => onMaterialTabChange('all')}
                    >
                      全部 ({blocks.length})
                    </button>
                    {blocks.map((block, idx) => (
                      <button
                        key={`${block.title}-${idx}`}
                        type="button"
                        role="tab"
                        aria-selected={materialTab === idx}
                        className={`essay-material-tab${materialTab === idx ? ' is-active' : ''}`}
                        onClick={() => onMaterialTabChange(idx)}
                      >
                        {block.title}
                        {recSet.has(idx) && <span className="essay-material-badge">相关</span>}
                      </button>
                    ))}
                  </div>
                </div>
              ) : (
                <h3>给定资料</h3>
              )
            }
          />
        )}
        <div className="essay-stem-card">
          <div className="essay-stem-label">作答要求</div>
          <MarkdownContent
            className="question-stem"
            content={current?.stem ?? ''}
            sourceFilePath={current?.filePath}
          />
        </div>
      </div>
      <div className="essay-col">
        <div className="solution-tabs-bar">
          <TabList
            className="solution-tabs"
            selectedValue={view}
            onTabSelect={(_, data) => onViewChange(data.value as 'write' | 'reference' | 'history')}
          >
            <Tab value="write">我的作答</Tab>
            <Tab value="reference">参考解析</Tab>
            <Tab value="history">历史记录 ({promptHistory.length})</Tab>
          </TabList>
          {view === 'write' && (
            <div className="sheet-mode-switch" role="group" aria-label="作答模式">
              <button
                type="button"
                className={`sheet-mode-btn${sheetMode === 'sheet' ? ' is-active' : ''}`}
                onClick={() => onSheetModeChange('sheet')}
              >
                答题卡
              </button>
              <button
                type="button"
                className={`sheet-mode-btn${sheetMode === 'plain' ? ' is-active' : ''}`}
                onClick={() => onSheetModeChange('plain')}
              >
                自由框
              </button>
            </div>
          )}
        </div>
        {view === 'write' ? (
          sheetMode === 'sheet' ? (
            <ShenlunAnswerSheet
              key={current?.id ?? promptId}
              value={content}
              onChange={onDraftChange}
              limit={currentLimit}
              headerTitle={
                currentIndex >= 0
                  ? `第 ${currentIndex + 1} 题 · ${activeQuestionType}`
                  : activeQuestionType
              }
              officialTypography={officialTypography}
            />
          ) : (
            <div className="essay-editor-wrap">
              <textarea
                className="essay-editor"
                data-testid="shenlun-draft-input"
                aria-label="申论作答草稿"
                value={content}
                onChange={(event) => onDraftChange(event.target.value)}
                placeholder="建议先列要点，再组织成完整答案。草稿会在停止输入后自动保存。"
              />
              <span
                className={`essay-word-counter${overLimit ? ' is-over-limit' : underLimit ? ' is-under-limit' : ''}`}
                title={currentLimit ? `已识别题干字数要求：${currentLimit.label}` : undefined}
              >
                {currentLimit ? `${wordCount} / ${currentLimit.label}` : `${wordCount} 字`}
              </span>
            </div>
          )
        ) : view === 'reference' ? (
          <div className="answer-panel">
            <h3>参考要点</h3>
            <p>{current?.answer.join('；')}</p>
            <MarkdownContent
              content={current?.explanation ?? ''}
              sourceFilePath={current?.filePath}
            />
            {current && (
              <ShenlunPointChecklist
                promptId={current.id}
                title={current.stem.slice(0, 60)}
                answer={current.answer}
                explanation={current.explanation}
                draftContent={content}
                onSaved={onSelfCheckSaved}
              />
            )}
          </div>
        ) : (
          <ShenlunHistoryPanel
            promptHistory={promptHistory}
            selectedHistoryId={selectedHistoryId}
            expandedHistoryIds={expandedHistoryIds}
            evaluating={evaluating}
            onSelectEvaluation={(record) => onSelectEvaluation(record, record.evaluation)}
            onLoadDraft={onLoadHistoryDraft}
            onToggleExpand={onToggleExpandHistory}
          />
        )}
      </div>
    </div>
  )
}
