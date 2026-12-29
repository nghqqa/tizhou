import { Button, Switch } from '@fluentui/react-components'
import {
  ArrowLeftIcon,
  ArrowsInSimpleIcon,
  ArrowsOutSimpleIcon,
  BellRingingIcon,
  BookBookmarkIcon,
  PaintBrushIcon,
  SquaresFourIcon
} from '@phosphor-icons/react'
import type { ExamSession, Question } from '@shared/contracts'
import { XINGCE_MODULE_ORDER } from '@shared/study-constants'
import { BottomSheet } from '../../components/BottomSheet'
import { HighlightColorPicker, type HighlightColor } from '../../components/HighlightableMaterial'
import { QuestionNavigatorGrid } from '../../components/QuestionNavigatorGrid'
import { QuestionTopBar } from '../../components/QuestionTopBar'
import {
  ReadingTypographyBar,
  type useReadingTypography
} from '../../components/ReadingTypographyControl'
import { ExamCountdownBadge, ExamModulePaceNote, ExamModulePacePill } from './ExamTimers'

type ReadingController = ReturnType<typeof useReadingTypography>

export function ExamMobileTopBar(props: {
  title: string
  exam: ExamSession
  current: Question
  index: number
  total: number
  answered: number
  showAnswerPosition: boolean
  answerPositionLabel: string
  showScratchpad: boolean
  zenMode: boolean
  cardAlertEnabled: boolean
  snippetOpen: boolean
  shenlunUseSheet: boolean
  brushOn: boolean
  highlightColor: HighlightColor
  activeModuleName: string
  activeModuleSavedSeconds: number
  activeModuleSuggestedSeconds: number
  timingAnchorRef: React.MutableRefObject<{ questionId: string; enteredAt: number } | null>
  reading: ReadingController
  onBack: () => void
  onExpire: () => void
  onToggleScratchpad: () => void
  onOpenConfirm: () => void
  onOpenAbandon: () => void
  onToggleZenMode: () => void
  onCardAlertChange: (checked: boolean) => void
  onSnippetOpenChange: (checked: boolean) => void
  onShenlunUseSheetChange: (checked: boolean) => void
  onBrushOnChange: (checked: boolean) => void
  onHighlightColorChange: (color: HighlightColor) => void
}): React.JSX.Element {
  const {
    title,
    exam,
    current,
    index,
    total,
    answered,
    showAnswerPosition,
    answerPositionLabel,
    showScratchpad,
    zenMode,
    cardAlertEnabled,
    snippetOpen,
    shenlunUseSheet,
    brushOn,
    highlightColor,
    activeModuleName,
    activeModuleSavedSeconds,
    activeModuleSuggestedSeconds,
    timingAnchorRef,
    reading,
    onBack,
    onExpire,
    onToggleScratchpad,
    onOpenConfirm,
    onOpenAbandon,
    onToggleZenMode,
    onCardAlertChange,
    onSnippetOpenChange,
    onShenlunUseSheetChange,
    onBrushOnChange,
    onHighlightColorChange
  } = props

  return (
    <QuestionTopBar
      title={title}
      backLabel="退出模考"
      onBack={onBack}
      position={
        showAnswerPosition
          ? `${answerPositionLabel} · ${index + 1} / ${total}`
          : `${index + 1} / ${total}`
      }
      progress={answered / exam.questionIds.length}
      testId="exam-topbar"
      timer={<ExamCountdownBadge exam={exam} compact onExpire={onExpire} />}
      scratchpadOpen={showScratchpad}
      onScratchpad={onToggleScratchpad}
      moreTestId="exam-more"
      moreSheetTitle="考试选项"
    >
      {(close) => (
        <div className="q-more">
          <Button
            appearance="primary"
            className="q-more-submit"
            data-testid="exam-submit-more"
            onClick={() => {
              close()
              onOpenConfirm()
            }}
          >
            交卷
          </Button>
          <ul className="q-more-list">
            <li className="q-more-row">
              <span className="q-more-text">
                <strong>专注模式</strong>
                <small>收起导航，只留题目</small>
              </span>
              <Switch
                aria-label="专注模式"
                checked={zenMode}
                onChange={(_, data) => {
                  if (data.checked !== zenMode) onToggleZenMode()
                }}
              />
            </li>
            {exam.subject === 'xingce' && exam.durationMinutes >= 15 && (
              <li className="q-more-row">
                <span className="q-more-text">
                  <strong>涂卡提醒</strong>
                  <small>剩余 5 分钟时提醒核对空白题</small>
                </span>
                <Switch
                  aria-label="涂卡提醒"
                  checked={cardAlertEnabled}
                  onChange={(_, data) => onCardAlertChange(data.checked)}
                />
              </li>
            )}
            {exam.subject === 'shenlun' && (
              <li className="q-more-row">
                <span className="q-more-text">
                  <strong>规范词与金句</strong>
                  <small>随手摘用到作答里</small>
                </span>
                <Switch
                  aria-label="规范词与金句"
                  checked={snippetOpen}
                  onChange={(_, data) => {
                    onSnippetOpenChange(data.checked)
                    // 打开后收起面板，让金句抽屉露出来
                    if (data.checked) close()
                  }}
                />
              </li>
            )}
            {current.type === 'essay' && (
              <li className="q-more-row">
                <span className="q-more-text">
                  <strong>方格纸作答</strong>
                  <small>关闭后改用自由文本框</small>
                </span>
                <Switch
                  aria-label="方格纸作答"
                  checked={shenlunUseSheet}
                  onChange={(_, data) => onShenlunUseSheetChange(data.checked)}
                />
              </li>
            )}
            {exam.subject === 'xingce' && (
              <li className="q-more-row">
                <span className="q-more-text">
                  <strong>划词高亮</strong>
                  <small>开启后划选题干文字，松手即按当前颜色勾画</small>
                </span>
                <Switch
                  aria-label="划词高亮"
                  checked={brushOn}
                  onChange={(_, data) => onBrushOnChange(data.checked)}
                />
              </li>
            )}
          </ul>
          {exam.subject === 'xingce' && (
            <div className="q-more-row">
              <span className="q-more-text">
                <strong>荧光笔颜色</strong>
              </span>
              <HighlightColorPicker
                preset="xingce"
                value={highlightColor}
                onChange={onHighlightColorChange}
              />
            </div>
          )}
          {exam.subject === 'xingce' && (
            <ExamModulePaceNote
              moduleName={activeModuleName}
              savedSeconds={activeModuleSavedSeconds}
              suggestedSeconds={activeModuleSuggestedSeconds}
              anchorRef={timingAnchorRef}
              questionId={current.id}
            />
          )}
          <section className="q-more-section">
            <h3 className="q-more-heading">阅读排版</h3>
            <ReadingTypographyBar
              typography={reading.typography}
              onUpdate={reading.update}
              onStepScale={reading.stepScale}
              onResetScale={reading.resetScale}
            />
          </section>
          <Button
            appearance="subtle"
            className="q-more-submit"
            data-testid="exam-abandon-more"
            onClick={() => {
              close()
              onOpenAbandon()
            }}
          >
            放弃本次模考
          </Button>
        </div>
      )}
    </QuestionTopBar>
  )
}

export function ExamDesktopStickyBar(props: {
  exam: ExamSession
  current: Question
  index: number
  total: number
  answered: number
  showAnswerPosition: boolean
  answerPositionLabel: string
  activeModuleName: string
  activeModuleSavedSeconds: number
  activeModuleSuggestedSeconds: number
  timingAnchorRef: React.MutableRefObject<{ questionId: string; enteredAt: number } | null>
  snippetOpen: boolean
  zenMode: boolean
  cardAlertEnabled: boolean
  showScratchpad: boolean
  onExpire: () => void
  onToggleSnippet: () => void
  onToggleZenMode: () => void
  onToggleCardAlert: () => void
  onToggleScratchpad: () => void
  onOpenConfirm: () => void
}): React.JSX.Element {
  const {
    exam,
    current,
    index,
    total,
    answered,
    showAnswerPosition,
    answerPositionLabel,
    activeModuleName,
    activeModuleSavedSeconds,
    activeModuleSuggestedSeconds,
    timingAnchorRef,
    snippetOpen,
    zenMode,
    cardAlertEnabled,
    showScratchpad,
    onExpire,
    onToggleSnippet,
    onToggleZenMode,
    onToggleCardAlert,
    onToggleScratchpad,
    onOpenConfirm
  } = props

  return (
    <div className="exam-sticky-bar">
      <div className="exam-sticky-left">
        <ExamCountdownBadge exam={exam} compact={false} onExpire={onExpire} />
        {exam.subject === 'xingce' && (
          <ExamModulePacePill
            moduleName={activeModuleName}
            savedSeconds={activeModuleSavedSeconds}
            suggestedSeconds={activeModuleSuggestedSeconds}
            anchorRef={timingAnchorRef}
            questionId={current.id}
          />
        )}
        <span
          className="muted"
          title={
            showAnswerPosition ? '顺位为个人作答顺序中的位置，卷面第 N 题为试卷原始题号' : undefined
          }
        >
          {showAnswerPosition
            ? `${answerPositionLabel} · 已答 ${answered} 题`
            : `第 ${index + 1} / ${total} 题 · 已答 ${answered} 题`}
        </span>
      </div>
      <div className="exam-sticky-right">
        {exam.subject === 'shenlun' && (
          <Button
            size="small"
            appearance={snippetOpen ? 'secondary' : 'outline'}
            icon={<BookBookmarkIcon />}
            onClick={onToggleSnippet}
          >
            规范词/金句
          </Button>
        )}
        <Button
          size="small"
          appearance={zenMode ? 'secondary' : 'outline'}
          icon={zenMode ? <ArrowsInSimpleIcon /> : <ArrowsOutSimpleIcon />}
          title="切换沉浸专注视野（折叠侧栏与页头 · Alt+Z）"
          onClick={onToggleZenMode}
        >
          {zenMode ? '退出专注' : '专注'}
        </Button>
        {exam.subject === 'xingce' && exam.durationMinutes >= 15 && (
          <Button
            size="small"
            appearance={cardAlertEnabled ? 'secondary' : 'outline'}
            icon={<BellRingingIcon />}
            aria-pressed={cardAlertEnabled}
            title="剩余 ≤5 分钟时提醒停止死磕难题并核对空白题"
            onClick={onToggleCardAlert}
          >
            涂卡提醒
          </Button>
        )}
        <Button
          size="small"
          appearance={showScratchpad ? 'secondary' : 'outline'}
          icon={<PaintBrushIcon />}
          title="打开/收起考场草稿纸 (S / Alt+D)"
          onClick={onToggleScratchpad}
        >
          草稿纸
        </Button>
        <Button appearance="primary" data-testid="exam-submit" onClick={onOpenConfirm}>
          交卷
        </Button>
      </div>
    </div>
  )
}

export function ExamMobileOverlays(props: {
  exam: ExamSession
  questions: Question[]
  index: number
  answered: number
  uncertainIds: string[]
  prevQuestionIdx: number
  nextQuestionIdx: number
  hasMultipleModules: boolean
  moduleOrder: string[]
  sheetOpen: boolean
  questionDurationsRef: React.MutableRefObject<Record<string, number>>
  timingAnchorRef: React.MutableRefObject<{ questionId: string; enteredAt: number } | null>
  activeQuestionLiveDelta: number
  onSheetOpenChange: (open: boolean) => void
  onSelectIndex: (targetIdx: number) => void
  onModuleOrderChange: (nextOrder: string[]) => void
  onOpenConfirm: () => void
}): React.JSX.Element {
  const {
    exam,
    questions,
    index,
    answered,
    uncertainIds,
    prevQuestionIdx,
    nextQuestionIdx,
    hasMultipleModules,
    moduleOrder,
    sheetOpen,
    questionDurationsRef,
    timingAnchorRef,
    activeQuestionLiveDelta,
    onSheetOpenChange,
    onSelectIndex,
    onModuleOrderChange,
    onOpenConfirm
  } = props

  return (
    <>
      {/* 贴底操作栏：翻题与题卡入口常驻，.page 因此在 mobile 下变成纵向 flex 布局 */}
      <div className="actionbar" data-testid="exam-actionbar">
        <div className="actionbar-inner">
          <Button
            appearance="subtle"
            icon={<ArrowLeftIcon />}
            aria-label="上一题"
            data-testid="exam-prev"
            disabled={prevQuestionIdx < 0}
            onClick={() => prevQuestionIdx >= 0 && onSelectIndex(prevQuestionIdx)}
          />
          <Button
            appearance="secondary"
            icon={<SquaresFourIcon />}
            data-testid="exam-sheet-open"
            onClick={() => onSheetOpenChange(true)}
          >
            题卡
          </Button>
          <Button
            className="actionbar-grow"
            appearance="primary"
            data-testid="exam-next"
            disabled={nextQuestionIdx < 0}
            onClick={() => nextQuestionIdx >= 0 && onSelectIndex(nextQuestionIdx)}
          >
            下一题
          </Button>
        </div>
      </div>
      {/* mobile 的答题卡抽屉：与桌面侧栏同一份网格，选完即关 */}
      <BottomSheet
        open={sheetOpen}
        onClose={() => onSheetOpenChange(false)}
        title="答题卡"
        description={`${answered}/${exam.questionIds.length} 已作答${uncertainIds.length ? ` · ${uncertainIds.length} 题待查` : ''}`}
        testId="exam-sheet"
        footer={
          <Button
            appearance="primary"
            className="actionbar-grow"
            data-testid="exam-submit"
            onClick={() => {
              onSheetOpenChange(false)
              onOpenConfirm()
            }}
          >
            交卷
          </Button>
        }
      >
        <QuestionNavigatorGrid
          questions={questions}
          currentIndex={index}
          mode={hasMultipleModules ? 'grouped' : 'flat'}
          moduleOrder={moduleOrder}
          onModuleOrderChange={onModuleOrderChange}
          onResetModuleOrder={() => onModuleOrderChange([...XINGCE_MODULE_ORDER])}
          getStatus={(q) => ({
            answered: (exam.answers[q.id]?.answer ?? []).some((v) => v.trim().length > 0),
            uncertain: uncertainIds.includes(q.id),
            durationSeconds:
              (questionDurationsRef.current[q.id] ?? 0) +
              (timingAnchorRef.current?.questionId === q.id ? activeQuestionLiveDelta : 0)
          })}
          onSelect={(targetIdx) => {
            onSheetOpenChange(false)
            onSelectIndex(targetIdx)
          }}
        />
      </BottomSheet>
    </>
  )
}
