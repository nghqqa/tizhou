import { useEffect, useState } from 'react'
import { Button, ProgressBar, Switch } from '@fluentui/react-components'
import {
  ArrowsInSimpleIcon,
  ArrowsOutSimpleIcon,
  CalculatorIcon,
  ClockIcon,
  ColumnsIcon,
  LightningIcon,
  PaintBrushIcon,
  PencilSimpleIcon,
  WarningCircleIcon
} from '@phosphor-icons/react'
import type { Question, VaultInfo } from '@shared/contracts'
import { HighlightColorPicker, type HighlightColor } from '../../components/HighlightableMaterial'
import { QuestionTopBar } from '../../components/QuestionTopBar'
import {
  ReadingTypographyBar,
  type useReadingTypography
} from '../../components/ReadingTypographyControl'
import { formatMaterialSource } from '../../services/study-helpers'
import { getCapabilities, getTransport } from '../../transport'

type ReadingController = ReturnType<typeof useReadingTypography>

export function PracticeElapsedTimer(props: {
  startedAtRef: React.MutableRefObject<number>
  resetKey: string
  active: boolean
  showTimer: boolean
  locked: boolean
  compact: boolean
  onToggle: () => void
}): React.JSX.Element {
  const { startedAtRef, resetKey, active, showTimer, locked, compact, onToggle } = props
  const [elapsedSeconds, setElapsedSeconds] = useState(0)
  useEffect(() => {
    setElapsedSeconds(Math.max(0, Math.floor((Date.now() - startedAtRef.current) / 1000)))
    if (!active) return
    const timer = window.setInterval(() => {
      setElapsedSeconds(Math.max(0, Math.floor((Date.now() - startedAtRef.current) / 1000)))
    }, 1000)
    return () => window.clearInterval(timer)
  }, [resetKey, active, startedAtRef])
  const timerText = `${String(Math.floor(elapsedSeconds / 60)).padStart(2, '0')}:${String(elapsedSeconds % 60).padStart(2, '0')}`
  if (compact) {
    return (
      <button
        type="button"
        className={`q-topbar-timer tz-compact${showTimer && elapsedSeconds >= 60 && !locked ? ' is-overtime' : ''}${showTimer ? '' : ' is-paused'}`}
        aria-label={showTimer ? '隐藏单题计时' : '显示单题计时'}
        onClick={onToggle}
      >
        <ClockIcon size={13} aria-hidden />
        {showTimer && <span>{timerText}</span>}
      </button>
    )
  }
  return (
    <button
      type="button"
      className={`practice-timer${showTimer && elapsedSeconds >= 60 && !locked ? ' is-overtime' : ''}`}
      title={showTimer ? '点击隐藏单题计时' : '点击显示单题计时'}
      onClick={onToggle}
    >
      <ClockIcon size={12} />
      {showTimer ? timerText : '计时已隐藏'}
    </button>
  )
}

export function TrainerMobileTopBar(props: {
  review: boolean
  index: number
  total: number
  currentId: string
  timerResetKey: number
  startedAtRef: React.MutableRefObject<number>
  locked: boolean
  showTimer: boolean
  showScratchpad: boolean
  rapidMode: boolean
  formulaCardAvailable: boolean
  showFormulaCard: boolean
  zenMode: boolean
  brushOn: boolean
  highlightColor: HighlightColor
  reading: ReadingController
  onExit: () => void
  onToggleTimer: () => void
  onToggleScratchpad: () => void
  onRapidModeChange: (checked: boolean) => void
  onShowFormulaCardChange: (checked: boolean) => void
  onToggleZenMode: () => void
  onBrushOnChange: (checked: boolean) => void
  onHighlightColorChange: (color: HighlightColor) => void
}): React.JSX.Element {
  const {
    review,
    index,
    total,
    currentId,
    timerResetKey,
    startedAtRef,
    locked,
    showTimer,
    showScratchpad,
    rapidMode,
    formulaCardAvailable,
    showFormulaCard,
    zenMode,
    brushOn,
    highlightColor,
    reading,
    onExit,
    onToggleTimer,
    onToggleScratchpad,
    onRapidModeChange,
    onShowFormulaCardChange,
    onToggleZenMode,
    onBrushOnChange,
    onHighlightColorChange
  } = props

  return (
    <QuestionTopBar
      title={review ? '错题复习' : '专项练习'}
      backLabel={review ? '退出复习' : '退出训练'}
      onBack={onExit}
      position={`${index + 1} / ${total}`}
      progress={(index + 1) / total}
      timer={
        <PracticeElapsedTimer
          startedAtRef={startedAtRef}
          resetKey={`${currentId}:${timerResetKey}`}
          active={!locked}
          showTimer={showTimer}
          locked={locked}
          compact
          onToggle={onToggleTimer}
        />
      }
      scratchpadOpen={showScratchpad}
      onScratchpad={onToggleScratchpad}
      moreTestId="trainer-more"
    >
      {(closeMore) => (
        <div className="q-more">
          <section className="q-more-section">
            <h3 className="q-more-heading">阅读排版</h3>
            <ReadingTypographyBar
              typography={reading.typography}
              onUpdate={reading.update}
              onStepScale={reading.stepScale}
              onResetScale={reading.resetScale}
            />
          </section>
          <ul className="q-more-list">
            <li className="q-more-row">
              <span className="q-more-text">
                <strong>极速模式</strong>
                <small>单选、判断点选即提交，答对自动下一题</small>
              </span>
              <Switch
                aria-label="极速模式"
                checked={rapidMode}
                onChange={(_, data) => onRapidModeChange(data.checked)}
              />
            </li>
            {formulaCardAvailable && (
              <li className="q-more-row">
                <span className="q-more-text">
                  <strong>速查卡</strong>
                  <small>行测各模块的公式与规律</small>
                </span>
                <Switch
                  aria-label="速查卡"
                  checked={showFormulaCard}
                  onChange={(_, data) => {
                    onShowFormulaCardChange(data.checked)
                    // 打开后收起面板，让速查卡出现在题目上方
                    if (data.checked) closeMore()
                  }}
                />
              </li>
            )}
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
          </ul>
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
        </div>
      )}
    </QuestionTopBar>
  )
}

export function TrainerDesktopHeader(props: {
  review: boolean
  index: number
  total: number
  current: Question
  typeLabel: string
  uncertain: boolean
  rapidAdvancePending: boolean
  locked: boolean
  startedAtRef: React.MutableRefObject<number>
  timerResetKey: number
  showTimer: boolean
  materialSplit: boolean
  rapidMode: boolean
  formulaCardAvailable: boolean
  showFormulaCard: boolean
  showScratchpad: boolean
  canEditQuestion: boolean
  vault?: VaultInfo
  zenMode: boolean
  reading: ReadingController
  onToggleTimer: () => void
  onExit: () => void
  onToggleMaterialSplit: () => void
  onToggleRapidMode: () => void
  onToggleFormulaCard: () => void
  onToggleScratchpad: () => void
  onOpenEdit: () => void
  onOpenFeedback: () => void
  onToggleZenMode: () => void
}): React.JSX.Element {
  const {
    review,
    index,
    total,
    current,
    typeLabel,
    uncertain,
    rapidAdvancePending,
    locked,
    startedAtRef,
    timerResetKey,
    showTimer,
    materialSplit,
    rapidMode,
    formulaCardAvailable,
    showFormulaCard,
    showScratchpad,
    canEditQuestion,
    vault,
    zenMode,
    reading,
    onToggleTimer,
    onExit,
    onToggleMaterialSplit,
    onToggleRapidMode,
    onToggleFormulaCard,
    onToggleScratchpad,
    onOpenEdit,
    onOpenFeedback,
    onToggleZenMode
  } = props

  return (
    <>
      <div className="progress-text">
        <span>
          第 {index + 1} 题 / 共 {total} 题
          {rapidAdvancePending && <span className="pill is-rapid-next">答对 · 即将下一题</span>}
        </span>
        <span className="progress-right">
          <span>
            {current.category} · 难度 {current.difficulty}
          </span>
          <PracticeElapsedTimer
            startedAtRef={startedAtRef}
            resetKey={`${current.id}:${timerResetKey}`}
            active={!locked}
            showTimer={showTimer}
            locked={locked}
            compact={false}
            onToggle={onToggleTimer}
          />
          <button
            type="button"
            className="practice-timer"
            title={review ? '返回错题列表' : '退出当前训练回到选题面板（进度已自动保存）'}
            onClick={onExit}
          >
            {review ? '退出复习' : '退出训练'}
          </button>
        </span>
      </div>
      <ProgressBar value={(index + 1) / total} />
      <div className="question-top-bar">
        <div className="question-meta">
          <span className="pill">{typeLabel}</span>
          <span className="pill" title={current.source}>
            教材来源：{formatMaterialSource(current.source)}
          </span>
          {current.year && <span className="pill">{current.year}</span>}
          {current.region && <span className="pill">{current.region}</span>}
          {current.paper && <span className="pill">{current.paper}</span>}
          {uncertain && <span className="pill warning">待复查</span>}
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
          <Button
            size="small"
            appearance={rapidMode ? 'primary' : 'subtle'}
            icon={<LightningIcon weight={rapidMode ? 'fill' : 'regular'} />}
            title="极速连刷：单选/判断点击选项即刻提交，答对后自动跳下一题，答错停留在解析"
            onClick={onToggleRapidMode}
          >
            {rapidMode ? '极速中' : '极速'}
          </Button>
          {formulaCardAvailable && (
            <Button
              size="small"
              appearance={showFormulaCard ? 'secondary' : 'subtle'}
              icon={<CalculatorIcon />}
              title="展开/收起行测全模块公式与规律速查卡"
              onClick={onToggleFormulaCard}
            >
              速查卡
            </Button>
          )}
          <Button
            size="small"
            appearance={showScratchpad ? 'secondary' : 'subtle'}
            icon={<PaintBrushIcon />}
            title="打开/收起随手草稿纸 (S / Alt+D)"
            onClick={onToggleScratchpad}
          >
            草稿纸
          </Button>
          <span className="toolbar-sep" aria-hidden="true" />
          {/* 就地勘误要写回本地 Markdown：桌面端展示勘误，网页端/App 端提供轻量「反馈本题」 */}
          {getCapabilities().localVault ? (
            <Button
              size="small"
              appearance="subtle"
              icon={<PencilSimpleIcon />}
              disabled={!canEditQuestion}
              title={
                canEditQuestion
                  ? '就地修改题干/选项/答案/解析并写回源 Markdown'
                  : vault?.readOnly && !vault?.isBuiltin
                    ? '线上公共真题库为只读，连接本地 Markdown 知识库后可就地勘误'
                    : '内置示例题库为只读，连接本地 Markdown 知识库后可就地勘误'
              }
              onClick={onOpenEdit}
            >
              勘误
            </Button>
          ) : (
            Boolean(getTransport().feedback) && (
              <Button
                size="small"
                appearance="subtle"
                icon={<WarningCircleIcon />}
                title="反馈本题答案、题干或图片问题"
                onClick={onOpenFeedback}
              >
                反馈
              </Button>
            )
          )}
          <Button
            size="small"
            appearance={zenMode ? 'secondary' : 'subtle'}
            icon={zenMode ? <ArrowsInSimpleIcon /> : <ArrowsOutSimpleIcon />}
            title="切换沉浸专注视野（折叠/展开左侧导航 · Alt+Z）"
            onClick={onToggleZenMode}
          >
            {zenMode ? '退出专注' : '专注'}
          </Button>
          <ReadingTypographyBar
            typography={reading.typography}
            onUpdate={reading.update}
            onStepScale={reading.stepScale}
            onResetScale={reading.resetScale}
          />
        </div>
      </div>
    </>
  )
}
