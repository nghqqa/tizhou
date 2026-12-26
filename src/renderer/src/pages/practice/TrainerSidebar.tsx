import { Button, Field, Select, Spinner, Textarea } from '@fluentui/react-components'
import { NotePencilIcon, RobotIcon, StopIcon } from '@phosphor-icons/react'
import type { AttemptResult, PracticeSession, Question } from '@shared/contracts'
import type { WrongQuestionExplainStyle } from '@shared/prompts'
import { WRONG_CAUSE_OPTIONS } from '@shared/study-constants'
import { MarkdownContent } from '../../components/MarkdownContent'
import { QuestionNavigatorGrid } from '../../components/QuestionNavigatorGrid'
import { Section } from '../../components/ui'
import type { SessionResult } from './constants'
import { SimilarQuestionsCard } from './SimilarQuestionsCard'

const EXPLAIN_STYLE_OPTIONS: Array<{
  key: WrongQuestionExplainStyle
  label: string
  hint: string
  actionLabel: string
}> = [
  {
    key: 'step-by-step',
    label: '分步精讲',
    hint: '按考点定位、逻辑链、错项排雷、下次第一步动作四步拆解',
    actionLabel: '分步精讲本题'
  },
  {
    key: 'socratic',
    label: '苏格拉底引导',
    hint: '不直接剧透全过程，用 1–2 个关键问题引导自己看破陷阱',
    actionLabel: '苏格拉底引导思考'
  },
  {
    key: 'concise',
    label: '极速要点',
    hint: '3 条以内短句直给核心依据与避坑口诀',
    actionLabel: '极速要点总结'
  }
]

interface TrainerSidebarProps {
  questions: Question[]
  index: number
  current: Question
  session?: PracticeSession
  sessionResults: SessionResult[]
  answeredMap: Map<string, SessionResult>
  feedbackMode: 'immediate' | 'summary'
  loading: boolean
  result?: AttemptResult
  currentRecord?: SessionResult
  review: boolean
  wrongCause: string
  onWrongCauseChange: (nextCause: string, isWrongSubmitted: boolean) => void
  note: string
  onNoteChange: (next: string) => void
  onSaveNote: () => void
  similar: Question[]
  onAppendSimilar: (items: Question[]) => void
  aiCanAsk: boolean
  aiExplainStyle: WrongQuestionExplainStyle
  onAiExplainStyleChange: (style: WrongQuestionExplainStyle) => void
  aiExplanation: string
  aiBusy: boolean
  onAskAi: (style?: WrongQuestionExplainStyle) => void
  onCancelAi: () => void
  onNavigateToAi: (questionId: string, style?: WrongQuestionExplainStyle) => void
  onJumpTo: (questionIndex: number) => void
  /** 移动端传 true：答题卡挪进贴底操作栏的「题卡」抽屉，侧栏不再重复渲染 */
  hideNavigator?: boolean
}

export function TrainerSidebar({
  questions,
  index,
  current,
  session,
  sessionResults,
  answeredMap,
  feedbackMode,
  loading,
  result,
  currentRecord,
  wrongCause,
  onWrongCauseChange,
  note,
  onNoteChange,
  onSaveNote,
  similar,
  onAppendSimilar,
  aiCanAsk,
  aiExplainStyle,
  onAiExplainStyleChange,
  aiExplanation,
  aiBusy,
  onAskAi,
  onCancelAi,
  onNavigateToAi,
  onJumpTo,
  hideNavigator = false
}: TrainerSidebarProps): React.JSX.Element {
  const submitted = Boolean(result || currentRecord)
  const isWrongSubmitted = Boolean(
    (result && !result.correct) || (currentRecord && !currentRecord.result.correct)
  )
  const activeStyleOption =
    EXPLAIN_STYLE_OPTIONS.find((item) => item.key === aiExplainStyle) ?? EXPLAIN_STYLE_OPTIONS[0]!

  return (
    <div className="side-stack">
      {!hideNavigator && (
        <Section
          title="本组答题卡"
          description={`已答 ${sessionResults.length} / ${questions.length} 题${session?.uncertainIds.length ? ` · ${session.uncertainIds.length} 题待查` : ''}`}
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
            onSelect={onJumpTo}
          />
        </Section>
      )}
      <Section
        title="错因标注"
        description="标注会进入报告，用于区分知识和操作问题；答错后仍可补标修改。"
      >
        <Field label="本题主要风险">
          <Select
            value={wrongCause}
            disabled={submitted && !isWrongSubmitted}
            onChange={(_, data) => onWrongCauseChange(data.value, isWrongSubmitted)}
          >
            <option value="">暂不标注</option>
            {WRONG_CAUSE_OPTIONS.map((cause) => (
              <option key={cause} value={cause}>
                {cause}
              </option>
            ))}
          </Select>
        </Field>
      </Section>
      <Section title="本题笔记">
        <Textarea
          rows={5}
          resize="vertical"
          value={note}
          onChange={(_, data) => onNoteChange(data.value)}
          placeholder="记录方法、陷阱或复盘结论"
        />
        <Button icon={<NotePencilIcon />} className="field-gap-top" onClick={onSaveNote}>
          保存笔记
        </Button>
      </Section>
      {result && similar.length > 0 && (
        <SimilarQuestionsCard
          similar={similar}
          appendedIds={new Set(questions.map((question) => question.id))}
          onAppendQuestions={onAppendSimilar}
        />
      )}
      {result && aiCanAsk && (
        <Section title="AI 深讲" description="白名单上下文：当前题、材料、你的答案与官方解析。">
          <div className="ai-explain-mode-row" role="tablist" aria-label="AI 讲解模式">
            {EXPLAIN_STYLE_OPTIONS.map((option) => (
              <button
                key={option.key}
                type="button"
                role="tab"
                aria-selected={aiExplainStyle === option.key}
                className={`doc-filter-chip${aiExplainStyle === option.key ? ' is-active' : ''}`}
                title={option.hint}
                disabled={aiBusy}
                onClick={() => onAiExplainStyleChange(option.key)}
              >
                {option.label}
              </button>
            ))}
          </div>
          {aiBusy ? (
            <div className="ai-stream-panel">
              {aiExplanation ? (
                <div>
                  <MarkdownContent content={aiExplanation} />
                  <div className="ai-stream-status">
                    <span className="ai-stream-cursor" aria-hidden="true" />
                    <span>正在流式生成…</span>
                  </div>
                </div>
              ) : (
                <Spinner size="tiny" label="正在流式解析易错点…" />
              )}
              <div className="button-row" style={{ marginTop: 10 }}>
                <Button
                  size="small"
                  appearance="secondary"
                  icon={<StopIcon weight="fill" />}
                  onClick={onCancelAi}
                >
                  停止生成
                </Button>
              </div>
            </div>
          ) : aiExplanation ? (
            <>
              <MarkdownContent content={aiExplanation} />
              <div className="button-row" style={{ marginTop: 10 }}>
                <Button size="small" appearance="subtle" onClick={() => onAskAi(aiExplainStyle)}>
                  按「{activeStyleOption.label}」重新深讲
                </Button>
                <Button
                  size="small"
                  appearance="subtle"
                  icon={<RobotIcon />}
                  onClick={() => onNavigateToAi(current.id, aiExplainStyle)}
                >
                  带本题去 AI 助教继续追问
                </Button>
              </div>
            </>
          ) : (
            <div className="button-row">
              <Button onClick={() => onAskAi(aiExplainStyle)}>
                {activeStyleOption.actionLabel}
              </Button>
              <Button
                appearance="subtle"
                icon={<RobotIcon />}
                onClick={() => onNavigateToAi(current.id, aiExplainStyle)}
              >
                去助教追问
              </Button>
            </div>
          )}
        </Section>
      )}
    </div>
  )
}
